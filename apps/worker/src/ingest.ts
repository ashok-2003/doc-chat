// The ingest job (spec §8): bytes in the object store become a searchable version, re-embedding only what changed.
// Every database write is its own short withUser transaction. Order of writes (see corpus.ts in @doc-chat/db): the
// version's page list first, then page parses together with a version write, then chunk contents and the version's
// chunks in one transaction, then the switch. A deleted version surfaces as a write that finds it gone (GoneError, which
// rolls its transaction back), a foreign-key violation, or NotFoundError; the job then stops with "gone".
import { MODELS, PRICES, type OnUsage, type Providers, type SpendGuard, BudgetExhaustedError } from "@doc-chat/ai";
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
  withUser,
  writeVersionChunks,
  writeVersionPages,
  type Enqueue,
  type UserTx,
} from "@doc-chat/db";
import {
  CorruptFileError,
  EncryptedPdfError,
  buildPrefix,
  chunkBlocks,
  chunkHash,
  countTokens,
  detectLang,
  docxToBlocks,
  flagInstructions,
  inspectPdf,
  markdownToBlocks,
  mergeCrossPageTables,
  normalizeForHash,
  readPdfTextLayer,
  removeRepeatedHeadersFooters,
  sha256Hex,
  sniffKind,
  textToBlocks,
  type Block,
  type Page,
} from "@doc-chat/rag";
import { ERROR_MESSAGES, LIMITS, PROCESSING_STATUSES, RAG, type VersionStats } from "@doc-chat/shared";
import type { Pool } from "pg";
import { GENERIC_FAILURE, GoneError, ValidationError, pgCode } from "./errors.js";

/** Text layer v1. Task 17 extends the version string with the page reader's model. */
export const PARSER_VERSION = "tl1";

/** What the ingest needs of the object store (structurally the API's ObjectStore). */
export type IngestStore = { get(key: string): Promise<Uint8Array> };

export type IngestDeps = {
  pool: Pool;
  store: IngestStore;
  /** Providers whose every call reports to `onUsage`; ingest records each as an ai_usage row for the job's user. */
  ai: (onUsage: OnUsage) => Providers;
  spend: SpendGuard;
  enqueue: Enqueue;
  now?: () => Date;
  /** Events with ids and error codes only: never document text. */
  log?: (event: string, fields: Record<string, string | number | undefined>) => void;
};

export type IngestJob = { userId: string; versionId: string };
/** "busy": another run of the same version is live; it finishes the work, so this job ends without touching anything. */
export type IngestOutcome = "done" | "gone" | "failed" | "paused" | "busy";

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

