import assert from "node:assert/strict";
import test from "node:test";
import { cleanup, summary } from "./cleanup";
import { fixture, unused, clocks, keep, etag } from "./cleanup-fixture";
import { inventory, generatedHash } from "./cleanup-inventory";
import { type S3Client } from "@aws-sdk/client-s3";

const apply = { apply: true, policy: "both" } as const;
const now = Date.parse("2026-01-16T12:00:00Z");
const day = 86400000;
const stamp = (ago: number) => new Date(now - ago).toISOString();

test("dry run reads only, retirement verifies private ACL before tagging, delete waits full 14 days", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { db, store, state } = await fixture();
  const report = summary();
  await cleanup(db, store, { apply: false, policy: "both" }, report);
  assert.equal(report.wouldRetire, 1);
  assert.equal(state.claims, 0);
  assert.deepEqual(state.mutations, []);
  await cleanup(db, store, { apply: true, policy: "retire" }, summary());
  assert.equal(state.visible, false);
  assert.deepEqual(state.tags, clocks(stamp(0)));
  const operations = state.calls
    .filter((c) => c.input.Key === unused)
    .map((c) => c.constructor.name);
  const first = operations.indexOf("PutObjectAclCommand");
  assert.deepEqual(operations.slice(first), [
    "PutObjectAclCommand",
    "GetObjectAclCommand",
    "PutObjectTaggingCommand",
    "GetObjectTaggingCommand",
  ]);
  t.mock.timers.tick(14 * day - 1);
  await cleanup(db, store, apply, summary());
  assert.equal(state.claims, 1);
  t.mock.timers.tick(1);
  await cleanup(db, store, { apply: true, policy: "retire" }, summary());
  assert.ok(state.objects.has(unused));
  await cleanup(db, store, { apply: true, policy: "delete" }, summary());
  assert.equal(state.objects.has(unused), false);
  assert.equal(state.calls.at(-1)?.input.IfMatch, etag);
  assert.equal(state.held, false);
});

test("delete-only never accepts public, absent, malformed, future or mismatched retirement evidence", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  const old = clocks(stamp(30 * day));
  for (const tags of [
    old,
    [keep],
    [keep, old[1]],
    [keep, old[2]],
    [keep, old[1], clocks(stamp(29 * day))[2]],
    clocks(stamp(-1)),
    clocks("2025-01-01"),
    clocks("invalid"),
  ]) {
    const { db, store, state } = await fixture();
    state.visible = tags === old;
    state.tags = tags;
    await cleanup(db, store, { apply: true, policy: "delete" }, summary());
    assert.equal(state.claims, 0);
    assert.ok(state.objects.has(unused));
  }
});

test("protect originals, sizes and unrecognized files even inside optimized/", async () => {
  for (const original of [true, false]) {
    const { db, store, state, doc } = await fixture();
    if (original) doc.filename = unused;
    else doc.sizes.small.filename = unused;
    if (original) state.objects.set(unused, state.objects.get("file.png")!);
    await cleanup(db, store, apply, summary());
    assert.equal(state.claims, 0);
  }
  for (const key of [
    unused.replace("v1", "v2"),
    unused.replace("square", "icon"),
    unused.replace("36x36", "36x37"),
    unused.replace("webp", "jpg"),
    unused.replace("50-50", "101-0"),
    unused + ".bak",
  ])
    assert.equal(generatedHash(key), undefined);
});

test("incomplete or empty references, changed bytes and volume anomalies fail before writes", async () => {
  for (const scenario of [
    "empty",
    "malformed",
    "incomplete",
    "missing",
    "checksum",
    "volume",
  ]) {
    const { db, store, state, doc } = await fixture();
    const variants = doc.imageVariants.variants;
    if (scenario === "empty") state.docs = [];
    if (scenario === "malformed") variants[0].key = unused;
    if (scenario === "incomplete") variants.pop();
    if (scenario === "missing") state.objects.delete("small.png");
    if (scenario === "checksum")
      state.objects.set(unused, Buffer.from("changed"));
    if (scenario === "volume")
      for (let i = 1; i <= 5; i++)
        state.objects.set(
          unused.replace("50-50", i + "-50"),
          state.objects.get(unused)!,
        );
    const report = summary();
    await assert.rejects(cleanup(db, store, apply, report));
    assert.equal(state.claims, 0);
    if (scenario === "volume") assert.equal(report.overLimit, 1);
  }
});

