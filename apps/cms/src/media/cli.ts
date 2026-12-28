import { S3Client } from "@aws-sdk/client-s3";
import { MongoClient, type Db } from "mongodb";
import { appendFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

import { coordination } from "./coordination";
import { copyObject, listObjects } from "./copy";
import {
  referencedKeys,
  backfill,
  verify,
  type MediaRecord,
} from "./maintenance";
import { copySource, createStore, targetStorage } from "./storage";

const [command, mode = "dry-run", ...extra] = process.argv.slice(2);
const apply = mode === "apply";
const reportPath = process.env.MEDIA_MIGRATION_REPORT;
let current: object = {};

async function report(data: object) {
  const line = JSON.stringify({ command, mode, ...current, ...data }) + "\n";
  process.stdout.write(line);
  if (reportPath) await appendFile(reportPath, line, { mode: 0o600 });
}

async function* copyKeys(db: Db, reader: S3Client, bucket: string) {
  const scope = process.env.MEDIA_COPY_SCOPE ?? "referenced";
  if (scope === "referenced") {
    yield* await referencedKeys(db.collection<MediaRecord>("media").find({}));
  } else if (scope === "bucket") {
    for await (const object of listObjects(reader, bucket)) yield object.Key!;
  } else throw new Error("Invalid MEDIA_COPY_SCOPE");
}

async function copy(db: Db) {
  const target = targetStorage();
  const source = copySource(target);
  const reader = new S3Client(source.config);
  const writer = new S3Client(target.config);
  try {
    let count = 0;
    for await (const key of copyKeys(db, reader, source.bucket)) {
      current = { key };
      await report(
        await copyObject({
          source: reader,
          target: writer,
          sourceBucket: source.bucket,
          targetBucket: target.bucket,
          key,
          apply,
          verifyOnly: command === "verify-copy",
        }),
      );
      count++;
    }
    if (!count) throw new Error("Empty source");
  } finally {
    reader.destroy();
    writer.destroy();
  }
}

async function documents(db: Db) {
  const collection = db.collection<MediaRecord>("media");
  if (command === "inventory") {
    for (const key of await referencedKeys(collection.find({})))
      await report({ key, status: "listed" });
    return;
  }
  const store = createStore(targetStorage());
  try {
    let count = 0;
    for await (const doc of collection.find({}).sort({ _id: 1 })) {
      current = { id: doc._id };
      await report({
        status:
          command === "verify"
            ? await verify(doc, store)
            : await backfill(
                doc,
                store,
                collection,
                apply,
                process.env.MEDIA_REGENERATE_ALL === "true",
              ),
      });
      count++;
    }
    if (!count) throw new Error("No media records");
  } finally {
    store.client.destroy();
  }
}

async function run(db: Db) {
  const gate = coordination(db);
  if (command === "pause" || command === "resume") {
    await gate[command](targetStorage().bucket);
    await report({ status: command === "pause" ? "paused" : "resumed" });
    return;
  }
  const release =
    apply && (command === "copy" || command === "backfill")
      ? await gate.claim(command, targetStorage().bucket)
      : undefined;
  try {
    if (command === "copy" || command === "verify-copy") await copy(db);
    else await documents(db);
  } finally {
    await release?.();
  }
}

const allowed = apply
  ? ["pause", "resume", "copy", "backfill"]
  : ["inventory", "copy", "verify-copy", "backfill", "verify"];
if (
  !allowed.includes(command) ||
  extra.length ||
  !["dry-run", "apply"].includes(mode)
) {
  console.error(
    "Usage: media <inventory|copy|verify-copy|backfill|verify> [dry-run] OR media <pause|copy|backfill|resume> apply",
  );
  process.exitCode = 1;
} else {
  try {
    if (reportPath && !isAbsolute(reportPath))
      throw new Error("Invalid settings");

    if (!process.env.DATABASE_URI) throw new Error("Missing DATABASE_URI");
    const client = new MongoClient(process.env.DATABASE_URI);
    try {
      await run(client.db());
    } finally {
      await client.close();
    }
  } catch (error) {
    // Driver errors can contain URIs and credential material. Log only known categories.
    process.exitCode = 1;
    const reason =
      error instanceof Error &&
      /^(Missing [A-Z_]+$|Paused,|Already paused|Pause media|Check the target|Checksum mismatch|Missing target|Copied object|Media changed|Missing, incomplete|Derivative checksum|Unexpected image|Empty source|No media records|Incomplete storage|Use distinct|Unsafe copy)/.test(
        error.message,
      )
        ? error.message
        : "Check configuration, storage and database access, and media integrity";
    await report({ status: "failed", reason }).catch(() =>
      console.error("Could not save report"),
    );
  }
}
