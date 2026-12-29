import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { resolve } from "node:path";
import targets from "./cleanup-targets.json";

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
        DATABASE_URI: "mongodb://localhost/payload",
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
  assert.equal(report.retired + report.deleted + report.failed, 0);
  assert.doesNotMatch(result.stdout, /optimized|fixture|mongodb/);
});
test("worker refuses target mismatch and unauthorized apply", () => {
  for (const patch of [
    { FLY_APP_NAME: "other" },
    { MEDIA_CLEANUP_DATABASE: "other" },
    { DATABASE_URI: "mongodb://localhost/other" },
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
