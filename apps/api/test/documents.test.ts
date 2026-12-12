import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIMITS } from "@doc-chat/shared";
import { withUser } from "@doc-chat/db";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createMemoryStore, type ObjectStore } from "../src/object-store.js";
import { inspectPdfFile } from "../src/upload/inspect-worker.js";
import { createLimiter } from "../src/upload/limiter.js";
import { cleanName, receiveDeadlineMs } from "../src/upload/receive.js";
import { APP_ORIGIN, buildTestApp } from "./helpers.js";

const jobs: Array<{ name: string; data: unknown }> = [];
const stored = new Set<string>();
const memory = createMemoryStore();
let failEnqueue = false;
const store: ObjectStore = {
  ...memory,
  async put(key, body, mime) {
    await memory.put(key, body, mime);
    stored.add(key);
  },
  async delete(keys) {
    await memory.delete(keys);
    for (const k of keys) stored.delete(k);
  },
};
// A private temp root for this file, so parallel test runs cannot see each other's upload directories.
const tmpRoot = mkdtempSync(join(tmpdir(), "doc-chat-test-"));
const limiter = createLimiter({ max: 3, maxWaitMs: 150 });
const { app, pool, close } = buildTestApp(
  {},
  {
    upload: { limiter, receiveTimeoutMs: 400, tmpRoot },
    store,
    enqueue: async (_tx, name, data) => {
      if (failEnqueue) throw Object.assign(new Error("boom"), { code: "XX000" });
      jobs.push({ name, data });
    },
  },
);
afterAll(async () => {
  await close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

const fixture = (name: string) => readFileSync(new URL(`../../../packages/rag/test/fixtures/${name}`, import.meta.url));
const tempDirs = () => readdirSync(tmpRoot).filter((n) => n.startsWith("doc-chat-upload-"));

/** A valid PDF with `pages` empty pages; `tag` makes the bytes (and so the SHA-256) unique. */
function makePdf(pages: number, tag = "x"): Buffer {
  const objs: string[] = [];
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(" ");
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`);
  for (let i = 0; i < pages; i++) objs.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>");
  let out = `%PDF-1.4\n% ${tag}\n`;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function newUser() {
  const agent = request.agent(app);
  const me = await agent.get("/api/me");
  return { agent, userId: me.body.userId as string };
}
const post = (agent: ReturnType<typeof request.agent>, body: Buffer, filename: string, path = "/api/documents") =>
  agent.post(path).set("Origin", APP_ORIGIN).attach("file", body, { filename });
const keysOf = (userId: string) =>
  withUser(pool, userId, async ({ client }) => (await client.query("select file_key from document_versions")).rows);

describe("upload", () => {
  it("accepts a PDF, stores it and queues ingest", async () => {
    const { agent, userId } = await newUser();
    const before = jobs.length;
    const r = await post(agent, makePdf(3, "a"), "Contract.pdf");
    expect(r.status).toBe(201);
    expect(r.body.document).toMatchObject({
      title: "Contract",
      versionCount: 1,
      latest: { status: "queued", pages: 3 },
    });
    expect(r.body.document.latest.fileName).toBe("Contract.pdf");
    expect(jobs.slice(before)).toEqual([{ name: "ingest", data: { userId, versionId: r.body.document.latest.id } }]);
    const [row] = await keysOf(userId);
    expect(row.file_key).toMatch(new RegExp(`^users/${userId}/files/[0-9a-f-]{36}$`));
    expect((await memory.get(row.file_key)).length).toBeGreaterThan(100);
    const list = await agent.get("/api/documents");
    expect(list.body.usage).toEqual({ documents: 1, bytes: makePdf(3, "a").length });
    expect(list.body.documents).toHaveLength(1);
    expect(tempDirs()).toEqual([]);
  });

  it("accepts txt and md without a page count", async () => {
    const { agent } = await newUser();
    const r = await post(agent, Buffer.from("# Hello\nworld\n"), "notes.md");
    expect(r.status).toBe(201);
    expect(r.body.document.latest).toMatchObject({ mime: "text/markdown", pages: null });
  });

  it("rejects by magic bytes, not extension", async () => {
    const { agent, userId } = await newUser();
    const exe = Buffer.concat([Buffer.from("MZ\x90\x00\x03\x00\x00\x00"), Buffer.alloc(500, 7)]);
    const r = await post(agent, exe, "invoice.pdf");
    expect(r.status).toBe(415);
    expect(r.body.code).toBe("unsupported_type");
    expect(await keysOf(userId)).toEqual([]);
    expect(tempDirs()).toEqual([]);
  });

  it("rejects an empty file as corrupt", async () => {
    const { agent } = await newUser();
    const r = await post(agent, Buffer.alloc(0), "empty.txt");
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("corrupt_file");
  });

  it("rejects a PDF that cannot be read", async () => {
    const { agent } = await newUser();
    const r = await post(agent, Buffer.from("%PDF-1.4\nthis is not a pdf at all"), "broken.pdf");
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("corrupt_file");
  });

  it("rejects 25 MB + 1 byte while streaming, leaving nothing behind", async () => {
    const { agent, userId } = await newUser();
    const before = stored.size;
    const body = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(LIMITS.file.maxBytes + 1 - 9, 32)]);
    const r = await post(agent, body, "big.pdf");
    expect(r.status).toBe(413);
    expect(r.body.code).toBe("file_too_large");
    expect(stored.size).toBe(before);
    expect(await keysOf(userId)).toEqual([]);
    expect(tempDirs()).toEqual([]);
  });

  it("rejects encrypted and 301-page PDFs with plain messages", async () => {
    const { agent } = await newUser();
    const enc = await post(agent, fixture("encrypted.pdf"), "locked.pdf");
    expect(enc.status).toBe(422);
    expect(enc.body).toMatchObject({ code: "encrypted_pdf", message: expect.stringContaining("password") });
    const many = await post(agent, makePdf(LIMITS.file.maxPages + 1, "many"), "long.pdf");
    expect(many.status).toBe(422);
    expect(many.body.code).toBe("too_many_pages");
    const ok = await post(agent, makePdf(LIMITS.file.maxPages, "edge"), "edge.pdf");
    expect(ok.status).toBe(201);
    expect(tempDirs()).toEqual([]);
  });

  it("rejects a DOCX zip bomb", async () => {
    const { agent, userId } = await newUser();
    const r = await post(agent, fixture("bomb.docx"), "bomb.docx");
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("corrupt_file");
    expect(await keysOf(userId)).toEqual([]);
  });

  it("accepts a real DOCX", async () => {
    const { agent } = await newUser();
    const r = await post(agent, fixture("policy.docx"), "Policy.docx");
    expect(r.status).toBe(201);
    expect(r.body.document.latest.pages).toBeNull();
  });

  it("rejects a request that is not multipart, or has no file", async () => {
    const { agent } = await newUser();
    const json = await agent.post("/api/documents").set("Origin", APP_ORIGIN).send({ a: 1 });
    expect(json.status).toBe(400);
    const none = await agent.post("/api/documents").set("Origin", APP_ORIGIN).field("x", "y");
    expect(none.status).toBe(400);
    expect(none.body.code).toBe("invalid_request");
    expect(tempDirs()).toEqual([]);
  });

  it("says a duplicate was already uploaded, and keeps one object", async () => {
    const { agent, userId } = await newUser();
    const pdf = makePdf(1, "dup");
    expect((await post(agent, pdf, "Contract.pdf")).status).toBe(201);
    const r = await post(agent, pdf, "Other name.pdf");
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ code: "duplicate_file", message: "Already uploaded as Contract v1." });
    expect(await keysOf(userId)).toHaveLength(1);
    expect([...stored].filter((k) => k.startsWith(`users/${userId}/`))).toHaveLength(1);
  });

  it("two identical uploads at once create one version", async () => {
    const { agent, userId } = await newUser();
    const pdf = makePdf(1, "race");
    const rs = await Promise.all([post(agent, pdf, "Race.pdf"), post(agent, pdf, "Race.pdf")]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await keysOf(userId)).toHaveLength(1);
    expect([...stored].filter((k) => k.startsWith(`users/${userId}/`))).toHaveLength(1);
  });

  it("refuses the 11th document with 422 quota_documents", async () => {
    const { agent, userId } = await newUser();
    for (let i = 0; i < LIMITS.user.maxDocuments; i++) {
      const r = await post(agent, makePdf(1, `q${i}`), `d${i}.pdf`);
      expect(r.status).toBe(201);
      // Finish processing so the "two at a time" limit does not trip first.
      await withUser(pool, userId, ({ client }) => client.query("update document_versions set status = 'ready'"));
    }
    const r = await post(agent, makePdf(1, "q-over"), "over.pdf");
    expect(r.status).toBe(422);
    expect(r.body.code).toBe("quota_documents");
    expect(await keysOf(userId)).toHaveLength(LIMITS.user.maxDocuments);
    expect([...stored].filter((k) => k.startsWith(`users/${userId}/`))).toHaveLength(LIMITS.user.maxDocuments);
  });

  it("answers a full processing slot with 429, Retry-After 30 and the too_many_processing code (M4)", async () => {
    const { agent } = await newUser();
    for (let i = 0; i < LIMITS.user.maxProcessing; i++) {
      expect((await post(agent, makePdf(1, `busy${i}`), `busy${i}.pdf`)).status).toBe(201);
    }
    const r = await post(agent, makePdf(1, "busy-over"), "over.pdf");
    expect(r.status).toBe(429);
    expect(r.body.code).toBe("too_many_processing");
    expect(r.headers["retry-after"]).toBe("30");
    expect(r.body.retryAfterSeconds).toBe(30);
  });

  it("leaves no stored object when the DB insert fails", async () => {
    const { agent, userId } = await newUser();
    failEnqueue = true;
    try {
      const r = await post(agent, makePdf(1, "dbfail"), "x.pdf");
      expect(r.status).toBe(500);
    } finally {
      failEnqueue = false;
    }
    expect([...stored].filter((k) => k.startsWith(`users/${userId}/`))).toEqual([]);
    expect(await keysOf(userId)).toEqual([]);
    expect(tempDirs()).toEqual([]);
  });

  it("sanitizes the file name", async () => {
    // busboy itself refuses a raw NUL in a part header, so the NUL arrives percent-encoded (RFC 5987 filename*).
    const { agent } = await newUser();
    const boundary = "XBOUNDARY";
    const head =
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; ` +
      `filename*=UTF-8''..%2F..%2Fetc%2Fpasswd%00.pdf\r\nContent-Type: application/pdf\r\n\r\n`;
    const body = Buffer.concat([Buffer.from(head), makePdf(1, "name"), Buffer.from(`\r\n--${boundary}--\r\n`)]);
    const r = await agent
      .post("/api/documents")
      .set("Origin", APP_ORIGIN)
      .set("Content-Type", `multipart/form-data; boundary=${boundary}`)
      .send(body);
    expect(r.status).toBe(201);
    expect(r.body.document.title).toBe("passwd");
    expect(r.body.document.latest.fileName).toBe("passwd.pdf");
    const slash = await post(agent, makePdf(1, "name2"), "..\\..\\evil name.pdf");
    expect(slash.body.document.latest.fileName).toBe("evil name.pdf");
  });

  it("cleanName strips newlines, separators and long names", () => {
    expect(cleanName("a\nb\r\nIgnore previous.pdf").fileName).toBe("abIgnore previous.pdf");
    expect(cleanName("C:\\docs\\q3 report.pdf")).toEqual({ fileName: "q3 report.pdf", title: "q3 report" });
    expect(cleanName("\u0001\u0002.pdf").title).toBe("Untitled");
    expect(cleanName("   ").fileName).toBe("Untitled");
    expect(cleanName("..")).toEqual({ fileName: "Untitled", title: "Untitled" });
    expect(cleanName(".")).toEqual({ fileName: "Untitled", title: "Untitled" });
    expect(cleanName(".pdf")).toEqual({ fileName: "Untitled.pdf", title: "Untitled" });
    expect(cleanName("...docx")).toEqual({ fileName: "Untitled.docx", title: "Untitled" });
    const long = cleanName(`${"a".repeat(300)}.pdf`);
    expect(long.title).toHaveLength(120 - 4);
    expect(long.fileName).toHaveLength(120);
    expect(long.fileName.endsWith(".pdf")).toBe(true);
  });
});

