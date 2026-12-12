// The ingest job (spec §8): bytes in the object store become a searchable version, re-embedding only what changed.
// Every database write is its own short withUser transaction. Order of writes (see corpus.ts in @doc-chat/db): the
// version's page list first, then page parses together with a version write, then chunk contents and the version's
// chunks in one transaction, then the switch. A deleted version surfaces as a write that finds it gone (GoneError, which
// rolls its transaction back), a foreign-key violation, or NotFoundError; the job then stops with "gone".
//
// Langfuse (spec §14): the run is one "upload" trace with a span per stage (validate, pages, similarity, chunk, embed,
// switch). Spans carry ids, counts, page numbers' counts and cost, through the SafeAttrs guard of @doc-chat/ai; never
// text (titles and file names included). `deps.tracer` defaults to a no-op.
import {
  MAX_OUTPUT,
  MODELS,
  PRICES,
  noopTracer,
  QuotaExhaustedError,
  tierModels,
  type GeminiTier,
  type OnUsage,
  type Providers,
  type Span,
  type SpendGuard,
  type Tracer,
  BudgetExhaustedError,
} from "@doc-chat/ai";
import {
  MissingChunkContentError,
  NotFoundError,
  StaleVersionError,
  activateVersion,
  existingChunkHashes,
  getPageParses,
  getVersion,
  insertAiUsage,
  putChunkContents,
  putPageParses,
  setVersionState,
  similarDocument,
  withUser,
  writeVersionChunks,
  writeVersionPages,
  type Enqueue,
  type UserTx,
} from "@doc-chat/db";
import {
  CROSS_CHECK_MIN_CHARS,
  CorruptFileError,
  EncryptedPdfError,
  MIN_PAGE_CHARS,
  READER_PROMPT,
  readerHint,
  readerOutputSuspect,
  type PageRenderer,
  buildPrefix,
  chunkBlocks,
  chunkHash,
  countTokens,
  detectLang,
  docxToBlocks,
  flagInstructions,
  markdownToBlocks,
  mergeCrossPageTables,
  normalizeForHash,
  crossCheckNumbers,
  removeRepeatedHeadersFooters,
  sha256Hex,
  sniffKind,
  tableShapeOk,
  textToBlocks,
  type Block,
  type Page,
  type PageRoute,
  type TextLayerPage,
} from "@doc-chat/rag";
import { ERROR_MESSAGES, PROCESSING_STATUSES, RAG, type VersionStats } from "@doc-chat/shared";
import type { Pool } from "pg";
import { GENERIC_FAILURE, GoneError, ValidationError, pgCode } from "./errors.js";
import { IsolationError, openPdfIsolated, type PdfLimits } from "./pdf-isolate.js";

/** Text layer v1 + the page reader's model + reader prompt/rules v1: changing any of them invalidates the page cache. */
export const PARSER_VERSION = `tl1+${MODELS.flash}+r1`;

/** The same for a tier: the free tier reads pages with Flash-Lite, so its reads are cached apart from Flash's. */
export const parserVersion = (tier: GeminiTier = "paid"): string => `tl1+${tierModels(tier).reader}+r1`;

/** What the ingest needs of the object store (structurally the API's ObjectStore). */
export type IngestStore = { get(key: string): Promise<Uint8Array> };

export type IngestDeps = {
  pool: Pool;
  store: IngestStore;
  /** Providers whose every call reports to `onUsage`; ingest records each as an ai_usage row for the job's user. */
  ai: (onUsage: OnUsage) => Providers;
  spend: SpendGuard;
  enqueue: Enqueue;
  /** "free": pages are read by Flash-Lite, so their reservations are priced as Flash-Lite. Default "paid". */
  tier?: GeminiTier;
  now?: () => Date;
  /** Deadlines and heap cap of the PDF worker thread; defaults to DEFAULT_PDF_LIMITS. */
  pdfLimits?: PdfLimits;
  /** Langfuse tracing; without it a no-op tracer is used. */
  tracer?: Tracer;
  /** Events with ids and error codes only: never document text. */
  log?: (event: string, fields: Record<string, string | number | undefined>) => void;
};

/** `skipSimilarity`: the user chose to keep this version as a document of its own, so it is not compared again. */
export type IngestJob = { userId: string; versionId: string; skipSimilarity?: boolean };
/**
 * "busy": another run of the same version is live; it finishes the work, so this job ends without touching anything.
 * "needs_decision": the version looks like a new version of another document; it waits for the user's answer.
 */
export type IngestOutcome = "done" | "gone" | "failed" | "paused" | "busy" | "needs_decision";

const NO_TRACER = noopTracer();
const PAGE_PROGRESS_EVERY = 10;
const CHUNK_WRITE_ATTEMPTS = 3;
const SNIFF_BYTES = 4096;

