import assert from "node:assert/strict";
import test from "node:test";
import type { S3Client, Tag } from "@aws-sdk/client-s3";
import { objectAccess } from "./access";
import { createStore } from "./storage";
import { admin, clocks, keep, owner, reader, unused } from "./cleanup-fixture";

const storage = {
  bucket: "test",
  publicBaseUrl: "https://example.org",
  config: {
    region: "auto",
    endpoint: "https://example.org",
    credentials: { accessKeyId: "test", secretAccessKey: "test" },
  },
};

test("require full owner control, allow Tigris admins, reject ambiguous ACLs", async () => {
  async function check(Grants: unknown[]) {
    const client = {
      send: async () => ({ Owner: { ID: "owner" }, Grants }),
    } as unknown as S3Client;
    return objectAccess(client, "test").isPublic("key");
  }
  assert.equal(await check([owner, admin]), false);
  assert.equal(await check([admin, owner, reader]), true);
  for (const grants of [
    [],
    [admin],
    [{ ...owner, Permission: "READ" }],
    [owner, { ...reader, Permission: "WRITE" }],
    [owner, { ...admin, Grantee: { Type: "Group", URI: "other" } }],
    [owner, reader, reader],
    [
      owner,
      { ...reader, Grantee: { ...reader.Grantee, Type: "CanonicalUser" } },
    ],
  ])
    await assert.rejects(check(grants));
});

type Request = {
  constructor: { name: string };
  input: { Tagging?: { TagSet: Tag[] } | string; ACL?: string };
};
test("reuse clears both clocks, preserves unrelated tags and verifies public delivery before returning", async (t) => {
  for (const scenario of [
    "ok",
    "missing",
    "unknown",
    "private",
    "stale",
    "denied",
    "off",
  ]) {
    const store = createStore(storage, scenario !== "off");
    t.after(() => store.client.destroy());
    const calls: string[] = [];
    let tags: Tag[] = clocks("2000-01-01T00:00:00.000Z");
    Object.assign(store.client, {
      send: async (c: Request) => {
        calls.push(c.constructor.name);
        switch (c.constructor.name) {
          case "GetObjectTaggingCommand":
            if (scenario === "missing" && calls.length === 1)
              throw Object.assign(new Error(), { name: "NoSuchKey" });
            if (scenario === "denied") throw new Error("denied");
            return { TagSet: tags };
          case "PutObjectTaggingCommand":
            assert.ok(typeof c.input.Tagging === "object");
            tags = c.input.Tagging.TagSet;
            assert.deepEqual(tags, [keep]);
            return {};
          case "PutObjectCommand":
            assert.equal(
              c.input.ACL,
              scenario === "off" ? undefined : "public-read",
            );
            if (scenario === "missing") tags = [];
            else if (scenario !== "off")
              assert.equal(c.input.Tagging, "other=a+b");
            if (scenario === "stale") tags = clocks("2000-01-01T00:00:00.000Z");
            return {};
          case "GetObjectAclCommand":
            return {
              Owner: { ID: "owner" },
              Grants:
                scenario === "unknown"
                  ? [admin]
                  : scenario === "private"
                    ? [owner]
                    : [owner, admin, reader],
            };
          default:
            assert.fail("unexpected request");
        }
      },
    });
    const write = store.write(
      unused,
      Buffer.from("unused"),
      "image/webp",
      "hash",
    );
    if (["private", "denied", "stale", "unknown"].includes(scenario))
      await assert.rejects(write);
    else await write;
    if (scenario === "off") assert.deepEqual(calls, ["PutObjectCommand"]);
    if (scenario === "unknown")
      assert.deepEqual(calls, [
        "GetObjectTaggingCommand",
        "GetObjectAclCommand",
      ]);
    if (scenario === "denied") assert.equal(calls.length, 1);
    if (scenario === "ok")
      assert.deepEqual(calls, [
        "GetObjectTaggingCommand",
        "GetObjectAclCommand",
        "PutObjectTaggingCommand",
        "GetObjectTaggingCommand",
        "PutObjectCommand",
        "GetObjectTaggingCommand",
        "GetObjectAclCommand",
      ]);
  }
});
