import assert from "node:assert/strict";
import { test } from "node:test";
import { failureReason } from "./errors";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { copySource, runtimeStorage, targetStorage } from "./storage";
import { spawnSync } from "node:child_process";
import { ObjectId } from "mongodb";
import { referencedKeys } from "./maintenance";
import { copyObject } from "./copy";

const target = {
  MEDIA_STORAGE_ENDPOINT: "https://fly.storage.tigris.dev",
  MEDIA_STORAGE_BUCKET: "fxmk-media-staging",
  MEDIA_STORAGE_ACCESS_KEY_ID: "target",
  MEDIA_STORAGE_SECRET_ACCESS_KEY: "secret",
  MEDIA_PUBLIC_BASE_URL: "https://example.com",
};
const legacy = {
  MEDIA_S3_REGION: "eu-west-3",
  MEDIA_S3_BUCKET: "fxmk-media-staging",
  MEDIA_S3_ACCESS_KEY_ID: "source",
  MEDIA_S3_SECRET_ACCESS_KEY: "secret",
};
test("runtime requires Tigris even if AWS migration settings are present", () => {
  assert.throws(() => runtimeStorage({}), /Missing/);
  assert.throws(() => runtimeStorage(legacy), /Missing/);
  assert.throws(
    () =>
      runtimeStorage({ ...legacy, ...target, MEDIA_STORAGE_PROVIDER: "aws" }),
    /Invalid/,
  );
  assert.throws(
    () =>
      runtimeStorage({
        ...target,
        MEDIA_STORAGE_ENDPOINT: "https://s3.eu-west-3.amazonaws.com",
      }),
    /Tigris/,
  );
  assert.deepEqual(
    runtimeStorage({ ...target, ...legacy }),
    targetStorage(target),
  );
  assert.equal(runtimeStorage(target).config.region, "auto");
  assert.throws(
    () => runtimeStorage({ ...legacy, MEDIA_STORAGE_BUCKET: "incomplete" }),
    /Missing/,
  );
  assert.throws(() =>
    runtimeStorage({
      ...target,
      MEDIA_STORAGE_ENDPOINT: "https://user:password@example.com",
    }),
  );
});

test("same name migration requires regional AWS to a known Tigris endpoint", async (t) => {
  const dest = targetStorage(target);
  const src = copySource(dest, legacy);
  assert.equal(src.bucket, dest.bucket);
  assert.equal(src.config.endpoint, "https://s3.eu-west-3.amazonaws.com");
  const dir = await mkdtemp(join(tmpdir(), "website-profile-"));
  t.after(() => rm(dir, { recursive: true }));
  await writeFile(
    join(dir, "credentials"),
    "[website]\naws_access_key_id=fixture\naws_secret_access_key=test\n",
  );
  await writeFile(join(dir, "config"), "");
  const env = {
    SOURCE_STORAGE_BUCKET: src.bucket,
    SOURCE_STORAGE_REGION: "eu-west-3",
    SOURCE_STORAGE_ENDPOINT: src.config.endpoint,
    AWS_PROFILE: "website",
    AWS_SHARED_CREDENTIALS_FILE: join(dir, "credentials"),
    AWS_CONFIG_FILE: join(dir, "config"),
  };
  const client = new S3Client(copySource(dest, env).config);
  t.after(() => client.destroy());
  assert.equal((await client.config.credentials()).accessKeyId, "fixture");
  for (const endpoint of [
    target.MEDIA_STORAGE_ENDPOINT,
    "https://t3.storage.dev",
    "https://s3.eu-west-3.amazonaws.com.example.org",
    "https://s3.eu-west-2.amazonaws.com",
    "https://s3.amazonaws.com",
    "https://alias.example.org",
  ]) {
    assert.throws(() =>
      copySource(dest, { ...env, SOURCE_STORAGE_ENDPOINT: endpoint }),
    );
  }
  for (const endpoint of [
    src.config.endpoint,
    "https://alias.example.org",
    "https://fly.storage.tigris.dev.example.org",
  ]) {
    assert.throws(() =>
      copySource({ ...dest, config: { ...dest.config, endpoint } }, env),
    );
  }
  assert.throws(() =>
    copySource(dest, { ...env, SOURCE_STORAGE_ACCESS_KEY_ID: "incomplete" }),
  );
});