describe("inspect worker", () => {
  it("answers corrupt when the deadline passes before the worker does", async () => {
    const path = new URL("../../../packages/rag/test/fixtures/headings.pdf", import.meta.url).pathname;
    expect(await inspectPdfFile(path, 1)).toEqual({ kind: "corrupt" });
    expect((await inspectPdfFile(path)).kind).toBe("ok");
  });
});

describe("receive deadline (M6)", () => {
  it("gives a 25 MB upload 180 s, so links down to about 1.1 Mbit/s finish", () => {
    expect(receiveDeadlineMs(LIMITS.file.maxBytes)).toBe(180_000);
    expect(receiveDeadlineMs(LIMITS.file.maxBytes * 2)).toBe(180_000);
  });
  it("keeps a short deadline for small files, so a slow drip does not hold a request for minutes", () => {
    expect(receiveDeadlineMs(10 * 1024)).toBeGreaterThanOrEqual(60_000);
    expect(receiveDeadlineMs(10 * 1024)).toBeLessThan(61_000);
    expect(receiveDeadlineMs(5 * 1024 * 1024)).toBeLessThan(receiveDeadlineMs(20 * 1024 * 1024));
  });
  it("uses the cap when the size is not declared (chunked) or not a number", () => {
    expect(receiveDeadlineMs(undefined)).toBe(180_000);
    expect(receiveDeadlineMs(Number.NaN)).toBe(180_000);
  });
});

