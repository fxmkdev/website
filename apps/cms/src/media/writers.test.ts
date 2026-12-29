import sharp from "sharp";
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixture, lifecycle, deferred } from "./writer-test-utils";
import { registerWriter, finishWriter, isMediaWrite } from "./writers";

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
  await finishWriter(req);
  await gate.pause("target");
  await assert.rejects(gate.claim("copy", "other"));
  const release = await gate.claim("copy", "target");
  await assert.rejects(gate.claim("backfill", "target"));
  await assert.rejects(gate.resume("target"));
  await release();
  await gate.resume("target");
  await registerWriter(req);
  await finishWriter(req);
});
test("nested writes keep one claim until the outer transaction commits or rolls back", async () => {
  const { request, writers } = fixture();
  const req = request("outer");
  const nested = request("outer");
  await Promise.all([registerWriter(req), registerWriter(nested)]);
  await finishWriter(nested);
  await finishWriter(req);
  assert.equal(writers.size, 1);
  await req.payload.db.commitTransaction("outer");
  assert.equal(writers.size, 0);
  const inner = request("inner");
  await registerWriter(inner);
  await finishWriter(inner);
  await req.payload.db.rollbackTransaction("inner");
  assert.equal(writers.size, 0);
});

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
      if (transaction) await finishWriter(req);
      const release = transaction
        ? req.payload.db.rollbackTransaction("outer")
        : finishWriter(req);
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
  await assert.rejects(finishWriter(req), /retained/);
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
    await finishWriter(req);
    await gate.pause("target");
  }
});

test("standalone duplicate and restore failures release create and restore claims", async () => {
  const { payload, db, gate, req, writers } = await lifecycle(async () => {});
  const options = { collection: "media" as const, id: "missing", req };
  Object.assign(db, {
    async findOne() {
      assert.equal(writers.size, 1);
      return null;
    },
    async findVersions() {
      assert.equal(writers.size, 1);
      return { docs: [] };
    },
  });
  await assert.rejects(payload.duplicate(options), { status: 404 });
  assert.equal(writers.size, 0);
  await assert.rejects(payload.restoreVersion(options), { status: 404 });
  await gate.pause("target");
});

test("overlapping Local API failures share one writer until both calls settle", async () => {
  const { payload, db, gate, req, writers } = await lifecycle(async () => {});
  let lookups = 0;
  const delayed = deferred();
  db.findOne = async () => {
    assert.equal(writers.size, 1);
    if (++lookups === 1) await delayed.promise;
    throw new Error("lookup failed");
  };
  const remove = () => payload.delete({ collection: "media", id: "one", req });
  const first = assert.rejects(remove(), /lookup failed/);
  await assert.rejects(remove(), /lookup failed/);
  assert.equal(lookups, 2);
  assert.equal(writers.size, 1);
  await assert.rejects(gate.pause("target"), /waiting/);
  delayed.resolve();
  await first;
  await gate.pause("target");
  assert.equal(writers.size, 0);
  await Promise.all([
    assert.rejects(remove(), /paused/),
    assert.rejects(remove(), /paused/),
  ]);
  assert.equal(lookups, 2);
  await gate.resume("target");
  await assert.rejects(remove(), /lookup failed/);
  assert.equal(writers.size, 0);
});

test("bulk file update retains its writer when a nested metadata save rolls back", async () => {
  const events: string[] = [];
  const { payload, db, gate, req, writers, doc } = await lifecycle(
    async (name) => {
      if (name === "new.png") events.push("put:" + writers.size);
    },
  );
  const second = { ...doc, id: "two" };
  let lookups = 0;
  Object.assign(db, {
    beginTransaction: async () => "bulk",
    rollbackTransaction: async () => {
      events.push("rollback:" + writers.size);
    },
    find: async () => ({ docs: [doc, second] }),
    findOne: async () => {
      if (++lookups === 1) throw new Error("metadata lookup failed");
      return second;
    },
    async updateOne({ id }: { id: string }) {
      events.push(id + ":" + writers.size);
      if (id === "two") {
        await assert.rejects(gate.pause("target"), /waiting/);
        await assert.rejects(gate.claim("copy", "target"), /drain/);
      }
      return { id, filename: "new.png", mimeType: "image/png" };
    },
  });
  const data = await sharp({
    create: { width: 4, height: 4, channels: 3, background: "white" },
  })
    .png()
    .toBuffer();
  const result = await payload.update({
    collection: "media",
    where: {},
    data: {},
    req,
    overrideAccess: false,
    overwriteExistingFiles: true,
    file: { data, name: "new.png", mimetype: "image/png", size: data.length },
  });
  assert.deepEqual(
    result.errors.map(({ message }) => message),
    ["metadata lookup failed"],
  );
  assert.deepEqual(events, [
    "one:1",
    "put:1",
    "rollback:1",
    "two:1",
    "put:1",
    "two:1",
  ]);
  assert.equal(result.docs.length, 1);
  await gate.pause("target");
});

test("Local deletion cannot drain while the cloud hook has an outstanding sibling", async () => {
  const delayed = deferred();
  const started = deferred();
  const { req, gate, payload, db, doc } = await lifecycle(async (name) => {
    if (name === "original.jpg") {
      started.resolve();
      await delayed.promise;
    } else {
      throw Object.assign(new Error("denied"), {
        $metadata: { httpStatusCode: 403 },
      });
    }
  });
  Object.assign(db, {
    deleteOne: async () => doc,
    deleteMany: async () => {},
  });
  const deletion = payload.delete({ collection: "media", id: doc.id, req });
  await started.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(gate.pause("target"), /waiting/);
  delayed.resolve();
  await deletion;
  await gate.pause("target");
});
test("cleanup rejects active and intervening writers, migration and overlapping cleanup", async () => {
  const { gate, request } = fixture();
  const baseline = await gate.revision();
  const req = request("outer");
  await registerWriter(req);
  await finishWriter(req);
  await assert.rejects(gate.revision());
  await assert.rejects(
    gate.cleanupBatch(baseline, ["a"], async () => assert.fail()),
  );
  await req.payload.db.commitTransaction("outer");
  await assert.rejects(
    gate.cleanupBatch(baseline, ["a"], async () => assert.fail()),
  );
  const current = await gate.revision();
  await gate.cleanupBatch(current, ["a"], async () => {
    await assert.rejects(registerWriter(request()));
    await assert.rejects(
      gate.cleanupBatch(current, ["a"], async () => assert.fail()),
    );
    await assert.rejects(gate.pause("bucket"));
    await assert.rejects(gate.claim("backfill", "bucket"));
  });
  await gate.pause("bucket");
  await assert.rejects(gate.revision());
  const release = await gate.claim("backfill", "bucket");
  await assert.rejects(
    gate.cleanupBatch(current, ["a"], async () => assert.fail()),
  );
  await release();
  await gate.resume("bucket");
  await gate.revision();
});
