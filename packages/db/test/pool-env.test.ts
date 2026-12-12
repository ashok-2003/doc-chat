import { expect, it } from "vitest";
import { createPool, poolMaxFromEnv } from "../src/client.js";

it("DB_POOL_MAX: 10 unless set, and an explicit max wins", async () => {
  expect(poolMaxFromEnv({})).toBe(10);
  expect(poolMaxFromEnv({ DB_POOL_MAX: "4" })).toBe(4);
  expect(poolMaxFromEnv({ DB_POOL_MAX: "x" })).toBe(10);
  const a = createPool("postgres://u:p@127.0.0.1:1/db");
  const b = createPool("postgres://u:p@127.0.0.1:1/db", 3);
  expect((a.options as { max: number }).max).toBe(10);
  expect((b.options as { max: number }).max).toBe(3);
  await Promise.all([a.end(), b.end()]);
});
