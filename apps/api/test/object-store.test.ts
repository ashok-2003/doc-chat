import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectNotFoundError, createMemoryStore, createS3Store, type ObjectStore } from "../src/object-store.js";

const text = (s: string) => new TextEncoder().encode(s);
const decode = (b: Uint8Array) => new TextDecoder().decode(b);

let minio: StartedTestContainer | undefined;
const stores: Array<[string, () => ObjectStore]> = [["memory", createMemoryStore]];

beforeAll(async () => {
  const compose = await readFile(fileURLToPath(new URL("../../../docker-compose.yml", import.meta.url)), "utf8");
  const image = compose.match(/^\s*image:\s*(pgsty\/minio:\S+)\s*$/m)?.[1];
  if (!image) throw new Error("docker-compose.yml has no minio image");
  minio = await new GenericContainer(image)
    .withCommand(["server", "/data"])
    .withEnvironment({ MINIO_ROOT_USER: "test-user", MINIO_ROOT_PASSWORD: "test-secret-1234" })
    .withExposedPorts(9000)
    .withWaitStrategy(Wait.forHttp("/minio/health/live", 9000))
    .start();
  const endpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
  const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
  await new S3Client({
    endpoint,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "test-user", secretAccessKey: "test-secret-1234" },
  }).send(new CreateBucketCommand({ Bucket: "test" }));
  stores.push([
    "s3",
    () =>
      createS3Store({
        S3_ENDPOINT: endpoint,
        S3_REGION: "us-east-1",
        S3_BUCKET: "test",
        S3_ACCESS_KEY_ID: "test-user",
        S3_SECRET_ACCESS_KEY: "test-secret-1234",
      }),
  ]);
});
afterAll(async () => {
  await minio?.stop();
});

describe("memory and S3 stores agree", () => {
  for (const name of ["memory", "s3"]) {
    const make = (): ObjectStore => stores.find(([n]) => n === name)![1]();

    it(`${name}: put bytes, get them back`, async () => {
      const store = make();
      await store.put("a/bytes.txt", text("hello"), "text/plain");
      expect(decode(await store.get("a/bytes.txt"))).toBe("hello");
    });

    it(`${name}: put a stream (larger than one part), overwrite`, async () => {
      const store = make();
      const big = Buffer.alloc(6 * 1024 * 1024, 7);
      await store.put(
        "a/stream.bin",
        Readable.from([big.subarray(0, 3_000_000), big.subarray(3_000_000)]),
        "application/octet-stream",
      );
      const got = await store.get("a/stream.bin");
      expect(got.byteLength).toBe(big.byteLength);
      expect(Buffer.from(got).equals(big)).toBe(true);
      await store.put("a/stream.bin", text("small"), "text/plain");
      expect(decode(await store.get("a/stream.bin"))).toBe("small");
    });

    it(`${name}: get of a missing key throws ObjectNotFoundError`, async () => {
      await expect(make().get("a/missing")).rejects.toBeInstanceOf(ObjectNotFoundError);
    });

    it(`${name}: delete removes keys and ignores missing ones`, async () => {
      const store = make();
      await store.put("d/one", text("1"), "text/plain");
      await store.put("d/two", text("2"), "text/plain");
      await store.delete(["d/one", "d/never-existed"]);
      await expect(store.get("d/one")).rejects.toBeInstanceOf(ObjectNotFoundError);
      expect(decode(await store.get("d/two"))).toBe("2");
      await store.delete([]);
    });

    it(`${name}: signedUrl`, async () => {
      const store = make();
      await store.put("u/file.txt", text("signed"), "text/plain");
      const url = await store.signedUrl("u/file.txt", 60);
      if (name === "memory") {
        expect(url).toBe("memory://u/file.txt?expires=60");
      } else {
        expect(url).toMatch(/X-Amz-Signature=/);
        expect(await (await fetch(url)).text()).toBe("signed");
      }
    });
  }

  it("s3: other failures are not reported as not-found", async () => {
    const broken = createS3Store({
      S3_ENDPOINT: "http://127.0.0.1:1",
      S3_REGION: "us-east-1",
      S3_BUCKET: "test",
      S3_ACCESS_KEY_ID: "x",
      S3_SECRET_ACCESS_KEY: "y",
    });
    const error = await broken.get("a/bytes.txt").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ObjectNotFoundError);
    const wrongBucket = createS3Store({
      S3_ENDPOINT: `http://${minio!.getHost()}:${minio!.getMappedPort(9000)}`,
      S3_REGION: "us-east-1",
      S3_BUCKET: "no-such-bucket",
      S3_ACCESS_KEY_ID: "test-user",
      S3_SECRET_ACCESS_KEY: "test-secret-1234",
    });
    const e2 = await wrongBucket.get("k").catch((e: unknown) => e);
    expect(e2).not.toBeInstanceOf(ObjectNotFoundError);
  });

  it("s3: signed links use S3_PUBLIC_ENDPOINT when set", async () => {
    const store = createS3Store({
      S3_ENDPOINT: "http://minio:9000",
      S3_PUBLIC_ENDPOINT: "http://localhost:59100",
      S3_REGION: "us-east-1",
      S3_BUCKET: "test",
      S3_ACCESS_KEY_ID: "x",
      S3_SECRET_ACCESS_KEY: "y",
    });
    expect(new URL(await store.signedUrl("u/f.pdf", 60)).origin).toBe("http://localhost:59100");
  });

  it("s3: deletes more than 1000 keys in batches", async () => {
    const store = make("s3");
    const keys = Array.from({ length: 1005 }, (_, i) => `many/${i}`);
    for (let i = 0; i < keys.length; i += 50)
      await Promise.all(keys.slice(i, i + 50).map((k) => store.put(k, text("x"), "text/plain")));
    await store.delete(keys);
    await expect(store.get("many/0")).rejects.toThrow();
    await expect(store.get("many/1004")).rejects.toThrow();
  }, 120_000);
});

function make(name: string): ObjectStore {
  return stores.find(([n]) => n === name)![1]();
}
