import test from "node:test";
import assert from "node:assert/strict";
import { execute, worker, select, reportFromLogs } from "./media-cleanup.mjs";
import targets from "../../apps/cms/src/media/cleanup-targets.json" with { type: "json" };

const env = {
  GITHUB_REF: "refs/heads/main",
  GITHUB_EVENT_NAME: "schedule",
  GITHUB_RUN_ID: "12",
  GITHUB_RUN_ATTEMPT: "1",
  TARGET: "staging",
  MODE: "dry-run",
  POLICY: "dry-run",
  FLY_API_TOKEN: "fixture",
  FLY_ORG: "example",
  MEDIA_CLEANUP_DATABASE: "payload",
  MEDIA_CLEANUP_DATABASE_HOST_SHA256: "1".repeat(64),
};
const cms = {
  id: "cms",
  region: "cdg",
  state: "suspended",
  image_ref: {
    registry: "registry.fly.io",
    repository: "fxmk-cms-staging",
    digest: "sha256:" + "1".repeat(64),
  },
  config: {
    env: targets.staging.env,
    metadata: { fly_process_group: "app" },
    services: [{}],
    guest: { cpus: 1 },
  },
};
test("main only, default off, policies cap manual and scheduled operations", () => {
  assert.deepEqual(select(env), []);
  for (const policy of ["dry-run", "retire", "delete", "both"]) {
    const options = { ...env, MEDIA_CLEANUP_STAGING: policy };
    assert.deepEqual(select(options), [
      {
        target: "staging",
        mode: policy === "dry-run" ? "dry-run" : "apply",
        policy,
      },
    ]);
    const manual = { ...options, GITHUB_EVENT_NAME: "workflow_dispatch" };
    assert.equal(select(manual)[0].mode, "dry-run");
    if (policy === "dry-run")
      assert.throws(() => select({ ...manual, MODE: "apply" }));
    else assert.equal(select({ ...manual, MODE: "apply" })[0].policy, policy);
  }
  for (const patch of [
    { TARGET: "preview" },
    { TARGET: "e2e" },
    {
      TARGET: "production",
      MEDIA_CLEANUP_PRODUCTION: "both",
      PRODUCTION_TIGRIS_READY: "true",
    },
    { MEDIA_CLEANUP_STAGING: "off" },
    { GITHUB_REF: "refs/heads/dev" },
  ])
    assert.throws(() =>
      select({
        ...env,
        GITHUB_EVENT_NAME: "workflow_dispatch",
        MEDIA_CLEANUP_STAGING: "dry-run",
        ...patch,
      }),
    );
});

test("reject wrong target, ambiguous deployments and stale writers", () => {
  assert.throws(() =>
    worker({ ...env, MEDIA_CLEANUP_DATABASE: "other" }, [cms]),
  );
  assert.throws(() => worker(env, []));
  for (const patch of [
    { region: "ams" },
    { state: "starting" },
    { image_ref: { ...cms.image_ref, repository: "other" } },
    { image_ref: { ...cms.image_ref, digest: "sha256:" + "2".repeat(64) } },
    { config: { ...cms.config, services: [] } },
  ])
    assert.throws(() => worker(env, [cms, { ...cms, ...patch }]));
  for (const key of Object.keys(targets.staging.env))
    assert.throws(() =>
      worker(env, [
        {
          ...cms,
          config: { ...cms.config, env: { ...cms.config.env, [key]: "wrong" } },
        },
      ]),
    );
});

const metrics = {
  stage: "complete",
  records: 2,
  objects: 10,
  referenced: 9,
  skipped: 0,
  retained: 0,
  wouldRetire: 1,
  wouldDelete: 0,
  retired: 0,
  deleted: 0,
  overLimit: 0,
  failed: 0,
};
test("only allowlisted stages and validated numeric counters reach summaries", () => {
  const response = (data) =>
    JSON.stringify(
      { message: "MEDIA_CLEANUP " + JSON.stringify(data) },
      null,
      2,
    );
  assert.deepEqual(
    reportFromLogs("{}\n" + response({ ...metrics, key: "private" })),
    metrics,
  );
  assert.throws(() => reportFromLogs(response({ ...metrics, failed: "0" })));
  assert.throws(() =>
    reportFromLogs(response({ ...metrics, stage: "private://example" })),
  );
  const retained = { ...metrics, stage: "claim-retained", failed: 1 };
  assert.deepEqual(reportFromLogs(response(retained)), retained);
  assert.throws(() =>
    reportFromLogs(response(metrics) + "\n" + response(metrics)),
  );
});

