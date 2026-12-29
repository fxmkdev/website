import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { cleanPreview } from "./clean-preview.mjs";
import { shouldDeploy } from "./preview-deployment.mjs";

const env = {
  FLY_ORG: "example",
  FLY_PREVIEW_FRONTEND_APP_PREFIX: "preview-web",
  FLY_PREVIEW_CMS_APP_PREFIX: "preview-cms",
};
const now = Temporal.Instant.from("2026-12-29T12:00:00Z");
const released = (ID, CreatedAt) => ({
  ID,
  Status: "deployed",
  Deployed: true,
  CurrentRelease: { CreatedAt },
});
const pending = {
  ID: "preview-web-pending",
  Status: "pending",
  Deployed: false,
  CurrentRelease: null,
};
const old = released("preview-cms-old", "2026-12-25T11:59:59.999999999Z");

function fixture(apps, { list, failOn } = {}) {
  const attempts = [];
  function spawn(command, args) {
    assert.equal(command, "flyctl");
    if (args[1] === "list") {
      assert.deepEqual(args, ["apps", "list", "--json", "--org", "example"]);
      return { status: 0, stderr: "", stdout: JSON.stringify(apps), ...list };
    }
    const id = args.at(-1);
    attempts.push(id);
    assert.deepEqual(args, ["apps", "destroy", "--yes", id]);
    return { status: id === failOn ? 1 : 0 };
  }
  const log = { info() {}, error() {} };
  return { attempts, run: () => cleanPreview(env, spawn, now, log) };
}

test("only remove matching apps strictly older than four days or never deployed", () => {
  const { run, attempts } = fixture([
    old,
    old,
    released("preview-web-boundary", "2026-12-25T12:00:00Z"),
    released("preview-cms-recent", "2026-12-28T21:21:51.24Z"),
    released("preview-web-recent", "2026-12-29T11:54:19.064Z"),
    pending,
    { ID: "preview-cms" },
    { ID: "other-preview-web-old" },
    { ID: "preview-webhost-old" },
  ]);
  run();
  assert.deepEqual(attempts, [old.ID, pending.ID]);
});

test("pool six distinct released previews across prefixes, ordered to the nanosecond", () => {
  const six = Array.from({ length: 6 }, (_, i) =>
    released(
      `preview-${i % 2 ? "cms" : "web"}-${i}`,
      "2026-12-28T00:00:00.000000001Z",
    ),
  );
  const seventh = released("preview-cms-seventh", "2026-12-28T00:00:00Z");
  const { run, attempts } = fixture([seventh, pending, six[0], ...six]);
  run();
  assert.deepEqual(attempts, [pending.ID, seventh.ID]);
});

test("an empty inventory or no candidates succeeds without deletes", () => {
  for (const apps of [[], [released("preview-web-new", now.toString())]]) {
    const { run, attempts } = fixture(apps);
    run();
    assert.deepEqual(attempts, []);
  }
});

test("a late invalid record blocks every deletion", () => {
  for (const invalid of [
    released("preview-web-bad", "not a date"),
    released("preview-web-bad", "2026-02-31T00:00:00Z"),
    released("preview-web-bad", "2026-12-28T00:00:00.123"),
    released("preview-web-bad", null),
    released("preview-web-bad", undefined),
    { ...old, CurrentRelease: null },
    { ...pending, Status: "unknown" },
    { ...pending, Deployed: true },
    { ...old, ID: undefined },
    released(old.ID, now.toString()),
  ]) {
    const { run, attempts } = fixture([old, invalid]);
    assert.throws(run, /timestamp|app ID|Conflicting/);
    assert.deepEqual(attempts, []);
  }
});

test("report release lookup warnings on either stream before parsing JSON", () => {
  const warning = "Warning: Could not fetch latest deploy times: timeout\n";
  for (const list of [
    { stdout: warning + JSON.stringify([pending]), stderr: "" },
    { stderr: warning },
  ]) {
    const { run, attempts } = fixture([pending], { list });
    assert.throws(run, { message: "Fly release lookup failed" });
    assert.deepEqual(attempts, []);
  }
});

test("failed or incomplete listings never reach destroy", () => {
  for (const list of [
    { status: 1 },
    { status: null, signal: "SIGTERM" },
    { error: new Error("spawn failed") },
    { stdout: "[" },
    { stdout: "{}" },
  ]) {
    const { run, attempts } = fixture([pending], { list });
    assert.throws(run);
    assert.deepEqual(attempts, []);
  }
});

test("missing configuration fails before calling Fly", () => {
  for (const key of Object.keys(env)) {
    assert.throws(
      () => cleanPreview({ ...env, [key]: "" }, assert.fail, now),
      /required/,
    );
  }
});

test("stop at the first failed deletion and report progress", () => {
  const { run, attempts } = fixture(
    [old, pending, { ...old, ID: "preview-web-last" }],
    {
      failOn: pending.ID,
    },
  );
  assert.throws(run, /preview-web-pending\. Removed 1 of 3\. 1 not attempted/);
  assert.deepEqual(attempts, [old.ID, pending.ID]);
});

test("cleanup-only PRs skip deployment and its dependent cleanup", () => {
  const cleanup = [
    ".github/workflows/clean-preview.yml",
    ".github/scripts/clean-preview.mjs",
    ".github/scripts/preview-deployment.mjs",
    ".github/scripts/clean-preview.test.mjs",
  ];
  for (const file of cleanup) assert.equal(shouldDeploy([file]), false);
  assert.equal(
    shouldDeploy([
      ...cleanup,
      ".github/workflows/build.yml",
      "CONTRIBUTING.md",
    ]),
    false,
  );
  assert.equal(shouldDeploy([...cleanup, "apps/cms/app.ts"]), true);
  assert.equal(shouldDeploy(["apps/frontend/app.ts"]), true);
  assert.equal(shouldDeploy([]), false);
});

test("failed PR comparison cannot enable deployment", () => {
  const result = spawnSync(
    process.execPath,
    [".github/scripts/preview-deployment.mjs", "0".repeat(40)],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
});
