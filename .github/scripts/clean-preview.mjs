import { spawnSync } from "node:child_process";

function releaseTime(id, value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:[0-5]\d(?:\.\d{1,9})?Z$/.test(value)
  ) {
    throw new Error(`Missing or invalid release timestamp for ${id}`);
  }
  try {
    return Temporal.Instant.from(value);
  } catch (cause) {
    throw new Error(`Invalid release timestamp for ${id}`, { cause });
  }
}

function candidates(apps, prefixes, now) {
  if (!Array.isArray(apps)) throw new Error("Expected a Fly app list");
  const previews = new Map();
  for (const { ID, Status, Deployed, CurrentRelease } of apps) {
    if (typeof ID !== "string" || !ID) throw new Error("Missing Fly app ID");
    if (!prefixes.some((prefix) => ID.startsWith(prefix + "-"))) continue;
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(ID)) {
      throw new Error("Invalid preview app ID");
    }
    // A missing timestamp alone is not evidence that an app was never deployed.
    const pending =
      Status === "pending" && Deployed === false && CurrentRelease === null;
    const time = pending ? null : releaseTime(ID, CurrentRelease?.CreatedAt);
    if (
      previews.has(ID) &&
      previews.get(ID)?.epochNanoseconds !== time?.epochNanoseconds
    ) {
      throw new Error(`Conflicting releases for ${ID}`);
    }
    previews.set(ID, time);
  }

  const cutoff = now.subtract({ hours: 96 });
  const remove = [];
  const released = [];
  for (const [id, time] of previews) {
    if (!time || Temporal.Instant.compare(time, cutoff) < 0) remove.push(id);
    else released.push({ id, time });
  }
  released.sort((a, b) => Temporal.Instant.compare(b.time, a.time));
  return remove.concat(released.slice(6).map(({ id }) => id));
}

function flyctl(spawn, args, log) {
  const result = spawn("flyctl", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.stderr) log.error(result.stderr);
  if (result.status !== 0) throw new Error(`flyctl ${args.join(" ")} failed`);
  return result;
}

export function cleanPreview(env, spawn, now, log = console) {
  const org = env.FLY_ORG;
  const prefixes = [
    env.FLY_PREVIEW_FRONTEND_APP_PREFIX,
    env.FLY_PREVIEW_CMS_APP_PREFIX,
  ];
  if (!org?.trim() || prefixes.some((prefix) => !prefix?.trim())) {
    throw new Error("Fly organization and both preview prefixes are required");
  }

  const { stdout, stderr } = flyctl(
    spawn,
    ["apps", "list", "--json", "--org", org],
    log,
  );
  // flyctl 0.5.11 can warn on stdout before the JSON and still exit successfully.
  const warning = "Could not fetch latest deploy times";
  if (stdout.includes(warning) || stderr.includes(warning)) {
    throw new Error("Fly release lookup failed");
  }
  const ids = candidates(JSON.parse(stdout), prefixes, now);
  log.info(`Selected ${ids.length} preview apps for removal`);
  for (const [i, id] of ids.entries()) {
    try {
      flyctl(spawn, ["apps", "destroy", "--yes", id], log);
    } catch (cause) {
      throw new Error(
        `Failed to remove ${id}. Removed ${i} of ${ids.length}. ${ids.length - i - 1} not attempted.`,
        { cause },
      );
    }
    log.info(`Removed ${id}`);
  }
}

if (import.meta.main)
  cleanPreview(process.env, spawnSync, Temporal.Now.instant());
