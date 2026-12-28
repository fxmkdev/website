import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "mongodb";
import { BasePayload, type PayloadRequest, type Config } from "payload";
import { s3Storage } from "@payloadcms/storage-s3";
import { Media } from "../collections/Media";
import { coordination } from "./coordination";
import {
  guardLocalWrites,
  guardStorage,
  registerWriter,
  finishStandalone,
  isMediaWrite,
} from "./writers";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const writers = new Set<string>();
  let paused: string | undefined, job: string | undefined;
  const collection = {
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
      }
      if (change.$pull) assert.ok(writers.delete(change.$pull.writers));
      if (change.$set || change.$unset?.paused === "") {
        assert.deepEqual(query.writers, { $size: 0 });
        assert.deepEqual(query.job, { $exists: false });
        if (writers.size || query.paused !== paused || job) return unavailable;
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
test("pause drains standalone writers across storage changes and excludes concurrent jobs", async () => {
  const { gate, request } = fixture();
  for (const op of [
    "create",
    "update",
    "delete",
    "updateByID",
    "deleteByID",
    "restoreVersion",
  ])
    assert.ok(isMediaWrite(op));
  assert.ok(!isMediaWrite("read"));
  const req = request();
  await assert.rejects(gate.claim("copy", "target"));
  await registerWriter(req);
  await assert.rejects(gate.pause("target"), /waiting/);
  await assert.rejects(registerWriter(request()), /paused/);
  await finishStandalone(req);
  await gate.pause("target");
  await assert.rejects(gate.claim("copy", "other"));
  const release = await gate.claim("copy", "target");
  await assert.rejects(gate.claim("backfill", "target"));
  await assert.rejects(gate.resume("target"));
  await release();
  await gate.resume("target");
  await registerWriter(req);
  await finishStandalone(req);
});
test("nested writes keep one claim until the outer transaction commits or rolls back", async () => {
  const { request, writers } = fixture();
  const req = request("outer");
  await Promise.all([registerWriter(req), registerWriter(req)]);
  await finishStandalone(req);
  assert.equal(writers.size, 1);
  await req.payload.db.commitTransaction("outer");
  assert.equal(writers.size, 0);
  await registerWriter(request("inner"));
  await req.payload.db.rollbackTransaction("inner");
  assert.equal(writers.size, 0);
});

// Exercise the installed cloud hooks and Payload Local API with only storage
// and database IO substituted. No REST routeError handler participates.
async function lifecycle(mutate: (filename: string) => Promise<void>) {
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
  const config = await plugin({ collections: [Media] } as Config);
  const collection = {
    ...config.collections![0],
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
    payload,
    db,
    upload: async () =>
      change({ req, doc, operation: "create" } as Parameters<typeof change>[0]),
    remove: async () => remove({ req, doc } as Parameters<typeof remove>[0]),
  };
}

test("standalone Local API lookup failure releases without routeError", async () => {
  const { gate, payload, req, db, writers } = await lifecycle(async () => {});
  db.findOne = async () => {
    assert.equal(writers.size, 1);
    throw new Error("lookup failed");
  };
  await assert.rejects(
    payload.delete({
      collection: "media",
      id: "one",
      req,
      disableTransaction: true,
    }),
    /lookup failed/,
  );
  assert.equal(writers.size, 0);
  await gate.pause("target");
});

test("cloud upload and delete failures wait for sibling requests before releasing", async () => {
  for (const transaction of [false, true])
    for (const op of ["upload", "remove"] as const) {
      const delayed = deferred();
      const { req, gate, writers, upload, remove } = await lifecycle(
        async (filename) => {
          if (filename === "original.jpg") return delayed.promise;
          throw Object.assign(new Error("denied"), {
            $metadata: { httpStatusCode: 403 },
          });
        },
      );
      if (transaction) req.transactionID = "outer";
      await registerWriter(req);
      if (op === "upload") await assert.rejects(upload(), /denied/);
      else await remove(); // Payload logs and swallows delete failures.
      const release = transaction
        ? req.payload.db.rollbackTransaction("outer")
        : finishStandalone(req);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(writers.size, 1);
      await assert.rejects(gate.pause("target"), /waiting/);
      delayed.resolve();
      await release;
      await gate.pause("target");
    }
});

test("unknown storage outcome blocks a subsequent pause for reconciliation", async () => {
  const { req, gate, remove } = await lifecycle(async () => {
    throw new Error("connection lost");
  });
  await registerWriter(req);
  await remove();
  await assert.rejects(finishStandalone(req), /retained/);
  await assert.rejects(gate.pause("target"), /waiting/);
});

test("standalone metadata save reuses its outer writer during pause, even on failure", async () => {
  for (const fail of [false, true]) {
    const started = deferred();
    const delayed = deferred();
    const { req, gate, upload, db, writers } = await lifecycle(async () => {
      started.resolve();
      await delayed.promise;
    });
    let updated = false;
    db.updateOne = async () => {
      assert.equal(writers.size, 1);
      updated = true;
      if (fail) throw new Error("metadata failed");
      return db.findOne();
    };
    await registerWriter(req);
    const operation = upload();
    await started.promise;
    await assert.rejects(gate.pause("target"), /waiting/);
    delayed.resolve();
    if (fail) await assert.rejects(operation, /metadata failed/);
    else await operation;
    assert.ok(updated);
    assert.equal(writers.size, 1);
    await finishStandalone(req);
    await gate.pause("target");
  }
});
