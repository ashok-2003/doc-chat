import { Readable } from "node:stream";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

export interface ObjectStore {
  put(key: string, body: Readable | Uint8Array, mime: string): Promise<void>;
  /** The whole object. Throws if the key does not exist. */
  get(key: string): Promise<Uint8Array>;
  /** Deletes the keys; keys that do not exist are ignored. */
  delete(keys: string[]): Promise<void>;
  signedUrl(key: string, seconds: number): Promise<string>;
}

export type S3Env = {
  S3_ENDPOINT: string;
  S3_REGION: string;
  S3_BUCKET: string;
  S3_ACCESS_KEY_ID: string;
  S3_SECRET_ACCESS_KEY: string;
};

const DELETE_BATCH = 1000;

export function createS3Store(env: S3Env): ObjectStore {
  const client = new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    forcePathStyle: true, // MinIO and R2 both accept path-style addressing
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  });
  const Bucket = env.S3_BUCKET;

  return {
    async put(key, body, mime) {
      if (body instanceof Readable) {
        await new Upload({ client, params: { Bucket, Key: key, Body: body, ContentType: mime } }).done();
      } else {
        await client.send(new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: mime }));
      }
    },
    async get(key) {
      const out = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!out.Body) throw new Error("The object has no body.");
      return out.Body.transformToByteArray();
    },
    async delete(keys) {
      for (let i = 0; i < keys.length; i += DELETE_BATCH) {
        const batch = keys.slice(i, i + DELETE_BATCH);
        const out = await client.send(
          new DeleteObjectsCommand({ Bucket, Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true } }),
        );
        // A key that is already gone is not an error in S3; anything else is.
        const failed = out.Errors?.filter((e) => e.Code !== "NoSuchKey");
        if (failed?.length) throw new Error(`Could not delete ${failed.length} objects (${failed[0]?.Code}).`);
      }
    },
    signedUrl(key, seconds) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: seconds });
    },
  };
}

async function collect(body: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of body) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

/** In-memory store for tests and the fake-everything dev mode. */
export function createMemoryStore(): ObjectStore {
  const objects = new Map<string, Uint8Array>();
  return {
    async put(key, body) {
      objects.set(key, body instanceof Readable ? await collect(body) : new Uint8Array(body));
    },
    async get(key) {
      const body = objects.get(key);
      if (!body) throw new Error("No such key.");
      return new Uint8Array(body);
    },
    async delete(keys) {
      for (const key of keys) objects.delete(key);
    },
    async signedUrl(key, seconds) {
      return `memory://${key}?expires=${seconds}`;
    },
  };
}
