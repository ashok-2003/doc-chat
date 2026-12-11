import { Readable } from "node:stream";
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

/** The key does not exist in the store. Any other failure is a plain Error (outage, bad credentials, bad bucket). */
export class ObjectNotFoundError extends Error {
  constructor() {
    super("No such object.");
    this.name = "ObjectNotFoundError";
  }
}

export interface ObjectStore {
  put(key: string, body: Readable | Uint8Array, mime: string): Promise<void>;
  /** The whole object. Throws ObjectNotFoundError if the key does not exist. */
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
  /** Signed links use this endpoint when set (the browser may reach the store at another address than the server). */
  S3_PUBLIC_ENDPOINT?: string | undefined;
};

const DELETE_BATCH = 1000;

export function createS3Store(env: S3Env): ObjectStore {
  const clientFor = (endpoint: string) =>
    new S3Client({
      endpoint,
      region: env.S3_REGION,
      forcePathStyle: true, // MinIO and R2 both accept path-style addressing
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    });
  const client = clientFor(env.S3_ENDPOINT);
  const signer = env.S3_PUBLIC_ENDPOINT ? clientFor(env.S3_PUBLIC_ENDPOINT) : client;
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
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key: key }));
        if (!out.Body) throw new ObjectNotFoundError();
        return await out.Body.transformToByteArray();
      } catch (error) {
        const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
        if (e.name === "NoSuchKey" || (e.$metadata?.httpStatusCode === 404 && e.name !== "NoSuchBucket"))
          throw new ObjectNotFoundError();
        throw error;
      }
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
      return getSignedUrl(signer, new GetObjectCommand({ Bucket, Key: key }), { expiresIn: seconds });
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
      if (!body) throw new ObjectNotFoundError();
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