test("bad pagination, repeated pages and duplicate entries cannot authorize changes", async () => {
  const page = {
    Contents: [{ Key: unused, ETag: etag }],
    KeyCount: 1,
    IsTruncated: true,
    NextContinuationToken: "a",
  };
  for (const change of [
    { KeyCount: 2 },
    { IsTruncated: false },
    { NextContinuationToken: undefined },
    {},
  ]) {
    const client = {
      send: async () => ({ ...page, ...change }),
    } as unknown as S3Client;
    await assert.rejects(inventory(client, "bucket"));
  }
});

test("reference, tag, identity or ACL drift under lock prevents a planned deletion", async () => {
  for (const scenario of [
    "references",
    "tags",
    "identity",
    "replacement",
    "acl",
    "precondition",
    "timeout",
  ]) {
    const { db, store, state, doc, send } = await fixture();
    state.tags = clocks("2000-01-01T00:00:00.000Z");
    state.visible = false;
    Object.assign(store.client, {
      send: async (c: Parameters<typeof send>[0]) => {
        if (!state.held) {
          const result = await send(c);
          if (scenario === "references" && c.input.Key === unused)
            doc.sizes.small.filename = unused;
          return result;
        }
        if (scenario === "replacement") state.modified = new Date();
        if (scenario === "tags") state.tags = [keep];
        if (scenario === "acl") state.visible = true;
        if (
          scenario === "identity" &&
          c.constructor.name === "GetObjectCommand"
        )
          return { ...(await send(c)), ETag: "changed" };
        if (c.constructor.name === "DeleteObjectCommand") {
          if (scenario === "timeout") throw new Error("timeout");
          if (scenario === "precondition")
            throw Object.assign(new Error(), {
              $metadata: { httpStatusCode: 412 },
            });
        }
        return send(c);
      },
    });
    await assert.rejects(cleanup(db, store, apply, summary()));
    assert.ok(state.objects.has(unused));
    assert.equal(state.held, scenario === "timeout");
  }
});

test("retirement checks tag capacity in dry run and apply before claiming", async () => {
  for (const count of [8, 9])
    for (const apply of [false, true]) {
      const { db, store, state } = await fixture();
      const tags = Array.from({ length: count }, (_, i) => ({
        Key: String(i),
        Value: "other",
      }));
      state.tags = tags;
      const report = summary();
      const run = cleanup(db, store, { apply, policy: "retire" }, report);
      if (count === 9) {
        await assert.rejects(run, /capacity/);
        assert.equal(state.claims, 0);
        assert.deepEqual(state.mutations, []);
      } else {
        await run;
        assert.equal(report.wouldRetire, 1);
        assert.equal(report.retired, Number(apply));
        assert.deepEqual(state.tags.slice(0, count), tags);
      }
      assert.equal(state.held, false);
    }
});

test("recheck capacity and distinguish failed reads from uncertain writes", async () => {
  for (const scenario of ["capacity", "read", "write"]) {
    const { db, store, state, send } = await fixture();
    Object.assign(store.client, {
      send: async (c: Parameters<typeof send>[0]) => {
        if (state.held && scenario === "capacity")
          state.tags = Array.from({ length: 9 }, (_, i) => ({
            Key: String(i),
            Value: "other",
          }));
        if (
          scenario === "read" &&
          !state.visible &&
          c.constructor.name === "GetObjectAclCommand"
        )
          throw new Error("timeout");
        if (
          scenario === "write" &&
          c.constructor.name === "PutObjectTaggingCommand"
        )
          throw new Error("timeout");
        return send(c);
      },
    });
    await assert.rejects(cleanup(db, store, apply, summary()));
    assert.equal(state.held, scenario === "write");
    assert.equal(state.mutations.length, scenario === "capacity" ? 0 : 1);
  }
});

test("reject impossible crops but include outputs limited by the original or preset", async () => {
  const key = (geometry: string) =>
    unused
      .replace("square-36x36", geometry)
      .replace(".webp", geometry.startsWith("column") ? ".webp" : ".jpg");
  for (const geometry of [
    "column-576x1",
    "opengraph-1200x1",
    "twitter-2400x1",
    "twitter-3x2",
  ])
    assert.equal(generatedHash(key(geometry)), undefined);
  for (const geometry of [
    "column-576x640",
    "column-17x18",
    "column-17x19",
    "opengraph-1200x630",
    "twitter-3x1",
    "twitter-2400x1200",
  ])
    assert.ok(generatedHash(key(geometry)), geometry);
});
