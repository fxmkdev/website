import { DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "mongodb";
import {
  objectAccess,
  preserved,
  retirementTime,
  retirementTags,
  storageMutation,
} from "./access";
import { generatedHash, inventory, references } from "./cleanup-inventory";
import { coordination } from "./coordination";
import { readObject } from "./copy";
import { MediaError } from "./errors";
import { checksum } from "./optimize";

type Store = { client: S3Client; bucket: string };
type Options = {
  apply: boolean;
  policy: "dry-run" | "retire" | "delete" | "both";
};
type Refs = Awaited<ReturnType<typeof references>>;
type Candidate = NonNullable<Awaited<ReturnType<typeof inspect>>>;
const retention = 14 * 86400000;
export function summary() {
  return {
    stage: "target",
    records: 0,
    objects: 0,
    referenced: 0,
    skipped: 0,
    retained: 0,
    wouldRetire: 0,
    wouldDelete: 0,
    retired: 0,
    deleted: 0,
    overLimit: 0,
    failed: 0,
  };
}
type Report = ReturnType<typeof summary>;

async function inspect(
  { client, bucket }: Store,
  refs: Refs,
  key: string,
  etag: string,
) {
  const hash = generatedHash(key);
  if (!hash || refs.originals.has(key)) return;
  const access = objectAccess(client, bucket);
  const visible = await access.isPublic(key);
  const tags = await access.tags(key);
  if (refs.variants.has(key)) {
    if (!visible || tags.size !== preserved(tags).size)
      throw new MediaError("Referenced derivative needs recovery");
    return;
  }
  const object = await readObject(client, bucket, key);
  if (
    object.ETag !== etag ||
    object.Metadata?.sha256 !== hash ||
    checksum(object.bytes) !== hash
  )
    throw new MediaError("Derivative identity mismatch");
  // A replacement can have the same ETag. Never inherit a clock older
  // than the object, even if a restore also copied both retirement tags.
  const modified = object.LastModified?.getTime();
  if (modified === undefined || !Number.isFinite(modified))
    throw new MediaError("Missing object modification time");
  const start = retirementTime(tags);
  const now = Date.now();
  const valid =
    !visible && start !== undefined && modified <= start && start <= now;
  const action = !valid
    ? "retire"
    : now - start >= retention
      ? "delete"
      : "retain";
  if (action === "retire") retirementTags(tags);
  return { key, etag, modified, tags, visible, action } as const;
}

async function plan(store: Store, refs: Refs, report: Report) {
  const items = await inventory(store.client, store.bucket);
  report.records = refs.records;
  report.objects = items.size;
  report.referenced = refs.variants.size;
  for (const key of [...refs.originals, ...refs.variants])
    if (!items.has(key)) throw new MediaError("Missing referenced object");

  const candidates: Candidate[] = [];
  const entries = [...items];
  for (let i = 0; i < entries.length; i += 8) {
    const group = await Promise.all(
      entries
        .slice(i, i + 8)
        .map(([key, etag]) => inspect(store, refs, key, etag)),
    );
    for (const item of group) {
      if (!item) continue;
      if (item.action === "retain") report.retained++;
      else {
        candidates.push(item);
        if (item.action === "retire") report.wouldRetire++;
        else report.wouldDelete++;
      }
    }
  }
  const total = report.referenced + report.retained + candidates.length;
  report.skipped = items.size - total;
  // Stop before the first mutation, regardless of which actions are enabled.
  if (candidates.length > 100 || candidates.length * 5 > total) {
    report.overLimit = 1;
    throw new MediaError("Cleanup exceeds safety threshold");
  }
  return candidates;
}

async function mutate(store: Store, item: Candidate, report: Report) {
  const { client, bucket } = store;
  if (item.action === "retire") {
    await objectAccess(client, bucket).retire(item.key, item.tags);
    report.retired++;
  } else if (item.action === "delete") {
    await storageMutation(
      client.send(
        new DeleteObjectCommand({
          Bucket: bucket,
          Key: item.key,
          IfMatch: item.etag,
        }),
      ),
    );
    report.deleted++;
  }
}

export async function cleanup(
  db: Db,
  store: Store,
  { apply, policy }: Options,
  report: Report,
) {
  report.stage = "gate";
  const gate = coordination(db);
  let revision = await gate.revision();
  report.stage = "references";
  const refs = await references(db, store);
  report.stage = "inventory";
  const candidates = await plan(store, refs, report);
  report.stage = "gate";
  if (revision !== (await gate.revision()))
    throw new MediaError("Concurrent media operation");
  if (!apply) {
    report.stage = "complete";
    return;
  }
  const enabled = candidates.filter(
    (item) => policy === "both" || policy === item.action,
  );
  for (const item of enabled) {
    revision = await gate.cleanupBatch(revision, [item.key], async () => {
      report.stage = "recheck";
      const current = await references(db);
      if (
        !isDeepStrictEqual(refs, current) ||
        !isDeepStrictEqual(
          item,
          await inspect(store, current, item.key, item.etag),
        )
      )
        throw new MediaError("Inventory changed");
      report.stage = "mutation";
      await mutate(store, item, report);
      report.stage = "gate";
    });
  }
  report.stage = "complete";
}
