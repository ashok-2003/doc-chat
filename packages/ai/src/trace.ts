// Langfuse tracing (spec §14): one trace per upload and per question, spans per stage, with counts, scores, tokens, cost
// and timings, and never a word of document, question or answer text (spec §6, §12).
//
// Two guards keep text out. First, SafeAttrs: a string attribute must be a short id or enum (at most 64 characters, no
// whitespace), a number must be finite, an array must hold numbers. A value that breaks this is a programming error
// (somebody passed text): in development and tests (NODE_ENV not "production") it throws, so the test that caused it
// fails; in production it is DROPPED and counted (`dropped()`), because tracing must never break a request. Second,
// callers never pass text in the first place: the names of the attributes are listed where they are set.
//
// Tracing never breaks or slows what it observes: every SDK call is wrapped, exporter errors are swallowed (the error
// name goes to `onError`), and spans leave the process in the background (batched by the Langfuse span processor).
import { LangfuseSpanProcessor } from "@langfuse/otel";
import {
  context,
  trace,
  SpanStatusCode,
  type Attributes,
  type Context,
  type Span as OtelSpan,
} from "@opentelemetry/api";
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";

/** Ids, enum/status codes, counts, scores, token counts, cost, milliseconds, booleans. Never text. */
export type SafeAttrs = Record<string, string | number | boolean | number[] | null>;

export interface Span {
  span<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T>;
  set(attrs: SafeAttrs): void;
}

export interface Tracer {
  trace<T>(name: "upload" | "question", attrs: SafeAttrs, fn: (t: Span) => Promise<T>): Promise<T>;
  /** Attributes dropped by the guard since start (production only; elsewhere the guard throws). */
  dropped(): number;
  /** Sends what is buffered. Never throws. */
  flush(): Promise<void>;
  /** Flushes and stops. Never throws. */
  shutdown(): Promise<void>;
}

export type TracerEnv = { LANGFUSE_PUBLIC_KEY?: string; LANGFUSE_SECRET_KEY?: string; LANGFUSE_BASE_URL?: string };
export type TracerOptions = {
  /** Throw on a refused attribute (default: unless NODE_ENV is "production"). */
  strict?: boolean;
  /** Called with an error name only (never a message) when tracing itself fails. */
  onError?: (errName: string) => void;
};

export const MAX_ATTR_STRING = 64;
const MAX_ARRAY = 100;
const KEY = /^[A-Za-z][A-Za-z0-9_.]{0,47}$/;
const TOKEN = /^\S+$/;

export class UnsafeAttributeError extends Error {
  constructor(key: string, reason: string) {
    super(`Unsafe trace attribute "${key}": ${reason}`); // names the key, never the value
    this.name = "UnsafeAttributeError";
  }
}

/** The reason a value is refused, or null when it is safe. */
function refusal(key: string, v: unknown): string | null {
  if (!KEY.test(key)) return "bad key";
  if (v === null || typeof v === "boolean") return null;
  if (typeof v === "number") return Number.isFinite(v) ? null : "not finite";
  if (typeof v === "string") {
    if (v.length > MAX_ATTR_STRING) return `string longer than ${MAX_ATTR_STRING}`;
    return TOKEN.test(v) ? null : "string is empty or has whitespace (ids and enums only)";
  }
  if (Array.isArray(v)) {
    if (v.length > MAX_ARRAY) return "array too long";
    return v.every((n) => typeof n === "number" && Number.isFinite(n)) ? null : "array of numbers only";
  }
  return "unsupported type";
}

class Guard {
  private count = 0;
  constructor(
    private readonly strict: boolean,
    private readonly onError: (errName: string) => void,
  ) {}
  /** The attributes that pass; the rest throw (strict) or are dropped and counted. */
  clean(attrs: SafeAttrs): SafeAttrs {
    const out: SafeAttrs = {};
    for (const [k, v] of Object.entries(attrs)) {
      const why = refusal(k, v);
      if (why === null) out[k] = v;
      else if (this.strict) throw new UnsafeAttributeError(k, why);
      else {
        this.count++;
        this.onError("UnsafeAttributeError");
      }
    }
    return out;
  }
  dropped(): number {
    return this.count;
  }
  safely(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      this.onError(error instanceof Error ? error.name : "unknown");
    }
  }
}

const defaultStrict = (): boolean => process.env.NODE_ENV !== "production";
const ignore = (): void => {};

class NoopSpan implements Span {
  constructor(private readonly guard: Guard) {}
  span<T>(_name: string, fn: (s: Span) => Promise<T>): Promise<T> {
    return fn(this);
  }
  set(attrs: SafeAttrs): void {
    this.guard.clean(attrs); // same refusals as the real tracer, so a leak fails a test that passes no tracer
  }
}

/** A tracer that records nothing and makes no network call. It still applies the attribute guard. */
export function noopTracer(opts: TracerOptions = {}): Tracer {
  const guard = new Guard(opts.strict ?? defaultStrict(), opts.onError ?? ignore);
  const root = new NoopSpan(guard);
  return {
    trace: (_name, attrs, fn) => {
      guard.clean(attrs);
      return fn(root);
    },
    dropped: () => guard.dropped(),
    flush: async () => {},
    shutdown: async () => {},
  };
}

// Attribute names Langfuse understands; everything else goes under observation metadata.
const META = "langfuse.observation.metadata.";
const TRACE_META = "langfuse.trace.metadata.";

function toOtel(attrs: SafeAttrs, prefix: string): Attributes {
  const out: Attributes = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null) continue;
    out[prefix + k] = Array.isArray(v) ? JSON.stringify(v) : v; // Langfuse metadata values are JSON, not OTel arrays
  }
  return out;
}

