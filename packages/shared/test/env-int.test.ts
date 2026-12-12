import { expect, it } from "vitest";
import { positiveIntFromEnv } from "../src/env-int.js";

it("reads a positive integer and otherwise gives the fallback", () => {
  expect(positiveIntFromEnv("256", 512)).toBe(256);
  expect(positiveIntFromEnv(" 8 ", 512)).toBe(8);
  for (const bad of [undefined, "", "0", "-1", "1.5", "abc", "1e3", "99999999999999999999"])
    expect(positiveIntFromEnv(bad, 512)).toBe(512);
});
