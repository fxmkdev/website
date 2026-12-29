import { S3Client } from "@aws-sdk/client-s3";
import { MongoClient } from "mongodb";
import { cleanup, summary } from "./cleanup";
import targets from "./cleanup-targets.json";
import { runtimeStorage } from "./storage";
import { createHash } from "node:crypto";
import { MediaError, UncertainMutation } from "./errors";

const report = summary();

async function run() {
  const env = process.env;
  const [mode, ...extra] = process.argv.slice(2);
  const policy = env.MEDIA_CLEANUP_POLICY;
  const target = targets[env.DEPLOYMENT_ENVIRONMENT as keyof typeof targets];
  if (
    !target ||
    !Object.hasOwn(targets, env.DEPLOYMENT_ENVIRONMENT!) ||
    !env.DATABASE_URI ||
    env.FLY_APP_NAME !== target.app ||
    env.FLY_REGION !== target.region ||
    !env.FLY_MACHINE_ID ||
    env.MEDIA_WRITES_PAUSED === "true" ||
    Object.entries(target.env).some(([key, value]) => env[key] !== value) ||
    env.MEDIA_CLEANUP_DATABASE !== target.database ||
    (mode !== "dry-run" && mode !== "apply") ||
    extra.length ||
    ((target === targets.preview || target === targets.production) &&
      policy !== "dry-run" &&
      policy !== "retire") ||
    (policy !== "retire" &&
      policy !== "delete" &&
      policy !== "both" &&
      !(policy === "dry-run" && mode === "dry-run"))
  )
    throw new MediaError("Invalid cleanup target or mode");
  const { bucket, config } = runtimeStorage();
  report.stage = "database";
  const mongo = new MongoClient(env.DATABASE_URI);
  // Use the driver's parsed SRV identity before discovery or database I/O.
  const host = mongo.options.srvHost?.toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    createHash("sha256")
      .update(host + ":27017")
      .digest("hex") !== env.MEDIA_CLEANUP_DATABASE_HOST_SHA256
  )
    throw new MediaError("Wrong database deployment");
  const client = new S3Client({
    ...config,
    maxAttempts: 1,
    requestHandler: {
      connectionTimeout: 3000,
      requestTimeout: 15000,
      throwOnRequestTimeout: true,
    },
  });
  try {
    const db = mongo.db();
    if (db.databaseName !== target.database)
      throw new MediaError("Wrong database");
    await cleanup(
      db,
      { client, bucket },
      { apply: mode === "apply", policy },
      report,
    );
  } finally {
    client.destroy();
    await mongo.close();
  }
}

run()
  .catch((error) => {
    if (error instanceof UncertainMutation) report.stage = "claim-retained";
    report.failed = 1;
    process.exitCode = 1;
  })
  .finally(() => console.log("MEDIA_CLEANUP " + JSON.stringify(report)));
