import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { setTimeout as wait } from "node:timers/promises";
import targets from "../../apps/cms/src/media/cleanup-targets.json" with { type: "json" };

import { discovery, verifyPreview } from "./preview-writers.mjs";

const environments = ["staging", "preview", "production"];
function validate(env, target, mode, policy) {
  assert(env.GITHUB_REF === "refs/heads/main");
  assert(["schedule", "workflow_dispatch"].includes(env.GITHUB_EVENT_NAME));
  assert(environments.includes(target) && Object.hasOwn(targets, target));
  assert(target !== "production" || env.PRODUCTION_TIGRIS_READY === "true");
  assert(["dry-run", "retire", "delete", "both"].includes(policy));
  if (target === "preview" || target === "production")
    assert(["dry-run", "retire"].includes(policy));
  assert(mode === "dry-run" || (mode === "apply" && policy !== "dry-run"));
}

export function select(env) {
  const include = [];
  const manual = env.GITHUB_EVENT_NAME === "workflow_dispatch";
  if (manual) assert(environments.includes(env.TARGET));
  for (const target of environments) {
    if (manual && env.TARGET !== target) continue;
    const policy = env["MEDIA_CLEANUP_" + target.toUpperCase()] || "off";
    if (!manual && policy === "off") continue;
    const mode = manual ? env.MODE : policy === "dry-run" ? "dry-run" : "apply";
    validate(env, target, mode, policy);
    include.push({ target, mode, policy });
  }
  return include;
}

function image(machine) {
  const ref = machine.image_ref;
  assert(
    ref?.registry === "registry.fly.io" &&
      ref.repository === targets.staging.app &&
      /^sha256:[0-9a-f]{64}$/.test(ref.digest),
  );
  return "registry.fly.io/" + ref.repository + "@" + ref.digest;
}

function validateWriters(target, machines) {
  const deployed = machines.filter(
    (m) =>
      !(
        m.state === "stopped" &&
        m.config.metadata?.fly_process_group === "fly_app_release_command"
      ),
  );
  assert(deployed.length);
  const first = deployed[0];
  const digest = image(first);
  for (const m of deployed) {
    assert(["started", "stopped", "suspended"].includes(m.state));
    assert(
      m.config.metadata?.fly_process_group === "app" &&
        m.config.services?.length,
    );
    assert(m.region === target.region && image(m) === digest);
    for (const [key, value] of Object.entries(target.env))
      assert(m.config.env[key] === value);
    assert(m.config.env.MEDIA_WRITES_PAUSED !== "true");
  }
  return first;
}

export function worker(env, machines) {
  const { TARGET, MODE, POLICY } = env;
  validate(env, TARGET, MODE, POLICY);
  const target = targets[TARGET];
  // Failed-job reruns can reuse the previous select job's policy.
  assert(MODE !== "apply" || env.GITHUB_RUN_ATTEMPT === "1");
  assert(env.MEDIA_CLEANUP_DATABASE === target.database);
  assert(/^[0-9a-f]{64}$/.test(env.MEDIA_CLEANUP_DATABASE_HOST_SHA256));
  const first = validateWriters(
    TARGET === "preview" ? targets.staging : target,
    machines,
  );
  const digest = image(first);
  return {
    image: digest,
    guest: first.config.guest,
    env: {
      ...target.env,
      MEDIA_CLEANUP_DATABASE: target.database,
      MEDIA_CLEANUP_DATABASE_HOST_SHA256:
        env.MEDIA_CLEANUP_DATABASE_HOST_SHA256,
      MEDIA_CLEANUP_POLICY: POLICY,
    },
    init: {
      cmd: [
        "/app/apps/cms/node_modules/.bin/tsx",
        "/app/apps/cms/src/media/cleanup-cli.ts",
        MODE,
      ],
    },
    services: [],
    restart: { policy: "no" },
  };
}

const metrics = [
  "records",
  "objects",
  "referenced",
  "skipped",
  "retained",
  "wouldRetire",
  "wouldDelete",
  "retired",
  "deleted",
  "overLimit",
  "failed",
];
export function reportFromLogs(text) {
  const logs = JSON.parse("[" + text.trim().replace(/}\s*\n{/g, "},{") + "]");
  const prefix = "MEDIA_CLEANUP ";
  const matches = logs.filter((log) => log.message?.startsWith(prefix));
  if (!matches.length) return;
  assert(matches.length === 1);
  const result = JSON.parse(matches[0].message.slice(prefix.length));
  assert(
    metrics.every((k) => Number.isSafeInteger(result[k]) && result[k] >= 0),
  );
  assert(
    [
      "target",
      "database",
      "gate",
      "references",
      "inventory",
      "recheck",
      "mutation",
      "claim-retained",
      "complete",
    ].includes(result.stage),
  );
  return Object.fromEntries([...metrics, "stage"].map((k) => [k, result[k]]));
}

async function logs(app, id) {
  for (let i = 0; i < 6; i++) {
    const output = execFileSync(
      "flyctl",
      ["logs", "--app", app, "--machine", id, "--json", "--no-tail"],
      { stdio: "pipe", encoding: "utf8", timeout: 15000 },
    );
    const report = reportFromLogs(output);
    if (report) return report;
    await wait(2000);
  }
  throw new Error("Missing report");
}