function fake(
  send: (command: {
    input: { Key: string; IfNoneMatch?: string; Body?: Buffer };
  }) => Promise<unknown>,
) {
  return { send } as unknown as S3Client;
}
const object = (value: string) => ({
  Body: { transformToByteArray: async () => Buffer.from(value) },
  ETag: "multipart-3",
});
test("dry runs, interrupted writes, retries and verification compare actual bytes", async () => {
  const source = fake(async () => object("photo"));
  let bytes: string | undefined;
  let writes = 0;
  const target = fake(async ({ input }) => {
    if (input.Body) {
      writes++;
      assert.equal(input.IfNoneMatch, "*");
      assert.equal(input.Key, "folder/image.jpg");
      bytes = input.Body.toString();
      throw new Error("interrupted");
    }
    if (!bytes) throw Object.assign(new Error(), { name: "NoSuchKey" });
    return object(bytes);
  });
  const opts = {
    source,
    target,
    key: "folder/image.jpg",
    sourceBucket: legacy.MEDIA_S3_BUCKET,
    targetBucket: legacy.MEDIA_S3_BUCKET,
    apply: false,
  };
  assert.equal((await copyObject(opts)).status, "would-copy");
  await assert.rejects(
    copyObject({ ...opts, verifyOnly: true }),
    /Missing target/,
  );
  assert.equal(writes, 0);
  await assert.rejects(copyObject({ ...opts, apply: true }), /interrupted/);
  assert.equal((await copyObject({ ...opts, apply: true })).status, "verified");
  bytes = "corrupt";
  await assert.rejects(
    copyObject({ ...opts, apply: true }),
    /Checksum mismatch/,
  );
  await assert.rejects(
    copyObject({ ...opts, verifyOnly: true }),
    /Checksum mismatch/,
  );
  assert.equal(writes, 1);
});

test("copy checks bytes after PUT", async () => {
  const source = fake(async () => object("photo"));
  let stored = false;
  const target = fake(async ({ input }) => {
    if (input.Body) {
      stored = true;
      return {};
    }
    if (!stored) throw Object.assign(new Error(), { name: "NoSuchKey" });
    return object("wrong");
  });
  await assert.rejects(
    copyObject({
      source,
      target,
      key: "x",
      sourceBucket: "old",
      targetBucket: "new",
      apply: true,
    }),
    /Copied object checksum mismatch/,
  );
});

test("reports exclude driver details and missing sources never trigger a target request", async () => {
  assert.ok(
    !failureReason(new Error("Missing target credentials: secret")).includes(
      "secret",
    ),
  );
  const source = fake(async () => {
    throw Object.assign(new Error("secret"), { name: "NoSuchKey" });
  });
  const destination = fake(async () => assert.fail("target accessed"));
  await assert.rejects(
    copyObject({
      source,
      target: destination,
      sourceBucket: "old",
      targetBucket: "new",
      apply: true,
      key: "file.jpg",
    }),
    (error) => failureReason(error) === "NoSuchKey",
  );
  assert.throws(() =>
    copySource(targetStorage(target), {
      ...legacy,
      MEDIA_S3_BUCKET: "arn:invalid",
    }),
  );
});

test("bucket listing cannot replace the database inventory for copy or verification", () => {
  for (const command of ["copy", "verify-copy"]) {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/media/cli.ts", command, "dry-run"],
      {
        env: { ...process.env, DATABASE_URI: "", MEDIA_COPY_SCOPE: "bucket" },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Only MEDIA_COPY_SCOPE=referenced/);
  }
});

test("stale target bytes cannot hide a missing AWS original or saved size", async () => {
  const keys = await referencedKeys([
    {
      _id: new ObjectId(),
      updatedAt: new Date(),
      filename: "photo.png",
      sizes: { mini: { filename: "mini.png" } },
    },
  ]);
  for (const missing of ["photo.png", "mini.png"]) {
    const source = fake(async ({ input }) => {
      if (input.Key === missing)
        throw Object.assign(new Error("missing AWS object"), {
          name: "NoSuchKey",
        });
      return object("original");
    });
    const destination = fake(async ({ input }) =>
      object(input.Key === missing ? "stale" : "original"),
    );
    for (const verifyOnly of [false, true])
      await assert.rejects(async () => {
        for (const key of keys)
          await copyObject({
            source,
            target: destination,
            sourceBucket: "old",
            targetBucket: "new",
            key,
            apply: false,
            verifyOnly,
          });
      }, /missing AWS object/);
  }
});