function fly({
  org = "example",
  exit = 0,
  signal = -1,
  neverReady = false,
  stuck = false,
  wrongImage = false,
  wrongCommand = false,
} = {}) {
  const machines = [cms];
  let started = false,
    reads = 0,
    attempts = 0;
  const api = async (path, method = "GET", body) => {
    const app = "fxmk-cms-staging";
    if (path === app) return { name: app, organization: { slug: org } };
    const base = app + "/machines";
    if (path === base && method === "GET") return machines;
    if (path === base && method === "POST") {
      assert.equal(body.skip_launch, true);
      assert.deepEqual(body.config.services, []);
      assert.equal(body.config.restart.policy, "no");
      assert.equal(
        body.config.image,
        "registry.fly.io/fxmk-cms-staging@" + cms.image_ref.digest,
      );
      assert.deepEqual(body.config.init.cmd, [
        "/app/apps/cms/node_modules/.bin/tsx",
        "/app/apps/cms/src/media/cleanup-cli.ts",
        "dry-run",
      ]);
      machines.push({
        ...structuredClone(body),
        id: "worker",
        state: "created",
        image_ref: wrongImage ? null : cms.image_ref,
      });
      if (wrongCommand) machines[1].config.init.cmd[2] = "apply";
      return machines[1];
    }
    if (path === base + "/worker") {
      if (++reads > 2 && !neverReady) machines[1].state = "stopped";
      if (started && ++attempts === 3) return { ...machines[1], events: [] };
      return machines[1];
    }
    if (path === base + "/worker/start") {
      assert.equal(machines[1].state, "stopped");
      if (++attempts === 1) throw Object.assign(new Error(), { status: 412 });
      started = true;
      Object.assign(machines[1], {
        state: "stopped",
        events: [
          {
            type: "exit",
            request: {
              exit_event: { exit_code: exit, signal, oom_killed: false },
            },
          },
        ],
      });
      return;
    }
    assert.equal(path, base + "/worker?force=true");
    assert.equal(method, "DELETE");
    if (!stuck) machines.pop();
  };
  return { api, machines, started: () => started };
}

test("launch isolated worker, require exit and verify scoped teardown even on failure", async () => {
  for (const options of [
    {},
    { org: "other" },
    { exit: 1 },
    { signal: 15 },
    { neverReady: true },
    { wrongImage: true },
    { wrongCommand: true },
    { stuck: true },
  ]) {
    const { api, machines, started } = fly(options);
    const run = execute(
      env,
      "run",
      {},
      api,
      async () => metrics,
      async () => {},
    );
    if (Object.keys(options).length) await assert.rejects(run);
    else await run;
    assert.equal(
      started(),
      !(
        options.org ||
        options.wrongImage ||
        options.wrongCommand ||
        options.neverReady
      ),
    );
    if (!options.stuck) assert.deepEqual(machines, [cms]);
  }
});

test("stale mutating retry cannot launch but still permits teardown", async () => {
  const retry = {
    ...env,
    GITHUB_RUN_ATTEMPT: "2",
    MODE: "apply",
    POLICY: "delete",
  };
  assert.throws(() => worker(retry, [cms]));
  assert.throws(() =>
    worker({ ...env, MEDIA_CLEANUP_DATABASE_HOST_SHA256: "" }, [cms]),
  );
  assert.equal(
    worker({ ...retry, MODE: "dry-run" }, [cms]).init.cmd.at(-1),
    "dry-run",
  );
  const { api, machines } = fly();
  const name = "media-cleanup-12-2";
  machines.push({
    name,
    id: "worker",
    config: { metadata: { cleanup_run: name }, services: [] },
  });
  await execute(retry, "destroy", {}, api);
  assert.deepEqual(machines, [cms]);
});

const preview = {
  ...env,
  TARGET: "preview",
  MEDIA_CLEANUP_DATABASE: targets.preview.database,
  MEDIA_CLEANUP_PREVIEW: "retire",
  MODE: "apply",
  POLICY: "retire",
};

test("preview selection and worker are capped at retirement", () => {
  assert.deepEqual(select(preview), [
    { target: "preview", mode: "apply", policy: "retire" },
  ]);
  for (const policy of ["delete", "both"]) {
    assert.throws(() => select({ ...preview, MEDIA_CLEANUP_PREVIEW: policy }));
    assert.throws(() => worker({ ...preview, POLICY: policy }, [cms]));
  }
  const config = worker(preview, [cms]);
  assert.equal(config.env.MEDIA_STORAGE_BUCKET, "fxmk-media-preview");
  assert.equal(config.env.MEDIA_CLEANUP_DATABASE, targets.preview.database);
  assert.deepEqual(config.services, []);
  assert.equal(
    config.image,
    "registry.fly.io/fxmk-cms-staging@" + cms.image_ref.digest,
  );
});