type ChunkRow = {
  ordinal: number;
  hash: string;
  kind: "text" | "table";
  lang: "en" | "hi" | "mixed";
  content: string;
  prefix: string;
  text: string;
  flagged: boolean;
  pageStart: number | null;
  pageEnd: number | null;
  headingPath: string[];
  confidence: "high" | "low";
};

/** `pause`: the reading budget ran out mid-document; `searchablePages` of `totalPages` have text, the rest wait for `resumeAt`. */
type Pause = { resumeAt: Date; searchablePages: number; totalPages: number };
type Similar = NonNullable<VersionStats["similarTo"]>;
type Parsed = { blocks: Block[]; forceFlag: boolean; lowPages: Set<number>; pause?: Pause; similar?: Similar };

/** Runs one ingest job. Retried jobs resume cheaply: everything already cached is skipped. */
export async function ingestVersion(deps: IngestDeps, job: IngestJob): Promise<IngestOutcome> {
  // pg-boss does not stop a handler whose job expired, so a retry can start while the first run is still going. One run
  // per version: a session-level advisory lock on (hashtext("doc-chat:ingest"), hashtext(versionId)), held on a
  // dedicated connection (one extra per running job) for the whole run. Session level, because a run is many
  // transactions; it also dies with the connection, so a crashed worker never leaves the version locked.
  const lock = await deps.pool.connect();
  let healthy = true;
  try {
    const { rows } = await lock.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext('doc-chat:ingest'), hashtext($1)) AS ok",
      [job.versionId],
    );
    if (!rows[0]?.ok) return "busy";
    try {
      return await (deps.tracer ?? NO_TRACER).trace(
        "upload",
        { userId: job.userId, versionId: job.versionId, skipSimilarity: job.skipSimilarity ?? false },
        async (t) => {
          let outcome: IngestOutcome;
          try {
            outcome = await run(deps, job, t);
          } catch (error) {
            outcome = await handle(deps, job, error);
          }
          t.set({ outcome });
          return outcome;
        },
      );
    } finally {
      await lock
        .query("SELECT pg_advisory_unlock(hashtext('doc-chat:ingest'), hashtext($1))", [job.versionId])
        .catch(() => {
          healthy = false; // closing the connection releases the lock
        });
    }
  } catch (error) {
    healthy = false;
    throw error;
  } finally {
    lock.release(!healthy);
  }
}

/** Every status move is guarded: a stale job can never pull a finished, failed or replaced version back. */
const guarded = (
  tx: UserTx,
  versionId: string,
  s: Parameters<typeof setVersionState>[2],
): ReturnType<typeof setVersionState> => setVersionState(tx, versionId, { ...s, from: PROCESSING_STATUSES });

/**
 * Marks the version failed with a plain message and queues its file for deletion, in one transaction. A version that is
 * already live (a partly read one resumed, which is also the document's active version) is never failed: it goes back to
 * ready with the pages it has, and its file stays, because the live version's file is still needed to resume or open.
 */
export async function failVersion(
  deps: Pick<IngestDeps, "pool" | "enqueue">,
  job: IngestJob,
  message: string,
): Promise<"failed" | "gone"> {
  return withUser(deps.pool, job.userId, async (tx) => {
    const version = await getVersion(tx, job.versionId);
    if (!version || !PROCESSING_STATUSES.includes(version.status)) return "gone";
    if (await isActiveVersion(tx, job.versionId)) {
      const back = await setVersionState(tx, job.versionId, {
        status: "ready",
        stats: { resumeAt: null },
        from: PROCESSING_STATUSES,
      });
      return back ? "failed" : "gone";
    }
    if (!(await guarded(tx, job.versionId, { status: "failed", error: message, stats: { resumeAt: null } })))
      return "gone";
    await deps.enqueue(tx, "purge-files", { userId: job.userId, keys: [version.fileKey] });
    return "failed";
  });
}

async function isActiveVersion(tx: UserTx, versionId: string): Promise<boolean> {
  const { rows } = await tx.client.query<{ active: string | null }>(
    `SELECT d.active_version_id AS active FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = $1`,
    [versionId],
  );
  return rows[0]?.active === versionId;
}

async function handle(deps: IngestDeps, job: IngestJob, error: unknown): Promise<IngestOutcome> {
  if (error instanceof GoneError || error instanceof NotFoundError || error instanceof StaleVersionError) return "gone";
  if (pgCode(error) === "23503") {
    // A foreign-key violation means the version is gone, unless it is still there, which is a bug to surface.
    const exists = await withUser(deps.pool, job.userId, async (tx) => (await getVersion(tx, job.versionId)) !== null);
    if (!exists) return "gone";
    throw error;
  }
  const pauseAt = pauseUntil(error);
  if (pauseAt) return (await pauseVersion(deps, job, pauseAt)) ? "paused" : "gone";
  const invalid = asValidation(error);
  if (invalid) return failVersion(deps, job, invalid.message);
  throw error;
}