type Parsed = { blocks: Block[]; forceFlag: boolean; lowPages: Set<number> };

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
      return await run(deps, job);
    } catch (error) {
      return await handle(deps, job, error);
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

/** Marks the version failed with a plain message and queues its file for deletion, in one transaction. */
export async function failVersion(deps: IngestDeps, job: IngestJob, message: string): Promise<"failed" | "gone"> {
  return withUser(deps.pool, job.userId, async (tx) => {
    const version = await getVersion(tx, job.versionId);
    if (!version || !PROCESSING_STATUSES.includes(version.status)) return "gone";
    if (!(await guarded(tx, job.versionId, { status: "failed", error: message, stats: { resumeAt: null } })))
      return "gone";
    await deps.enqueue(tx, "purge-files", { userId: job.userId, keys: [version.fileKey] });
    return "failed";
  });
}

async function handle(deps: IngestDeps, job: IngestJob, error: unknown): Promise<IngestOutcome> {
  if (error instanceof GoneError || error instanceof NotFoundError || error instanceof StaleVersionError) return "gone";
  if (pgCode(error) === "23503") {
    // A foreign-key violation means the version is gone, unless it is still there, which is a bug to surface.
    const exists = await withUser(deps.pool, job.userId, async (tx) => (await getVersion(tx, job.versionId)) !== null);
    if (!exists) return "gone";
    throw error;
  }
  if (error instanceof BudgetExhaustedError) {
    const stats = { resumeAt: error.resetAt.toISOString() };
    const ok = await withUser(deps.pool, job.userId, (tx) =>
      guarded(tx, job.versionId, { status: "waiting_budget", stats }),
    );
    return ok ? "paused" : "gone";
  }
  const invalid = asValidation(error);
  if (invalid) return failVersion(deps, job, invalid.message);
  throw error;
}

function asValidation(error: unknown): ValidationError | null {
  if (error instanceof ValidationError) return error;
  if (error instanceof EncryptedPdfError) return new ValidationError("This PDF is password-protected.");
  if (error instanceof CorruptFileError) return new ValidationError(ERROR_MESSAGES.corrupt_file);
  if ((error as { name?: unknown } | null)?.name === "ObjectNotFoundError") return new ValidationError(GENERIC_FAILURE);
  return null;
}

async function run(deps: IngestDeps, job: IngestJob): Promise<IngestOutcome> {
  const { pool, userId, versionId } = { ...deps, ...job };
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(pool, userId, fn);
  const move = async (s: Parameters<typeof setVersionState>[2]): Promise<void> => {
    if (!(await db((tx) => guarded(tx, versionId, s)))) throw new GoneError();
  };

  const version = await db((tx) => getVersion(tx, versionId));
  if (!version) return "gone";
  if (version.status === "ready") return "done"; // a duplicate job: nothing left to do
  if (!PROCESSING_STATUSES.includes(version.status)) return "gone"; // failed or replaced: a stale job

  await move({ status: "reading", error: null, stats: { resumeAt: null } });
  const bytes = await deps.store.get(version.fileKey);
  const kind = sniffKind(bytes.subarray(0, SNIFF_BYTES), version.fileName);
  if (!kind) throw new ValidationError(ERROR_MESSAGES.unsupported_type);

  const parsed = await parse(deps, job, kind, bytes);
  const chunks = toChunkRows(chunkBlocks(parsed.blocks), version.title, parsed);
  if (chunks.length === 0) throw new ValidationError("We couldn't find any text in this file.");

  await move({ status: "indexing" });
  await embedAndWrite(deps, job, chunks);
  try {
    await db((tx) => activateVersion(tx, deps.enqueue, versionId));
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
  return "done";
}

// ---- parsing ----

async function parse(
  deps: IngestDeps,
  job: IngestJob,
  kind: "pdf" | "docx" | "txt" | "md",
  bytes: Uint8Array,
): Promise<Parsed> {
  if (kind === "pdf") return parsePdf(deps, job, bytes);
  if (kind === "docx") {
    const { blocks, flagged } = await docxToBlocks(bytes);
    return { blocks, forceFlag: flagged, lowPages: new Set() };
  }
  const text = new TextDecoder("utf-8").decode(bytes);
  return { blocks: textToBlocks(text, kind), forceFlag: false, lowPages: new Set() };
}

/** A page's blocks as Markdown, which is what page_parses stores; blocks always come back through markdownToBlocks. */
function blocksToMarkdown(blocks: Block[]): string {
  // Table blocks never occur in a text-layer page (the PDF reader emits headings and paragraphs only); the AI page reader (Task 17) will store tables as HTML.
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

async function parsePdf(deps: IngestDeps, job: IngestJob, bytes: Uint8Array): Promise<Parsed> {
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(deps.pool, job.userId, fn);
  const info = await inspectPdf(bytes);
  if (info.encrypted) throw new ValidationError("This PDF is password-protected.");
  if (info.pages > LIMITS.file.maxPages)
    throw new ValidationError(`This PDF has ${info.pages} pages; the limit is ${LIMITS.file.maxPages}.`);

  const layer = await readPdfTextLayer(bytes);
  // A page without any text keeps its own hash until the page reader hashes the rendered image.
  const hashes = layer.map((p) => sha256Hex(p.text.trim() ? normalizeForHash(p.text) : `blank-page:${p.pageNo}`));
  const hidden = layer.filter((p) => p.hasInvisibleText).map((p) => p.pageNo);

  await db(async (tx) => {
    await writeVersionPages(
      tx,
      job.versionId,
      layer.map((p, i) => ({ pageNo: p.pageNo, pageHash: hashes[i]! })),
    );
    if (!(await guarded(tx, job.versionId, { stats: { pagesTotal: layer.length, hiddenTextPages: hidden } })))
      throw new GoneError();
  });

  const readable = layer.flatMap((p, i) => (p.hasInvisibleText ? [] : [hashes[i]!]));
  const cached = await db((tx) => getPageParses(tx, readable, PARSER_VERSION));

  const pending = new Map<string, { pageHash: string; markdown: string }>();
  const lowPages = new Set<number>();
  const pages: Page[] = [];
  let done = 0;
  let reused = 0;
  const flush = async (): Promise<void> => {
    const rows = [...pending.values()].map((r) => ({
      ...r,
      parserVersion: PARSER_VERSION,
      confidence: "high" as const,
      source: "text_layer" as const,
    }));
    pending.clear();
    await db(async (tx) => {
      await putPageParses(tx, rows);
      if (!(await guarded(tx, job.versionId, { stats: { pagesDone: done, pagesReused: reused } })))
        throw new GoneError();
    });
  };

  for (const [i, p] of layer.entries()) {
    const hash = hashes[i]!;
    let blocks: Block[] = [];
    // Hidden text: no text at all from this page until the AI page reader reads it (Task 17).
    if (!p.hasInvisibleText) {
      const hit = cached.get(hash);
      let markdown: string;
      if (hit) {
        reused++;
        markdown = hit.markdown;
        if (hit.confidence === "low") lowPages.add(p.pageNo);
      } else {
        markdown = blocksToMarkdown(p.blocks);
        pending.set(hash, { pageHash: hash, markdown });
      }
      blocks = markdownToBlocks(markdown, p.pageNo);
    }
    const lines = blocks.flatMap((b) => (b.type === "table" ? [] : b.text.split("\n")));
    pages.push({ pageNo: p.pageNo, blocks, lines });
    done++;
    if (done % PAGE_PROGRESS_EVERY === 0 && done < layer.length) await flush();
  }
  await flush();
  if (lowPages.size > 0) {
    const low = [...lowPages];
    await db(async (tx) => {
      if (!(await guarded(tx, job.versionId, { stats: { lowConfidencePages: low } }))) throw new GoneError();
    });
  }

  return { blocks: mergeCrossPageTables(removeRepeatedHeadersFooters(pages)), forceFlag: false, lowPages };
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

async function embedAndWrite(deps: IngestDeps, job: IngestJob, chunks: ChunkRow[]): Promise<void> {
  const { pool } = deps;
  const db = <T>(fn: (tx: UserTx) => Promise<T>): Promise<T> => withUser(pool, job.userId, fn);
  const cost = { usd: 0 };
  const onUsage: OnUsage = async (u) => {
    cost.usd += u.costUsd;
    await db((tx) => insertAiUsage(tx, u));
  };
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
