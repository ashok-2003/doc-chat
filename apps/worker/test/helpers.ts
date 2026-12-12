import { createHash, randomUUID } from "node:crypto";
import { deflateSync, crc32 } from "node:zlib";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PDFDocument, StandardFonts } from "@cantoo/pdf-lib";
import { createFakeProviders, type OnUsage, type Providers, type SpendGuard } from "@doc-chat/ai";
import { createMemoryStore } from "@doc-chat/api/object-store";
import { createEnqueue, createPool, createUpload, withUser, type Enqueue } from "@doc-chat/db";
import { createTestUser } from "@doc-chat/db/testing";
import type pg from "pg";
import { PgBoss } from "pg-boss";
import { inject, vi } from "vitest";
import type { IngestDeps } from "../src/ingest.js";

const fixture = (name: string): Promise<Uint8Array> =>
  readFile(fileURLToPath(new URL(`../../../packages/rag/test/fixtures/${name}`, import.meta.url)));
export const readFixture = fixture;

export type Env = {
  pool: pg.Pool;
  boss: PgBoss;
  enqueue: Enqueue;
  store: ReturnType<typeof createMemoryStore>;
  stop(): Promise<void>;
};

export async function startEnv(): Promise<Env> {
  const runtimeUrl = inject("runtimeUrl");
  const pool = createPool(runtimeUrl, 6);
  const boss = new PgBoss({ connectionString: runtimeUrl, migrate: false, supervise: false, schedule: false });
  await boss.start();
  return {
    pool,
    boss,
    enqueue: createEnqueue(boss),
    store: createMemoryStore(),
    stop: async () => {
      await boss.stop({ graceful: false });
      await pool.end();
    },
  };
}

/** Counts embedding calls; `onCall` runs before each one (a hook to change the world while an embed is in flight). */
export type Spy = { calls: number; texts: number; reset(): void; onCall?: () => Promise<void> };

/** Page-reader calls: how many, and the text-layer hint each got. */
export type ReaderSpy = { hints: string[]; pages: number[] };

export function makeDeps(
  env: Env,
  opts: {
    embedDelayMs?: number;
    spy?: Spy;
    spend?: Partial<SpendGuard>;
    /** Replaces the fake page reader's answer (it still records the call in `readerSpy`). */
    readPage?: Providers["reader"]["readPage"];
  } = {},
) {
  const readerSpy: ReaderSpy = { hints: [], pages: [] };
  const spy: Spy = opts.spy ?? {
    calls: 0,
    texts: 0,
    reset() {
      this.calls = 0;
      this.texts = 0;
    },
  };
  const ai = (onUsage: OnUsage): Providers => {
    const providers = createFakeProviders({ onUsage, script: { embedDelayMs: opts.embedDelayMs } });
    return {
      ...providers,
      reader: {
        readPage: async (i) => {
          readerSpy.hints.push(i.textLayer);
          readerSpy.pages.push(i.pageNo);
          return (opts.readPage ?? providers.reader.readPage)(i);
        },
      },
      embedder: {
        ...providers.embedder,
        embedDocuments: async (texts) => {
          spy.calls++;
          spy.texts += texts.length;
          await spy.onCall?.();
          return providers.embedder.embedDocuments(texts);
        },
      },
    };
  };
  const spend = {
    takeAiPages: vi.fn(async (_userId: string, wanted: number) => wanted),
    refundAiPages: vi.fn(async () => {}),
    reserve: vi.fn(async () => {}),
    settle: vi.fn(async () => {}),
    ...opts.spend,
  } as unknown as SpendGuard;
  const deps: IngestDeps = { pool: env.pool, store: env.store, ai, spend, enqueue: env.enqueue };
  return { deps, spy, spend, readerSpy };
}

export async function newUser(env: Env): Promise<string> {
  return createTestUser(env.pool);
}

