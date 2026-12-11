import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { RAG } from "@doc-chat/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createVoyageReranker, costOf, type Usage } from "../src/index.js";

let server: Server | undefined;

afterEach(async () => {
  server?.closeAllConnections();
  await new Promise((r) => server?.close(r) ?? r(undefined));
  server = undefined;
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

async function body(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return JSON.parse(raw);
}

describe("voyage reranker", () => {
  it("voyage times out and throws", async () => {
    const baseUrl = await serve(() => {
      /* never answers */
    });
    const r = createVoyageReranker({ apiKey: "k", onUsage: () => {}, baseUrl });
    const t0 = performance.now();
    await expect(r.rerank("q", ["a", "b"], 2)).rejects.toMatchObject({ name: "TimeoutError" });
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeGreaterThanOrEqual(RAG.rerankTimeoutMs - 50);
    expect(elapsed).toBeLessThan(3_500);
  });

  it("sends the documented request, maps scores and meters the tokens", async () => {
    const seen: { method?: string; url?: string; auth?: string; body?: unknown } = {};
    const baseUrl = await serve(async (req, res) => {
      Object.assign(seen, { method: req.method, url: req.url, auth: req.headers.authorization, body: await body(req) });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          data: [
            { index: 1, relevance_score: 0.91 },
            { index: 0, relevance_score: 0.12 },
          ],
          model: "rerank-3-lite",
          usage: { total_tokens: 1_234 },
        }),
      );
    });
    const usage: Usage[] = [];
    const r = createVoyageReranker({ apiKey: "key-1", onUsage: (u) => void usage.push(u), baseUrl });
    expect(await r.rerank("late fee", ["a", "b", "c"], 2)).toEqual([
      { index: 1, score: 0.91 },
      { index: 0, score: 0.12 },
    ]);
    expect(seen).toEqual({
      method: "POST",
      url: "/v1/rerank",
      auth: "Bearer key-1",
      body: { query: "late fee", documents: ["a", "b", "c"], model: "rerank-3-lite", top_k: 2 },
    });
    expect(usage).toEqual([
      {
        kind: "rerank",
        model: "rerank-3-lite",
        inputTokens: 1_234,
        outputTokens: 0,
        costUsd: costOf("rerank-3-lite", 1_234, 0),
      },
    ]);
  });

  it("throws on an error status without metering", async () => {
    const baseUrl = await serve((_req, res) => {
      res.statusCode = 429;
      res.end('{"detail":"slow down"}');
    });
    const usage: Usage[] = [];
    const r = createVoyageReranker({ apiKey: "k", onUsage: (u) => void usage.push(u), baseUrl });
    await expect(r.rerank("q", ["a"], 1)).rejects.toThrow(/429/);
    expect(usage).toEqual([]);
  });

  it("stops when the caller aborts", async () => {
    const baseUrl = await serve(() => {
      /* never answers */
    });
    const r = createVoyageReranker({ apiKey: "k", onUsage: () => {}, baseUrl });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = performance.now();
    await expect(r.rerank("q", ["a"], 1, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  it("skips the call when there is nothing to rank", async () => {
    const usage: Usage[] = [];
    const r = createVoyageReranker({
      apiKey: "k",
      onUsage: (u) => void usage.push(u),
      baseUrl: "http://127.0.0.1:9/v1",
    });
    expect(await r.rerank("q", [], 5)).toEqual([]);
    expect(usage).toEqual([]);
  });
});