/**
 * When a paused version should resume, for an error that pauses it: a spent daily budget (it resets at 00:00 UTC) or the
 * provider's per-day quota (the error's retryAt, 08:00 UTC by default). Null for any other error.
 */
function pauseUntil(error: unknown): Date | null {
  if (error instanceof BudgetExhaustedError) return error.resetAt;
  if (error instanceof QuotaExhaustedError) return error.retryAt;
  return null;
}

function asValidation(error: unknown): ValidationError | null {
  if (error instanceof ValidationError) return error;
  if (error instanceof EncryptedPdfError) return new ValidationError("This PDF is password-protected.");
  if (error instanceof CorruptFileError) return new ValidationError(ERROR_MESSAGES.corrupt_file);
  // The PDF thread ran out of time or memory: the file is too much for the worker, and a retry would only repeat it.
  if (error instanceof IsolationError) return new ValidationError(GENERIC_FAILURE);
  if ((error as { name?: unknown } | null)?.name === "ObjectNotFoundError") return new ValidationError(GENERIC_FAILURE);
  return null;
}

/** Where a paused version's resume job is found: one per version, so a pause never queues a second. */
const resumeKey = (versionId: string): string => `resume:${versionId}`;

/**
 * Sends the one job that resumes a paused version at `resumeAt`, unless one is still waiting to run. Runs on the pause's
 * transaction. A resume job that pauses again is itself "active" while it does: only created or retry jobs count.
 */
async function sendResume(deps: IngestDeps, tx: UserTx, job: IngestJob, resumeAt: Date): Promise<void> {
  const { rows } = await tx.client.query(
    "SELECT 1 FROM pgboss.job WHERE name = 'ingest' AND singleton_key = $1 AND state IN ('created', 'retry') LIMIT 1",
    [resumeKey(job.versionId)],
  );
  if (rows.length > 0) return;
  await deps.enqueue(
    tx,
    "ingest",
    { userId: job.userId, versionId: job.versionId },
    {
      startAfter: resumeAt,
      singletonKey: resumeKey(job.versionId),
    },
  );
}

/** Moves the version to waiting_budget and queues its resume, in one transaction; false when the version is gone or over. */
async function pauseVersion(
  deps: IngestDeps,
  job: IngestJob,
  resumeAt: Date,
  partial?: VersionStats["partial"],
): Promise<boolean> {
  return withUser(deps.pool, job.userId, async (tx) => {
    const stats: Partial<VersionStats> = { resumeAt: resumeAt.toISOString() };
    if (partial) stats.partial = partial;
    if (!(await guarded(tx, job.versionId, { status: "waiting_budget", stats }))) return false;
    await sendResume(deps, tx, job, resumeAt);
    return true;
  });
}

/** A partly read version may go live only when nothing else of its document is live (a new document, or itself resumed). */
async function mayGoLivePartly(tx: UserTx, versionId: string): Promise<boolean> {
  const { rows } = await tx.client.query<{ active: string | null }>(
    `SELECT d.active_version_id AS active FROM document_versions v JOIN documents d ON d.id = v.document_id WHERE v.id = $1`,
    [versionId],
  );
  const active = rows[0]?.active ?? null;
  return active === null || active === versionId;
}

/** Parks the version as needs_decision (nothing was read or embedded); false when it is gone or already over. */
async function holdForDecision(deps: IngestDeps, job: IngestJob, similarTo: Similar): Promise<boolean> {
  const held = await withUser(deps.pool, job.userId, (tx) =>
    guarded(tx, job.versionId, { status: "needs_decision", stats: { similarTo, resumeAt: null } }),
  );
  if (held) deps.log?.("needs_decision", { versionId: job.versionId, match: Math.round(similarTo.match * 100) });
  return held;
}

