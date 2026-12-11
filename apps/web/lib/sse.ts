import { SseEventSchema, type SseEvent } from "@doc-chat/shared";

function frameToEvent(frame: string): SseEvent | null {
  const data = frame
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (!data) return null;
  try {
    const parsed = SseEventSchema.safeParse(JSON.parse(data));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Parses a `text/event-stream` body (fetch POST; EventSource cannot POST) into validated events. */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const event = frameToEvent(frame);
        if (event) yield event;
      }
      if (done) break;
    }
    const last = frameToEvent(buffer);
    if (last) yield last;
  } finally {
    reader.releaseLock();
  }
}
