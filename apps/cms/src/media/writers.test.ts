import assert from "node:assert/strict";
import { test } from "node:test";
import type { Db } from "mongodb";
import type { PayloadRequest } from "payload";
import { coordination } from "./coordination";
import { registerWriter, finishStandalone, isMediaWrite } from "./writers";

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
