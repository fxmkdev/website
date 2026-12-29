import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import targets from "./cleanup-targets.json";

const pin = createHash("sha256")
  .update("cluster.example.net:27017")
  .digest("hex");

function run(
  overrides: Record<string, string | undefined> = {},
  mode = "dry-run",
) {
  return spawnSync(
    resolve("node_modules/.bin/tsx"),
    [
      "--import",
      resolve("src/media/cleanup-preload.ts"),
      resolve("src/media/cleanup-cli.ts"),
      mode,
    ],
    {
      encoding: "utf8",
      cwd: resolve("../.."),
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH,
        ...targets.staging.env,
        FLY_APP_NAME: "fxmk-cms-staging",
        FLY_REGION: "cdg",
        FLY_MACHINE_ID: "fixture",
        DATABASE_URI: "mongodb+srv://Cluster.example.net./payload",
        MEDIA_CLEANUP_DATABASE_HOST_SHA256: pin,
        MEDIA_CLEANUP_DATABASE: "payload",
        MEDIA_CLEANUP_POLICY: "dry-run",
        MEDIA_STORAGE_ACCESS_KEY_ID: "fixture",
        MEDIA_STORAGE_SECRET_ACCESS_KEY: "fixture",
        ...overrides,
      },
    },
  );
}
test("image entry point performs an isolated dry run with aggregate output", () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /^MEDIA_CLEANUP /);
  const report = JSON.parse(result.stdout.slice("MEDIA_CLEANUP ".length));
  assert.equal(report.wouldRetire, 1);
  assert.equal(report.stage, "complete");
  assert.equal(report.retired + report.deleted + report.failed, 0);
  assert.doesNotMatch(result.stdout, /optimized|fixture|mongodb/);
});
test("worker refuses target mismatch and unauthorized apply", () => {
  for (const patch of [
    { FLY_APP_NAME: "other" },
    { MEDIA_CLEANUP_DATABASE: "other" },
    { MEDIA_STORAGE_BUCKET: "other" },
    { MEDIA_PUBLIC_BASE_URL: "https://wrong.example" },
    {},
  ]) {
    const result = run(patch, Object.keys(patch).length ? "dry-run" : "apply");
    assert.equal(result.status, 1);
    assert.match(result.stdout, /"failed":1/);
    assert.doesNotMatch(result.stdout, /optimized|fixture|mongodb/);
  }
});

test("independent SRV deployment pin rejects a copy with the same DB name before access", () => {
  for (const patch of [
    { DATABASE_URI: "mongodb+srv://cluster.example.net/other" },
    { DATABASE_URI: "mongodb+srv://copy.example.net/payload" },
    { DATABASE_URI: "mongodb://cluster.example.net/payload" },
    { MEDIA_CLEANUP_DATABASE_HOST_SHA256: "" },
  ]) {
    const result = run(patch);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /"stage":"database"/);
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /example|mongodb|payload/,
    );
    assert.ok(!(result.stdout + result.stderr).includes(pin));
  }
});
test("report distinguishes busy gate, incomplete manifest and retained claim without private details", () => {
  for (const stage of ["gate", "references", "claim-retained"]) {
    const result = run(
      { FIXTURE_FAILURE: stage, MEDIA_CLEANUP_POLICY: "retire" },
      "apply",
    );
    assert.equal(result.status, 1);
    assert.equal(
      JSON.parse(result.stdout.slice("MEDIA_CLEANUP ".length)).stage,
      stage,
    );
    assert.doesNotMatch(
      result.stdout + result.stderr,
      /example|fixture|optimized|mongodb/,
    );
  }
});

test("shared preview accepts only the isolated app and refuses deletion policies", () => {
  const target = targets.preview;
  const preview = {
    ...target.env,
    FLY_APP_NAME: target.app,
    MEDIA_CLEANUP_DATABASE: target.database,
    DATABASE_URI: "mongodb+srv://cluster.example.net/" + target.database,
    MEDIA_CLEANUP_POLICY: "retire",
  };
  const result = run(preview, "apply");
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /"retired":1/);
  assert.match(result.stdout, /"deleted":0/);
  for (const patch of [
    { FLY_APP_NAME: "fxmk-preview-cms-abcdef0" },
    { MEDIA_CLEANUP_POLICY: "both" },
    { MEDIA_CLEANUP_POLICY: "delete" },
    { DATABASE_URI: "mongodb+srv://cluster.example.net/payload" },
  ]) {
    assert.equal(run({ ...preview, ...patch }, "apply").status, 1);
  }
});

test("production permits dry runs and retirement but never deletion", () => {
  const target = targets.production;
  const production = {
    ...target.env,
    FLY_APP_NAME: target.app,
    MEDIA_CLEANUP_DATABASE: target.database,
  };
  assert.equal(run(production).status, 0);
  const retire = { ...production, MEDIA_CLEANUP_POLICY: "retire" };
  const result = run(retire, "apply");
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /"retired":1/);
  assert.match(result.stdout, /"deleted":0/);
  for (const patch of [
    { MEDIA_CLEANUP_POLICY: "delete" },
    { MEDIA_CLEANUP_POLICY: "both" },
    { MEDIA_OBJECT_ACLS_ENABLED: "false" },
    { FLY_APP_NAME: targets.staging.app },
    { MEDIA_STORAGE_BUCKET: targets.staging.env.MEDIA_STORAGE_BUCKET },
  ]) {
    const rejected = run({ ...retire, ...patch }, "apply");
    assert.equal(rejected.status, 1);
    assert.match(rejected.stdout, /"stage":"target"/);
  }
});
