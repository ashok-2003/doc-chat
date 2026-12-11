import type { SseEvent } from "@doc-chat/shared";
import { describe, expect, it } from "vitest";
import { parseSse } from "@/lib/sse";

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const s of chunks) c.enqueue(enc.encode(s));
      c.close();
    },
  });
}
async function all(it: AsyncIterable<SseEvent>) {
  const out: SseEvent[] = [];
  for await (const e of it) out.push(e);
  return out;
}

describe("parseSse", () => {
  it("parses SSE frames split across chunks", async () => {
    const ev = await all(
      parseSse(streamOf(['event: x\ndata: {"type":"pro', 'gress","stage":"searching","message":"m"}\n\n'])),
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ type: "progress", message: "m" });
  });

  it("handles several frames, CRLF and a frame split inside a multi-byte character", async () => {
    const enc = new TextEncoder().encode('data: {"type":"claim","index":0,"text":"नमस्ते","citations":[1]}\r\n\r\n');
    const cut = 40;
    const ev = await all(
      parseSse(
        new ReadableStream({
          start(c) {
            c.enqueue(enc.slice(0, cut));
            c.enqueue(enc.slice(cut));
            c.enqueue(new TextEncoder().encode('data: {"type":"progress","stage":"writing","message":"w"}\n\n'));
            c.close();
          },
        }),
      ),
    );
    expect(ev.map((e) => e.type)).toEqual(["claim", "progress"]);
    expect(ev[0]).toMatchObject({ text: "नमस्ते" });
  });

  it("skips frames that are not valid events", async () => {
    const ev = await all(parseSse(streamOf(["data: not json\n\n", 'data: {"type":"nope"}\n\n', ": ping\n\n"])));
    expect(ev).toEqual([]);
  });
});