/** Stores `bytes` and records the upload (a new document, or a new version of `documentId`). */
export async function upload(
  env: Env,
  userId: string,
  f: { name: string; bytes: Uint8Array; title?: string; documentId?: string; mime?: string },
): Promise<{ userId: string; versionId: string; documentId: string }> {
  const fileKey = `users/${userId}/files/${randomUUID()}`;
  await env.store.put(fileKey, f.bytes, f.mime ?? "application/octet-stream");
  const created = await withUser(env.pool, userId, (tx) =>
    createUpload(tx, env.enqueue, {
      documentId: f.documentId,
      title: f.title ?? f.name,
      fileName: f.name,
      fileKey,
      sha256: createHash("sha256").update(f.bytes).digest("hex"),
      mime: f.mime ?? "application/octet-stream",
      bytes: f.bytes.length,
      pages: null,
    }),
  );
  return { userId, versionId: created.versionId, documentId: created.documentId };
}

export const textFile = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A PDF whose pages each hold a heading (larger type) and body lines. */
export async function makePdf(pages: { heading: string; body: string[] }[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  for (const p of pages) {
    const page = doc.addPage([612, 792]);
    page.drawText(p.heading, { x: 72, y: 720, size: 18, font: bold });
    p.body.forEach((line, i) => page.drawText(line, { x: 72, y: 690 - i * 15, size: 11, font: regular }));
  }
  return doc.save();
}

export type VersionRow = { status: string; error: string | null; stats: Record<string, number | number[]> };

export async function version(env: Env, userId: string, versionId: string): Promise<VersionRow | null> {
  return withUser(env.pool, userId, async (tx) => {
    const { rows } = await tx.client.query<VersionRow>(
      "SELECT status, error, stats FROM document_versions WHERE id = $1",
      [versionId],
    );
    return rows[0] ?? null;
  });
}

export async function waitForStatus(env: Env, userId: string, versionId: string, status: string): Promise<void> {
  for (let i = 0; i < 600; i++) {
    if ((await version(env, userId, versionId))?.status === status) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Version never reached ${status}.`);
}

const COUNTED_TABLES = [
  "documents",
  "document_versions",
  "version_pages",
  "version_chunks",
  "page_parses",
  "chunk_contents",
] as const;

export async function rowCounts(env: Env, userId: string): Promise<Record<string, number>> {
  return withUser(env.pool, userId, async (tx) => {
    const out: Record<string, number> = {};
    for (const t of COUNTED_TABLES) {
      const { rows } = await tx.client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t}`);
      out[t] = rows[0]!.n;
    }
    return out;
  });
}

export async function jobs(env: Env, queue: string): Promise<{ data: { keys?: string[]; userId?: string } }[]> {
  const { rows } = await env.pool.query<{ data: { keys?: string[]; userId?: string } }>(
    "SELECT data FROM pgboss.job WHERE name = $1",
    [queue],
  );
  return rows;
}

const crcChunk = (type: string, data: Buffer): Buffer => {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

/** A 3x3 black-and-white PNG whose nine pixels spell `n` in binary: every n below 512 is a different image. */
function numberedPng(n: number): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(3, 0);
  ihdr.writeUInt32BE(3, 4);
  ihdr.set([8, 2, 0, 0, 0], 8); // 8-bit RGB
  const rows: number[] = [];
  for (let y = 0; y < 3; y++) {
    rows.push(0);
    for (let x = 0; x < 3; x++) {
      const v = (n >> (y * 3 + x)) & 1 ? 0 : 255;
      rows.push(v, v, v);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    crcChunk("IHDR", ihdr),
    crcChunk("IDAT", deflateSync(Buffer.from(rows))),
    crcChunk("IEND", Buffer.alloc(0)),
  ]);
}

/** A PDF of `count` image-only pages (scans), each a different image so none is served from another's cache. */
export async function makeScanPdf(count: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  for (let n = 0; n < count; n++) {
    const page = doc.addPage([612, 792]);
    page.drawImage(await doc.embedPng(numberedPng(n)), { x: 0, y: 0, width: 612, height: 792 });
  }
  return doc.save();
}