async function request(
  path,
  method = "GET",
  body,
  token = process.env.FLY_API_TOKEN,
) {
  const response = await fetch("https://api.machines.dev/v1/apps/" + path, {
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
    redirect: "error",
  });
  if (!response.ok)
    throw Object.assign(new Error("Fly request failed"), {
      status: response.status,
    });
  if (method === "GET" || body) return response.json();
}

async function startWorker(api, url, expected, delay) {
  // skip_launch returns before Fly accepts a start. A stopped observation
  // after POST can also belong to this initial transition.
  for (let attempt = 0; attempt < 60; attempt++) {
    const m = await api(url);
    assert(
      m.name === expected.name &&
        m.region === expected.region &&
        image(m) === expected.config.image &&
        !m.config.services?.length &&
        m.config.metadata?.cleanup_run === expected.name &&
        m.config.restart?.policy === "no",
    );
    assert.deepEqual(m.config.init?.cmd, expected.config.init.cmd);
    for (const [key, value] of Object.entries(expected.config.env))
      assert.equal(m.config.env?.[key], value);
    assert(["created", "stopped", "stopping"].includes(m.state));
    if (m.state === "stopped") {
      const prior = new Set(
        (m.events ?? []).filter((e) => e.type === "exit").map((e) => e.id),
      );
      try {
        await api(url + "/start", "POST");
        return prior;
      } catch (error) {
        if (error.status !== 412) throw error;
      }
    }
    await delay(2000);
  }
  throw new Error("Worker did not become startable");
}

async function completed(get, prior, delay) {
  const deadline = Date.now() + 30 * 60 * 1000;
  while (Date.now() < deadline) {
    const machine = await get();
    if (machine.state === "stopped") {
      const event = machine.events?.find(
        (e) => e.type === "exit" && !prior.has(e.id),
      );
      if (event) {
        const exit = event.request?.exit_event;
        return (
          exit?.exit_code === 0 &&
          !exit.oom_killed &&
          [-1, 0, undefined].includes(exit.signal)
        );
      }
    }
    assert(machine.state !== "destroyed");
    await delay(3000);
  }
  throw new Error("Worker timeout");
}

async function destroyWorker(api, path, name, delay) {
  const find = async () => (await api(path)).filter((m) => m.name === name);
  const matches = await find();
  if (!matches.length) return;
  const [m] = matches;
  assert(
    matches.length === 1 &&
      m.config.metadata?.cleanup_run === name &&
      !m.config.services?.length,
  );
  await api(path + "/" + m.id + "?force=true", "DELETE");
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!(await find()).length) return;
    await delay(1000);
  }
  throw new Error("Worker still present");
}

export async function execute(
  env,
  command,
  metrics,
  api = request,
  readLogs = logs,
  delay = wait,
  reader,
) {
  validate(env, env.TARGET, env.MODE, env.POLICY);
  const { app, region } = targets[env.TARGET];
  assert(
    env.FLY_API_TOKEN &&
      env.FLY_ORG &&
      /^\d+$/.test(env.GITHUB_RUN_ID) &&
      /^\d+$/.test(env.GITHUB_RUN_ATTEMPT),
  );
  const account = await api(app);
  assert(account.name === app && account.organization?.slug === env.FLY_ORG);
  const path = app + "/machines";
  const name =
    "media-cleanup-" + env.GITHUB_RUN_ID + "-" + env.GITHUB_RUN_ATTEMPT;
  const destroy = () => destroyWorker(api, path, name, delay);
  if (command === "destroy") return destroy();
  assert(command === "run");
  let machines = await api(path);
  if (env.TARGET === "preview") {
    assert(machines.length === 0);
    machines = await verifyPreview(
      reader ?? discovery(env, api),
      validateWriters,
    );
  }
  const config = worker(env, machines);
  config.metadata = { cleanup_run: name };
  try {
    const expected = { name, region, config, skip_launch: true };
    const created = await api(path, "POST", expected);
    assert(created.id && created.name === name);
    const url = path + "/" + created.id;
    const prior = await startWorker(api, url, expected, delay);
    const success = await completed(() => api(url), prior, delay);
    Object.assign(metrics, await readLogs(app, created.id));
    assert(
      success &&
        metrics.stage === "complete" &&
        metrics.failed === 0 &&
        metrics.records > 0,
    );
    if (env.POLICY === "retire") assert(metrics.deleted === 0);
    if (env.MODE === "dry-run")
      assert(metrics.retired === 0 && metrics.deleted === 0);
  } finally {
    await destroy();
  }
}

if (import.meta.main) {
  const env = process.env;
  const command = process.argv[2];
  const metrics = {};
  try {
    if (command === "select") {
      const include = select(env);
      if (include.length)
        await appendFile(
          env.GITHUB_OUTPUT,
          "matrix=" + JSON.stringify({ include }) + "\n",
        );
    } else await execute(env, command, metrics);
  } catch {
    console.error(
      "Media cleanup failed. Check the target, rollout policy, Fly worker and media gate before retrying.",
    );
    process.exitCode = 1;
  } finally {
    if (command === "run" || command === "destroy") {
      const status = process.exitCode ? "failed" : "succeeded";
      await appendFile(
        env.GITHUB_STEP_SUMMARY,
        "### " +
          env.TARGET +
          " " +
          env.MODE +
          " " +
          command +
          " " +
          status +
          "\n\n" +
          Object.entries(metrics)
            .map(([k, v]) => "- " + k + " " + v + "\n")
            .join(""),
      );
    }
  }
}