async function run(deps: IngestDeps, job: IngestJob, trace: Span): Promise<IngestOutcome> {
  const { pool, userId, versionId } = { ...deps, ...job };
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(pool, userId, fn);
  const move = async (s: Parameters<typeof setVersionState>[2]): Promise<void> => {
    if (!(await db((tx) => guarded(tx, versionId, s)))) throw new GoneError();
  };

  const version = await db((tx) => getVersion(tx, versionId));
  if (!version) return "gone";
  if (version.status === "ready") return "done"; // a duplicate job: nothing left to do
  if (!PROCESSING_STATUSES.includes(version.status)) return "gone"; // failed or replaced: a stale job
  if (version.status === "needs_decision") return "gone"; // waits for the user; the decision queues a new job
  // A version uploaded as a document of its own (v1) is compared with the user's other documents on its first run, or a
  // retry of it before any reading. A run resumed after the reading budget ran out, one the user decided as "separate",
  // and a new version of a document are not compared.
  const mayCompare = ["queued", "reading"].includes(version.status) && version.versionNo === 1 && !job.skipSimilarity;
  // A recorded decision or an earlier pass of the check makes it final, whatever the job data says (sweeper, retries).
  const compare = mayCompare && !version.stats.decision && !version.stats.similarityChecked;

  await move({ status: "reading", error: null, stats: { resumeAt: null } });
  const { bytes, kind } = await trace.span("validate", async (s) => {
    const raw = await deps.store.get(version.fileKey);
    const sniffed = sniffKind(raw.subarray(0, SNIFF_BYTES), version.fileName);
    s.set({ kind: sniffed ?? "unsupported", bytes: raw.byteLength, versionNo: version.versionNo, compare });
    if (!sniffed) throw new ValidationError(ERROR_MESSAGES.unsupported_type);
    return { bytes: raw, kind: sniffed };
  });

  const parsed = await trace.span("pages", (s) => parse(deps, job, kind, bytes, compare, s));
  if (parsed.similar) return (await holdForDecision(deps, job, parsed.similar)) ? "needs_decision" : "gone";
  const { pause } = parsed;
  const chunks = await trace.span("chunk", async (s) => {
    const rows = toChunkRows(chunkBlocks(parsed.blocks), version.title, parsed);
    s.set({
      chunks: rows.length,
      tables: rows.filter((c) => c.kind === "table").length,
      flagged: rows.filter((c) => c.flagged).length,
      lowConfidence: rows.filter((c) => c.confidence === "low").length,
    });
    return rows;
  });
  // A new version of a document that already answers never goes live half read: the old one keeps answering, and this
  // one is not even indexed until it can be read whole.
  const live = pause ? await db((tx) => mayGoLivePartly(tx, versionId)) : true;
  const partial = pause && live ? { searchablePages: pause.searchablePages, totalPages: pause.totalPages } : undefined;
  if (pause && (!live || chunks.length === 0)) {
    return (await pauseVersion(deps, job, pause.resumeAt, partial)) ? "paused" : "gone";
  }
  if (chunks.length === 0) throw new ValidationError("We couldn't find any text in this file.");

  await move({ status: "indexing" });
  await trace.span("embed", (s) => embedAndWrite(deps, job, chunks, s));
  try {
    await trace.span("switch", (s) => {
      s.set({ partial: Boolean(pause) });
      return db(async (tx) => {
        await activateVersion(tx, deps.enqueue, versionId);
        if (!pause) {
          await setVersionState(tx, versionId, { clearStats: ["partial"] });
          return;
        }
        // Live with the pages read so far; the status goes back to waiting_budget in the same transaction as the switch.
        const moved = await setVersionState(tx, versionId, {
          status: "waiting_budget",
          stats: { partial, resumeAt: pause.resumeAt.toISOString() },
          from: ["ready"],
        });
        if (!moved) throw new GoneError(); // rolls the switch back too: no resume job for a version that is not waiting
        await sendResume(deps, tx, job, pause.resumeAt);
      });
    });
  } catch (error) {
    if (error instanceof NotFoundError) return "gone";
    if (error instanceof StaleVersionError) {
      // Not expected (uploads wait for a processing version), but never leave one stuck: fail it unless it is already over.
      const now = await db((tx) => getVersion(tx, versionId));
      if (now && PROCESSING_STATUSES.includes(now.status)) return failVersion(deps, job, GENERIC_FAILURE);
      return "gone";
    }
    throw error;
  }
  return pause ? "paused" : "done";
}

// ---- parsing ----

