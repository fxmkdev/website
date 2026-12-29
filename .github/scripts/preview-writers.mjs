import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import targets from "../../apps/cms/src/media/cleanup-targets.json" with { type: "json" };

const prefix = "fxmk-preview-cms-";
const storage = [
  "MEDIA_STORAGE_ACCESS_KEY_ID",
  "MEDIA_STORAGE_SECRET_ACCESS_KEY",
];
function metadata(token, ...args) {
  return JSON.parse(
    execFileSync("flyctl", [...args, "--json"], {
      encoding: "utf8",
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        FLY_API_TOKEN: token,
      },
      stdio: "pipe",
      timeout: 30000,
    }),
  );
}

export function discovery(env, request) {
  const token = env.MEDIA_CLEANUP_FLY_READER;
  assert(token && token !== env.FLY_API_TOKEN);
  return {
    legacyDigest: env.MEDIA_CLEANUP_LEGACY_DATABASE_DIGEST,
    apps: () =>
      metadata(token, "apps", "list", "--org", env.FLY_ORG).map((a) => a.Name),
    machines: (app) => request(app + "/machines", "GET", undefined, token),
    secrets: (app) => metadata(token, "secrets", "list", "--app", app),
  };
}

function fingerprints(entries, idle = false) {
  const result = new Map();
  for (const { name, digest, status } of entries) {
    assert(
      name &&
        digest &&
        !result.has(name) &&
        (status === "Deployed" || (idle && status === "Staged")),
    );
    result.set(name, digest);
  }
  assert(result.has("DATABASE_URI"));
  return result;
}

export async function verifyPreview(reader, validateWriters) {
  const { app } = targets.preview;
  const apps = await reader.apps();
  assert(new Set(apps).size === apps.length);
  assert(apps.includes(app) && apps.includes(targets.staging.app));
  const expected = fingerprints(await reader.secrets(app), true);
  assert(expected.size === 3);
  assert(storage.every((key) => expected.has(key)));
  for (const name of apps.filter((name) => name.startsWith(prefix))) {
    assert(/^fxmk-preview-cms-[a-f0-9]{7,40}$/.test(name));
    const machines = await reader.machines(name);
    const secrets = fingerprints(await reader.secrets(name));
    assert(machines.length);
    for (const { config } of machines) {
      assert(
        !config.env.DATABASE_URI && !storage.some((key) => config.env[key]),
      );
    }
    // Fly secrets take precedence over the environment in Machine config.
    for (const key of secrets.keys()) {
      assert(!Object.hasOwn(targets.preview.env, key));
      assert(key !== "MEDIA_WRITES_PAUSED");
      assert(!key.startsWith("MEDIA_STORAGE_") || storage.includes(key));
    }
    if (secrets.get("DATABASE_URI") !== expected.get("DATABASE_URI")) {
      // Pre-migration AWS previews can wake, but cannot access either shared resource.
      assert(secrets.get("DATABASE_URI") === reader.legacyDigest);
      assert(!storage.some((key) => secrets.has(key)));
      for (const { config } of machines) {
        assert(config.env.MEDIA_S3_BUCKET === "fxmk-media-local");
        assert(
          !Object.keys(config.env).some((key) =>
            key.startsWith("MEDIA_STORAGE_"),
          ),
        );
      }
      continue;
    }
    for (const key of storage) assert(secrets.get(key) === expected.get(key));
    validateWriters(targets.preview, machines);
  }
  return reader.machines(targets.staging.app);
}