test("shared preview refuses incomplete discovery, incompatible suspended writers and occupied maintenance apps", async () => {
  const name = "fxmk-preview-cms-123abcd";
  const app = targets.preview.app;
  const writer = {
    ...cms,
    config: { ...cms.config, env: targets.preview.env },
  };
  const legacy = {
    ...cms,
    config: { ...cms.config, env: { MEDIA_S3_BUCKET: "fxmk-media-local" } },
  };
  const entries = [
    "DATABASE_URI",
    "MEDIA_STORAGE_ACCESS_KEY_ID",
    "MEDIA_STORAGE_SECRET_ACCESS_KEY",
  ].map((name) => ({ name, digest: name, status: "Deployed" }));
  const old = [{ ...entries[0], digest: "old" }];
  const apps = [name, app, targets.staging.app];
  const reader = {
    legacyDigest: "old",
    apps: () => apps,
    secrets: () => entries,
    machines: (a) => [a === name ? writer : cms],
  };
  async function check(overrides, existing = []) {
    let launched = false;
    const api = async (path, method = "GET", body) => {
      if (path === app)
        return { name: app, organization: { slug: env.FLY_ORG } };
      assert.equal(path, app + "/machines");
      if (method === "GET") return existing;
      assert.equal(method, "POST");
      assert.equal(body.config.env.MEDIA_CLEANUP_POLICY, "retire");
      launched = true;
      throw new Error("stop at launch");
    };
    await assert.rejects(
      execute(preview, "run", {}, api, undefined, undefined, {
        ...reader,
        ...overrides,
      }),
    );
    return launched;
  }
  assert(await check({}));
  assert(
    await check({
      machines: (a) => [a === name ? legacy : cms],
      secrets: (a) => (a === name ? old : entries),
    }),
  );
  assert(
    await check({
      secrets: (a) =>
        a === app ? entries.map((e) => ({ ...e, status: "Staged" })) : entries,
    }),
  );
  assert.equal(
    await check({
      legacyDigest: "wrong",
      machines: (a) => [a === name ? legacy : cms],
      secrets: (a) => (a === name ? old : entries),
    }),
    false,
  );
  assert.equal(await check({}, [writer]), false);
  for (const overrides of [
    ...[...Object.keys(targets.preview.env), "MEDIA_WRITES_PAUSED"].map(
      (key) => ({
        secrets: (a) =>
          a === name
            ? [...entries, { name: key, digest: "shadow", status: "Deployed" }]
            : entries,
      }),
    ),
    { apps: () => [app] },
    { apps: () => [...apps, name] },
    { apps: () => [...apps, "fxmk-preview-cms-unknown"] },
    { machines: () => [] },
    { machines: () => [cms] },
    { machines: (a) => [a === name ? legacy : cms] },
    {
      machines: (a) => [
        a === name
          ? {
              ...writer,
              config: {
                ...writer.config,
                env: {
                  ...targets.preview.env,
                  MEDIA_OBJECT_ACLS_ENABLED: "false",
                },
              },
            }
          : cms,
      ],
    },
    { secrets: (a) => (a === name ? old : entries) },
    { secrets: (a) => (a === name ? [...old, ...entries.slice(1)] : entries) },
    { secrets: (a) => (a === name ? entries.slice(0, 2) : entries) },
    { secrets: () => entries.map((e) => ({ ...e, status: "Staged" })) },
  ])
    assert.equal(await check(overrides), false);
});

test("production requires readiness, dedicated writers and retire-only apply", () => {
  const production = {
    ...env,
    TARGET: "production",
    MEDIA_CLEANUP_PRODUCTION: "retire",
    PRODUCTION_TIGRIS_READY: "true",
    MODE: "apply",
    POLICY: "retire",
  };
  const writer = {
    ...cms,
    config: { ...cms.config, env: targets.production.env },
  };
  assert.deepEqual(select(production), [
    { target: "production", mode: "apply", policy: "retire" },
  ]);
  const manual = { ...production, GITHUB_EVENT_NAME: "workflow_dispatch" };
  assert.equal(select({ ...manual, MODE: "dry-run" })[0].mode, "dry-run");
  assert.throws(() =>
    select({ ...manual, MEDIA_CLEANUP_PRODUCTION: "dry-run" }),
  );
  for (const policy of ["delete", "both"]) {
    for (const event of [manual, production])
      assert.throws(() =>
        select({ ...event, MEDIA_CLEANUP_PRODUCTION: policy }),
      );
    assert.throws(() => worker({ ...production, POLICY: policy }, [writer]));
  }
  const blocked = { ...production, PRODUCTION_TIGRIS_READY: "false" };
  assert.throws(() => select(blocked));
  assert.throws(() => worker(blocked, [writer]));
  assert.throws(() => worker(production, [cms]));
  assert.throws(() => worker(production, [writer, cms]));
  const config = worker(production, [writer]);
  assert.equal(config.env.MEDIA_STORAGE_BUCKET, "fxmk-media-production");
  assert.equal(config.env.MEDIA_CLEANUP_POLICY, "retire");
  assert.deepEqual(config.services, []);
});