async function parse(
  deps: IngestDeps,
  job: IngestJob,
  kind: "pdf" | "docx" | "txt" | "md",
  bytes: Uint8Array,
  compare: boolean,
  span: Span,
): Promise<Parsed> {
  if (kind === "pdf") return parsePdf(deps, job, bytes, compare, span);
  if (kind === "docx") {
    const { blocks, flagged } = await docxToBlocks(bytes);
    return { blocks, forceFlag: flagged, lowPages: new Set() };
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  return { blocks: textToBlocks(text, kind), forceFlag: false, lowPages: new Set() };
}

/** True while the version still exists and is being processed (not deleted, failed or replaced). */
async function versionLive(tx: UserTx, versionId: string): Promise<boolean> {
  const v = await getVersion(tx, versionId);
  return v !== null && PROCESSING_STATUSES.includes(v.status);
}

/** Gives a page back to the user's daily quota after a failed read; a failure to do so is logged, never raised. */
async function refundPage(deps: IngestDeps, userId: string): Promise<void> {
  try {
    await deps.spend.refundAiPages(userId, 1);
  } catch (error) {
    deps.log?.("refund_failed", { errName: error instanceof Error ? error.name : "unknown", errCode: pgCode(error) });
  }
}

/** A page's blocks as Markdown, which is what page_parses stores; blocks always come back through markdownToBlocks. */
function blocksToMarkdown(blocks: Block[]): string {
  // Table blocks never occur in a text-layer page (the PDF reader emits headings and paragraphs only); the AI page reader stores tables as HTML.
  return blocks
    .flatMap((b) =>
      b.type === "heading"
        ? [`${"#".repeat(Math.min(Math.max(b.level, 1), 6))} ${b.text}`]
        : b.type === "paragraph"
          ? [b.text]
          : [],
    )
    .join("\n\n");
}

const IMAGE_TOKENS = 2_000; // generous input estimate for one rendered page (Gemini bills a 1224 x 1584 image far below this)

/** Upper bound for one page read: the image, the prompt and text hint in, and the whole output allowance out. */
function estimateReadUsd(hintChars: number, model: string): number {
  const price = PRICES[model as keyof typeof PRICES];
  const input = IMAGE_TOKENS + Math.ceil((READER_PROMPT.length + hintChars) / 3);
  return (input * price.inPerM + MAX_OUTPUT.readPage * price.outPerM) / 1_000_000;
}

const nextUtcMidnight = (now: Date): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

/**
 * What a page is cached under. A page with invisible text gets its own namespace and is keyed by its image: the reader
 * never sees its text layer, and no cached text-layer parse (which holds the hidden text) can be served to it, nor can
 * a read of the same image without the layer. Any other hard page without text is keyed by its image alone; every other
 * page by its normalized text.
 */
async function pageHash(renderer: PageRenderer, p: TextLayerPage, route: PageRoute): Promise<string> {
  if (route.reasons.includes("invisible-text"))
    return sha256Hex(`invisible-text\n${sha256Hex(await renderer.png(p.pageNo))}`);
  if (route.hard && p.charCount < MIN_PAGE_CHARS) return sha256Hex(await renderer.png(p.pageNo));
  return sha256Hex(p.text.trim() ? normalizeForHash(p.text) : `blank-page:${p.pageNo}`);
}

type PageParse = { markdown: string; confidence: "high" | "low"; source: "text_layer" | "ai" };

async function parsePdf(
  deps: IngestDeps,
  job: IngestJob,
  bytes: Uint8Array,
  compare: boolean,
  span: Span,
): Promise<Parsed> {
  // Text layer, routing and rendering run in a worker thread with a heap cap and deadlines (see pdf-isolate.ts).
  const pdf = await openPdfIsolated(bytes, deps.pdfLimits);
  try {
    return await parsePages(deps, job, pdf.layer, pdf.routes, pdf.renderer, compare, span);
  } finally {
    await pdf.close();
  }
}

async function parsePages(
  deps: IngestDeps,
  job: IngestJob,
  layer: TextLayerPage[],
  routes: PageRoute[],
  renderer: PageRenderer,
  compare: boolean,
  span: Span,
): Promise<Parsed> {
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(deps.pool, job.userId, fn);
  const hashes: string[] = [];
  for (const [i, p] of layer.entries()) hashes.push(await pageHash(renderer, p, routes[i]!));
  const hidden = layer.filter((p) => p.hasInvisibleText).map((p) => p.pageNo);
  deps.log?.("pages_routed", {
    versionId: job.versionId,
    pages: layer.length,
    hard: routes.filter((r) => r.hard).length,
  });

  await db(async (tx) => {
    await writeVersionPages(
      tx,
      job.versionId,
      layer.map((p, i) => ({ pageNo: p.pageNo, pageHash: hashes[i]! })),
    );
    if (!(await guarded(tx, job.versionId, { stats: { pagesTotal: layer.length, hiddenTextPages: hidden } })))
      throw new GoneError();
  });

  // Before the reader or the embedder is called: a version that is mostly pages of another document waits for the user.
  if (compare) {
    const similar = await span.span("similarity", async (s) => {
      const found = await db((tx) => similarDocument(tx, job.versionId));
      s.set({ held: found !== null, match: found ? found.match : null });
      return found;
    });
    if (similar) return { blocks: [], forceFlag: false, lowPages: new Set(), similar };
    await db(async (tx) => {
      if (!(await guarded(tx, job.versionId, { stats: { similarityChecked: true } }))) throw new GoneError();
    });
  }

  const cached = await db((tx) => getPageParses(tx, hashes, parserVersion(deps.tier)));
  const { onUsage, cost } = meter(deps, job);
  const reader = deps.ai(onUsage).reader;

  const pending = new Map<string, PageParse & { pageHash: string }>();
  const fresh = new Map<string, PageParse>(); // parses made in this run: a page that repeats is parsed once
  const lowPages = new Set<number>();
  const unreadHidden = new Set<number>(); // hidden-text pages the reader was not allowed to read
  const unread = new Set<number>(); // every page the reader was not allowed to read: no text yet, read on resume
  let pauseAt: Date | null = null; // set once a page that must be read was refused: the budget is gone until then
  const pages: Page[] = [];
  let done = 0;
  let reused = 0;
  let aiRead = 0;
  const flush = async (): Promise<void> => {
    const rows = [...pending.values()].map((r) => ({ ...r, parserVersion: parserVersion(deps.tier) }));
    pending.clear();
    await db(async (tx) => {
      await putPageParses(tx, rows);
      if (!(await guarded(tx, job.versionId, { stats: { pagesDone: done, pagesReused: reused, pagesAiRead: aiRead } })))
        throw new GoneError();
    });
  };

  /** Reads one hard page with the AI page reader; null when the page may not be read and contributes no text. */
  const readHard = async (p: TextLayerPage, route: PageRoute): Promise<(PageParse & { cache: boolean }) | null> => {
    const invisible = route.reasons.includes("invisible-text");
    const garbled = route.reasons.includes("garbled");
    // The text layer of a hidden-text page is an injection vector and a garbled one is noise: the reader sees neither.
    const hint = invisible || garbled ? "" : readerHint(p.text);
    // A page the reader cannot read keeps its text layer, flagged and uncached (a re-upload tries again), but only where
    // that layer can be trusted and says something. A page without usable text has nothing to fall back to: the error is
    // rethrown so the queue retries the job (pages already read are cached), never a silently empty page on a ready version.
    const usableText = !invisible && !garbled && p.text.trim().length > 0;
    const degrade = (error: unknown): PageParse & { cache: boolean } => {
      deps.log?.("page_read_failed", {
        versionId: job.versionId,
        pageNo: p.pageNo,
        errName: error instanceof Error ? error.name : "unknown",
      });
      if (!usableText) throw error;
      return { markdown: blocksToMarkdown(p.blocks), confidence: "low", source: "text_layer", cache: false };
    };
    // Order matters: render, check the version still exists, reserve, then take the page. Whatever fails before the take
    // costs the user no AI page, and a refused page releases the reservation (there is no way to give a taken page back
    // short of refundAiPages, used when the read itself fails).
    let png: Uint8Array;
    try {
      png = await renderer.png(p.pageNo);
    } catch (error) {
      if (error instanceof IsolationError) throw error; // the thread is gone: nothing to degrade to
      return degrade(error);
    }
    // A delete or replacement during the run: no further paid read. One cheap indexed lookup per paid read (seconds and
    // money) is far cheaper than flushing the pages every time, and a flush would only notice at its own next write.
    if (!(await db((tx) => versionLive(tx, job.versionId)))) throw new GoneError();
    const estimate = estimateReadUsd(hint.length, tierModels(deps.tier).reader);
    await deps.spend.reserve("reading", estimate);
    let granted: number;
    try {
      granted = await deps.spend.takeAiPages(job.userId, 1);
    } catch (error) {
      await settle(deps, estimate, 0);
      throw error;
    }
    if (granted < 1) {
      await settle(deps, estimate, 0);
      throw new BudgetExhaustedError("user_pages", nextUtcMidnight((deps.now ?? (() => new Date()))()));
    }
    cost.usd = 0;
    let ai: string;
    try {
      ai = await reader.readPage({ png, textLayer: hint, pageNo: p.pageNo, prompt: READER_PROMPT });
    } catch (error) {
      await settle(deps, estimate, cost.usd);
      await refundPage(deps, job.userId); // a read that failed gave the user nothing: the page goes back to the quota
      if (pauseUntil(error)) throw error; // the budget or the provider's daily quota is gone: pause, do not degrade
      return degrade(error);
    }
    aiRead++;
    await settle(deps, estimate, cost.usd);
    // The text layer vouches for the reader's output only where it is trustworthy and long enough to say something.
    if (!invisible && !garbled && p.text.trim().length >= CROSS_CHECK_MIN_CHARS) {
      if (readerOutputSuspect(ai, p.text) || !crossCheckNumbers(ai, p.text).ok)
        return { markdown: blocksToMarkdown(p.blocks), confidence: "low", source: "text_layer", cache: true };
      return { markdown: ai, confidence: "high", source: "ai", cache: true };
    }
    return { markdown: ai, confidence: tableShapeOk(ai) ? "high" : "low", source: "ai", cache: true };
  };

  const report = (): void =>
    span.set({
      pages: layer.length,
      routedHard: routes.filter((r) => r.hard).length,
      hiddenText: hidden.length,
      cached: cached.size,
      reused,
      aiRead,
      lowConfidence: lowPages.size,
      unreadHidden: unreadHidden.size,
      unread: unread.size,
      budgetPaused: pauseAt !== null,
      costUsd: cost.total,
    });
  try {
    for (const [i, p] of layer.entries()) {
      const hash = hashes[i]!;
      const route = routes[i]!;
      let parse: PageParse | null | undefined = cached.get(hash) ?? fresh.get(hash);
      if (cached.has(hash)) reused++;
      if (!parse) {
        let made: (PageParse & { cache: boolean }) | null = null;
        if (route.hard) {
          // Once the budget is gone no further page is rendered or asked for: text-layer pages and cached reads go on.
          if (pauseAt) {
            if (route.reasons.includes("invisible-text")) unreadHidden.add(p.pageNo);
          } else {
            try {
              made = await readHard(p, route);
            } catch (error) {
              pauseAt = pauseUntil(error);
              if (!pauseAt) throw error; // a refused hidden-text page pauses the job like any other hard page
              if (route.reasons.includes("invisible-text")) unreadHidden.add(p.pageNo);
            }
          }
          if (!made) unread.add(p.pageNo);
        } else made = { markdown: blocksToMarkdown(p.blocks), confidence: "high", source: "text_layer", cache: true };
        if (made) {
          const { cache, ...stored } = made;
          parse = stored;
          if (cache) {
            fresh.set(hash, stored);
            pending.set(hash, { pageHash: hash, ...stored });
          }
        }
      }
      let blocks: Block[] = [];
      if (parse) {
        if (parse.confidence === "low") lowPages.add(p.pageNo);
        blocks = markdownToBlocks(parse.markdown, p.pageNo);
      }
      const lines = blocks.flatMap((b) => (b.type === "table" ? [] : b.text.split("\n")));
      pages.push({ pageNo: p.pageNo, blocks, lines });
      renderer.release(p.pageNo);
      done++;
      if (done % PAGE_PROGRESS_EVERY === 0 && done < layer.length) await flush();
    }
  } catch (error) {
    report();
    // Pages read so far stay cached whatever stops the run: a retry or the resumed job finds them.
    await flush().catch((flushError: unknown) =>
      deps.log?.("flush_failed", {
        versionId: job.versionId,
        errName: flushError instanceof Error ? flushError.name : "unknown",
        errCode: pgCode(flushError),
      }),
    );
    throw error;
  }
  await flush();
  report();
  const stats: Partial<VersionStats> = {};
  const clearStats: (keyof VersionStats)[] = [];
  if (lowPages.size > 0) stats.lowConfidencePages = [...lowPages];
  else clearStats.push("lowConfidencePages");
  if (unreadHidden.size > 0) stats.unreadHiddenPages = [...unreadHidden];
  else clearStats.push("unreadHiddenPages"); // a resumed run that read them leaves no trace of the pause
  await db(async (tx) => {
    if (!(await guarded(tx, job.versionId, { stats, clearStats }))) throw new GoneError();
  });

  const pause = pauseAt
    ? { resumeAt: pauseAt, searchablePages: layer.length - unread.size, totalPages: layer.length }
    : undefined;
  return { blocks: mergeCrossPageTables(removeRepeatedHeadersFooters(pages)), forceFlag: false, lowPages, pause };
}

/** Reports every provider call's cost to ai_usage for the job's user and sums it into `cost` (for the reserve/settle pair around a call). */
function meter(deps: IngestDeps, job: IngestJob): { onUsage: OnUsage; cost: { usd: number; total: number } } {
  const cost = { usd: 0, total: 0 }; // `usd` is reset around each reserve/settle pair; `total` is the whole run's (trace)
  const onUsage: OnUsage = async (u) => {
    cost.usd += u.costUsd;
    cost.total += u.costUsd;
    await withUser(deps.pool, job.userId, (tx) => insertAiUsage(tx, u));
  };
  return { onUsage, cost };
}

// ---- chunks ----

function toChunkRows(chunks: ReturnType<typeof chunkBlocks>, title: string, parsed: Parsed): ChunkRow[] {
  return chunks.map((c) => {
    const prefix = buildPrefix(title, c.headingPath, c.caption);
    const text = `${prefix}\n${c.content}`;
    const base = chunkHash(prefix, c.content);
    const low =
      c.pageStart !== null &&
      c.pageEnd !== null &&
      [...parsed.lowPages].some((n) => n >= c.pageStart! && n <= c.pageEnd!);
    return {
      ordinal: c.ordinal,
      // The flag is stored with the cached content, so a chunk flagged because its whole document is must not share
      // a cache row with the same text in an unflagged document.
      hash: parsed.forceFlag ? sha256Hex(`flagged-document\n${base}`) : base,
      kind: c.kind,
      lang: detectLang(c.content),
      content: c.content,
      prefix,
      text,
      flagged: parsed.forceFlag || flagInstructions(text),
      pageStart: c.pageStart,
      pageEnd: c.pageEnd,
      headingPath: c.headingPath,
      confidence: low ? "low" : "high",
    };
  });
}

type EmbeddedRow = ChunkRow & { embedding: number[] };

async function embedAndWrite(deps: IngestDeps, job: IngestJob, chunks: ChunkRow[], span: Span): Promise<void> {
  const { pool } = deps;
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(pool, job.userId, fn);
  const { onUsage, cost } = meter(deps, job);
  const embedder = deps.ai(onUsage).embedder;

  const unique = new Map<string, ChunkRow>();
  for (const c of chunks) if (!unique.has(c.hash)) unique.set(c.hash, c);
  const embedded = new Map<string, EmbeddedRow>();

  for (let attempt = 1; ; attempt++) {
    const existing = await db((tx) => existingChunkHashes(tx, [...unique.keys()], embedder.model));
    const misses = [...unique.values()].filter((c) => !existing.has(c.hash));
    const toEmbed = misses.filter((c) => !embedded.has(c.hash));
    for (let i = 0; i < toEmbed.length; i += RAG.embedBatch) {
      const batch = toEmbed.slice(i, i + RAG.embedBatch);
      const vectors = await embedBatch(deps, embedder, batch, cost);
      batch.forEach((c, j) => embedded.set(c.hash, { ...c, embedding: vectors[j]! }));
    }
    const stats: Partial<VersionStats> = {
      resumeAt: null,
      chunksTotal: chunks.length,
      chunksEmbedded: chunks.filter((c) => embedded.has(c.hash) && !existing.has(c.hash)).length,
      flaggedChunks: chunks.filter((c) => c.flagged).length,
    };
    stats.chunksReused = chunks.length - stats.chunksEmbedded!;
    span.set({
      chunks: stats.chunksTotal!,
      embedded: stats.chunksEmbedded!,
      reused: stats.chunksReused,
      attempts: attempt,
      costUsd: cost.total,
    });
    try {
      await db(async (tx) => {
        await putChunkContents(
          tx,
          misses.map((c) => {
            const e = embedded.get(c.hash)!;
            return {
              hash: e.hash,
              embedModel: embedder.model,
              kind: e.kind,
              lang: e.lang,
              content: e.content,
              prefix: e.prefix,
              flagged: e.flagged,
              embedding: e.embedding,
            };
          }),
        );
        if (!(await guarded(tx, job.versionId, { stats }))) throw new GoneError();
        await writeVersionChunks(
          tx,
          job.versionId,
          chunks.map((c) => ({
            ordinal: c.ordinal,
            contentHash: c.hash,
            pageStart: c.pageStart,
            pageEnd: c.pageEnd,
            headingPath: c.headingPath,
            confidence: c.confidence,
          })),
        );
      });
      return;
    } catch (error) {
      // A cached chunk was collected after we looked: look again and embed it.
      if (error instanceof MissingChunkContentError && attempt < CHUNK_WRITE_ATTEMPTS) continue;
      throw error;
    }
  }
}

/** One embedding call, its cost reserved from the reading pool first and settled to what it really cost after. */
async function embedBatch(
  deps: IngestDeps,
  embedder: Providers["embedder"],
  batch: ChunkRow[],
  cost: { usd: number },
): Promise<number[][]> {
  let tokens = 0;
  for (const c of batch) {
    const n = countTokens(c.text);
    // The chunker keeps chunks far below this: a chunk this long is a chunker bug, and retrying would not change it.
    if (n > RAG.chunk.hardMaxTokens) throw new ValidationError(GENERIC_FAILURE);
    tokens += n;
  }
  const estimate = (tokens * PRICES[MODELS.embed].inPerM) / 1_000_000;
  await deps.spend.reserve("reading", estimate);
  cost.usd = 0;
  let vectors: number[][];
  try {
    vectors = await embedder.embedDocuments(batch.map((c) => c.text));
  } catch (error) {
    await settle(deps, estimate, cost.usd);
    throw error;
  }
  await settle(deps, estimate, cost.usd);
  if (vectors.length !== batch.length) throw new Error("The embedder returned the wrong number of vectors.");
  return vectors;
}

/** A failed settle only leaves the reservation in place (it expires with the day's key): it must not lose vectors or mask a provider error. */
async function settle(deps: IngestDeps, reserved: number, actual: number): Promise<void> {
  try {
    await deps.spend.settle("reading", reserved, actual);
  } catch (error) {
    deps.log?.("settle_failed", { errName: error instanceof Error ? error.name : "unknown", errCode: pgCode(error) });
  }
}