class OtelSpanHandle implements Span {
  constructor(
    private readonly otel: OtelSpan,
    private readonly ctx: Context,
    private readonly tracer: ReturnType<BasicTracerProvider["getTracer"]>,
    private readonly guard: Guard,
    private readonly isRoot: boolean,
  ) {}

  set(attrs: SafeAttrs): void {
    const clean = this.guard.clean(attrs); // may throw in strict mode: that is the point
    this.guard.safely(() => {
      this.otel.setAttributes(toOtel(clean, META));
      if (this.isRoot) this.otel.setAttributes(toOtel(clean, TRACE_META));
    });
  }

  async span<T>(name: string, fn: (s: Span) => Promise<T>): Promise<T> {
    return run(this.tracer, this.guard, name, {}, fn, this.ctx, false);
  }
}

async function run<T>(
  tracer: ReturnType<BasicTracerProvider["getTracer"]>,
  guard: Guard,
  name: string,
  attrs: SafeAttrs,
  fn: (s: Span) => Promise<T>,
  parent: Context,
  isRoot: boolean,
): Promise<T> {
  const clean = guard.clean(attrs);
  let started: { otel: OtelSpan; handle: OtelSpanHandle } | null = null;
  guard.safely(() => {
    const otel = tracer.startSpan(name, {}, parent);
    started = { otel, handle: new OtelSpanHandle(otel, trace.setSpan(parent, otel), tracer, guard, isRoot) };
    otel.setAttribute("langfuse.observation.type", "span");
    if (isRoot) otel.setAttribute("langfuse.trace.name", name);
    otel.setAttributes(toOtel(clean, META));
    if (isRoot) otel.setAttributes(toOtel(clean, TRACE_META));
  });
  if (!started) return fn(new NoopSpan(guard));
  const { otel, handle: h } = started as { otel: OtelSpan; handle: OtelSpanHandle };
  try {
    return await fn(h);
  } catch (error) {
    // The error's name only: a message can carry SQL parameters or document text.
    guard.safely(() => {
      otel.setAttributes({
        [`${META}errName`]: error instanceof Error ? error.name.slice(0, MAX_ATTR_STRING) : "unknown",
      });
      otel.setAttribute("langfuse.observation.level", "ERROR");
      otel.setStatus({ code: SpanStatusCode.ERROR });
    });
    throw error;
  } finally {
    guard.safely(() => otel.end());
  }
}

/** Wraps a span processor so that nothing it throws reaches the code being traced. */
function safeProcessor(inner: SpanProcessor, onError: (errName: string) => void): SpanProcessor {
  const name = (e: unknown) => (e instanceof Error ? e.name : "unknown");
  return {
    onStart: (s, c) => {
      try {
        inner.onStart(s, c);
      } catch (e) {
        onError(name(e));
      }
    },
    onEnd: (s) => {
      try {
        inner.onEnd(s);
      } catch (e) {
        onError(name(e));
      }
    },
    forceFlush: () => inner.forceFlush().catch((e: unknown) => onError(name(e))),
    shutdown: () => inner.shutdown().catch((e: unknown) => onError(name(e))),
  };
}

/**
 * A tracer that feeds `processor`. The Langfuse one is built by `createTracer`; tests pass a SimpleSpanProcessor over an
 * in-memory exporter.
 */
export function createTracerWithProcessor(processor: SpanProcessor, opts: TracerOptions = {}): Tracer {
  const onError = opts.onError ?? ignore;
  const guard = new Guard(opts.strict ?? defaultStrict(), onError);
  const provider = new BasicTracerProvider({ spanProcessors: [safeProcessor(processor, onError)] });
  const tracer = provider.getTracer("doc-chat");
  return {
    trace: (name, attrs, fn) => run(tracer, guard, name, attrs, fn, context.active(), true),
    dropped: () => guard.dropped(),
    flush: () => provider.forceFlush().catch((e: unknown) => onError(e instanceof Error ? e.name : "unknown")),
    shutdown: () => provider.shutdown().catch((e: unknown) => onError(e instanceof Error ? e.name : "unknown")),
  };
}

/** Langfuse tracer; without both keys, a no-op tracer (no processor, no network). */
export function createTracer(env: TracerEnv, opts: TracerOptions = {}): Tracer {
  const publicKey = env.LANGFUSE_PUBLIC_KEY?.trim();
  const secretKey = env.LANGFUSE_SECRET_KEY?.trim();
  if (!publicKey || !secretKey) return noopTracer(opts);
  const processor = new LangfuseSpanProcessor({
    publicKey,
    secretKey,
    baseUrl: env.LANGFUSE_BASE_URL?.trim() || undefined,
    shouldExportSpan: () => true, // the provider is private: every span in it is ours
  });
  return createTracerWithProcessor(processor, opts);
}

/** One finished span as the exporter received it (for tests and the leak check). */
export type RecordedSpan = { name: string; parent: string | null; id: string; attributes: Record<string, unknown> };

/** A tracer over an in-memory exporter: what would have been sent to Langfuse, as plain objects. */
export function createRecordingTracer(opts: TracerOptions = {}): Tracer & { spans(): RecordedSpan[] } {
  const exporter = new InMemorySpanExporter();
  const tracer = createTracerWithProcessor(new SimpleSpanProcessor(exporter), opts);
  return {
    ...tracer,
    spans: () =>
      exporter.getFinishedSpans().map((s) => ({
        name: s.name,
        id: s.spanContext().spanId,
        parent: s.parentSpanContext?.spanId ?? null,
        attributes: { ...s.attributes },
      })),
  };
}
