import { readFileSync } from "node:fs";

/** Reads a fixture written by scripts/make-fixtures.ts. */
export const fx = (name: string): Uint8Array =>
  new Uint8Array(readFileSync(new URL(`../fixtures/${name}`, import.meta.url)));
