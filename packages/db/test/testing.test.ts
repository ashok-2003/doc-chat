// The test services other packages start through @doc-chat/db/testing.
import { connect } from "node:net";
import { expect, it } from "vitest";
import { startTestRedis } from "../src/testing.js";

function ping(url: string): Promise<string> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = connect(Number(port), hostname, () => socket.write("PING\r\n"));
    socket.once("data", (reply) => {
      socket.end();
      resolve(reply.toString());
    });
    socket.once("error", reject);
  });
}

it("startTestRedis starts a Redis that answers", async () => {
  const redis = await startTestRedis();
  try {
    expect(redis.url).toMatch(/^redis:\/\//);
    expect(await ping(redis.url)).toBe("+PONG\r\n");
  } finally {
    await redis.stop();
  }
});