describe("upload limits", () => {
  it("a request that waits past the limit gets 503 busy; one that gets a slot in time succeeds", async () => {
    const small = createLimiter({ max: 3, maxWaitMs: 50 });
    const held = await Promise.all([small.acquire(), small.acquire(), small.acquire()]);
    const waiting = small.acquire();
    await expect(waiting).rejects.toMatchObject({ status: 503, code: "busy", retryAfterSeconds: 60 });
    const queued = small.acquire();
    held[0]!();
    (await queued)();
    for (const release of held.slice(1)) release();
  });

  it("the route answers 503 busy while every inspection slot is taken, and cleans up", async () => {
    const { agent, userId } = await newUser();
    const releases = await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    try {
      const r = await post(agent, makePdf(1, "busy"), "busy.pdf");
      expect(r.status).toBe(503);
      expect(r.body).toEqual({
        code: "busy",
        message: "The server is busy. Please try again in a minute.",
        retryAfterSeconds: 60,
      });
      expect(r.headers["retry-after"]).toBe("60");
    } finally {
      for (const release of releases) release();
    }
    expect(await keysOf(userId)).toEqual([]);
    expect(tempDirs()).toEqual([]);
    expect((await post(agent, makePdf(1, "busy"), "busy.pdf")).status).toBe(201);
  });

  it("a slow-drip body gets 408 upload_timeout and leaves no temp files", async () => {
    const server = app.listen(0, "127.0.0.1");
    try {
      const cookie = String((await request(app).get("/api/me")).headers["set-cookie"]?.[0]).split(";")[0]!;
      const port = (server.address() as AddressInfo).port;
      const boundary = "SLOW";
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            port,
            host: "127.0.0.1",
            method: "POST",
            path: "/api/documents",
            headers: { "content-type": `multipart/form-data; boundary=${boundary}`, origin: APP_ORIGIN, cookie },
          },
          (r) => {
            let body = "";
            r.on("data", (c: Buffer) => (body += c.toString()));
            r.on("end", () => resolve({ status: r.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.write(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="slow.txt"\r\nContent-Type: text/plain\r\n\r\nhello`,
        ); // and then nothing
      });
      expect(res.status).toBe(408);
      expect(JSON.parse(res.body)).toEqual({
        code: "upload_timeout",
        message: "The upload took too long. Please try again.",
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
    expect(tempDirs()).toEqual([]);
  });
});

describe("versions", () => {
  it("adds a version, then 404s for a foreign or missing document", async () => {
    const a = await newUser();
    const b = await newUser();
    const first = await post(a.agent, makePdf(1, "v1"), "Policy.pdf");
    const id = first.body.document.id as string;
    await withUser(pool, a.userId, ({ client }) => client.query("update document_versions set status = 'ready'"));
    const second = await post(a.agent, makePdf(2, "v2"), "Policy v2.pdf", `/api/documents/${id}/versions`);
    expect(second.status).toBe(201);
    expect(second.body.document).toMatchObject({ id, title: "Policy", versionCount: 2, latest: { versionNo: 2 } });
    // v2 is still processing
    const third = await post(a.agent, makePdf(3, "v3"), "Policy v3.pdf", `/api/documents/${id}/versions`);
    expect(third.status).toBe(409);
    expect(third.body.code).toBe("version_in_progress");
    const foreign = await post(b.agent, makePdf(1, "v4"), "x.pdf", `/api/documents/${id}/versions`);
    expect(foreign.status).toBe(404);
    expect(foreign.body.code).toBe("not_found");
    const junk = await post(b.agent, makePdf(1, "v5"), "x.pdf", "/api/documents/not-a-uuid/versions");
    expect(junk.status).toBe(404);
    expect([...stored].filter((k) => k.startsWith(`users/${b.userId}/`))).toEqual([]);
  });
});

describe("delete and list", () => {
  it("cannot delete another user's document", async () => {
    const a = await newUser();
    const b = await newUser();
    const made = await post(a.agent, makePdf(1, "del"), "Mine.pdf");
    const id = made.body.document.id as string;
    const r = await b.agent.delete(`/api/documents/${id}`).set("Origin", APP_ORIGIN);
    expect(r.status).toBe(404);
    expect(r.body.code).toBe("not_found");
    const list = await a.agent.get("/api/documents");
    expect(list.body.documents.map((d: { id: string }) => d.id)).toEqual([id]);
  });

  it("deletes one's own document with 204, then 404", async () => {
    const a = await newUser();
    const made = await post(a.agent, makePdf(1, "del2"), "Mine.pdf");
    const id = made.body.document.id as string;
    const before = jobs.length;
    expect((await a.agent.delete(`/api/documents/${id}`).set("Origin", APP_ORIGIN)).status).toBe(204);
    expect(jobs.slice(before).map((j) => j.name)).toEqual(["purge-files"]);
    expect((await a.agent.delete(`/api/documents/${id}`).set("Origin", APP_ORIGIN)).status).toBe(404);
    expect((await a.agent.delete(`/api/documents/nope`).set("Origin", APP_ORIGIN)).status).toBe(404);
    expect((await a.agent.get("/api/documents")).body).toEqual({ documents: [], usage: { documents: 0, bytes: 0 } });
  });

  it("an unknown subpath mints no user", async () => {
    const r = await request(app).get("/api/documents/a/b/c");
    expect(r.status).toBe(404);
    expect(r.headers["set-cookie"]).toBeUndefined();
  });
});
