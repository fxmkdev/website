import assert from "node:assert/strict";
import type { Db } from "mongodb";
import { BasePayload, type PayloadRequest, type Config } from "payload";
import { s3Storage } from "@payloadcms/storage-s3";
import { mediaCollection } from "../collections/Media";
import { coordination } from "./coordination";
import { guardLocalWrites, guardStorage } from "./writers";

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export function fixture() {
  const writers = new Set<string>();
  let paused: string | undefined, job: string | undefined;
  let revision: string | undefined;
  const collection = {
    async findOne() {
      return paused || job || writers.size ? null : { revision };
    },
    async updateOne(
      query: Record<string, unknown>,
      change: Record<string, Record<string, string>>,
    ) {
      const unavailable = { matchedCount: 0 };
      if (change.$push) {
        assert.deepEqual(query.paused, { $exists: false });
        assert.deepEqual(query.job, { $exists: false });
        if (paused || job) return unavailable;
        writers.add(change.$push.writers);
        revision = change.$set.revision;
      }
      if (change.$pull) assert.ok(writers.delete(change.$pull.writers));
      if (change.$set?.job || change.$unset?.paused === "") {
        assert.deepEqual(query.writers, { $size: 0 });
        assert.deepEqual(query.job, { $exists: false });
        if (writers.size || job) return unavailable;
        if (change.$set?.cleanupKeys) {
          assert.deepEqual(query.paused, { $exists: false });
          if (
            paused ||
            (revision ?? false) !==
              (typeof query.revision === "string" ? query.revision : false)
          )
            return unavailable;
        } else if (query.paused !== paused) return unavailable;
        if (change.$set) revision = change.$set.revision;
        if (change.$set) job = change.$set.job;
        else paused = undefined;
      }
      if (change.$unset?.job === "") {
        assert.equal(job, query.job);
        job = undefined;
      }
      return { matchedCount: 1 };
    },
    async findOneAndUpdate(
      _query: object,
      update: { $set: { paused: string } },
    ) {
      paused = update.$set.paused;
      return { writers: [...writers], job };
    },
  };
  const db = { collection: () => collection } as unknown as Db;
  const adapter = {
    connection: { db },
    commitTransaction: async () => {
      assert.ok(writers.size);
    },
    rollbackTransaction: async () => {
      assert.ok(writers.size);
    },
  };
  const request = (transactionID?: string) =>
    ({ payload: { db: adapter }, transactionID }) as unknown as PayloadRequest;
  return { gate: coordination(db), writers, request };
}
// Exercise the installed cloud hooks and Payload Local API with only storage
// and database IO substituted. No REST routeError handler participates.
export async function lifecycle(mutate: (filename: string) => Promise<void>) {
  const { gate, request, writers } = fixture();
  const plugin = s3Storage({
    bucket: "fixture",
    config: { region: "auto" },
    collections: { media: true },
    wrapAdapter: (adapter) =>
      guardStorage({
        ...adapter,
        async handleUpload({ file, data }) {
          await mutate(file.filename);
          return data;
        },
        async handleDelete({ filename }) {
          await mutate(filename);
        },
      }),
  });
  const media = mediaCollection({
    read: async () => assert.fail("unexpected original read"),
    write: async (key) => mutate(key),
  });
  const config = await plugin({ collections: [media] } as Config);
  const collection = {
    ...config.collections![0],
    upload: {
      ...(config.collections![0].upload as object),
      staticDir: "media",
      imageSizes: undefined,
      focalPoint: false,
    },
    auth: false,
    access: { update: () => true, read: () => true },
    fields: [],
    flattenedFields: [],
    lockDocuments: false,
  };
  const payload = new BasePayload();
  const doc = {
    id: "one",
    filename: "original.jpg",
    mimeType: "image/jpeg",
    sizes: { thumbnail: { filename: "small.jpg", mimeType: "image/jpeg" } },
  };
  const req = {
    ...request(),
    context: {},
    query: {},
    i18n: { t: () => "" },
    payload,
    file: { data: Buffer.from("image") },
    payloadUploadSizes: { thumbnail: Buffer.from("small") },
  } as unknown as PayloadRequest;
  const db = {
    ...request().payload.db,
    beginTransaction: async () => null,
    findOne: async () => doc,
    updateOne: async () => doc,
  };
  Object.assign(payload, {
    db,
    config: { ...config, upload: {} },
    collections: { media: { config: collection } },
    logger: { error: () => {} },
  });
  guardLocalWrites(payload);
  const change = collection.hooks!.afterChange!.at(-1)!;
  const remove = collection.hooks!.afterDelete!.at(-1)!;
  return {
    gate,
    writers,
    req,
    doc,
    payload,
    db,
    upload: async () =>
      change({ req, doc, operation: "create" } as Parameters<typeof change>[0]),
    remove: async () => remove({ req, doc } as Parameters<typeof remove>[0]),
  };
}
