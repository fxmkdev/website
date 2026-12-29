import { MediaError, UncertainMutation } from "./errors";
import { randomUUID } from "node:crypto";
import type { Db } from "mongodb";

// Scope the gate to this database across the AWS -> Tigris switch.
// Never expire a claim on a timeout. A remote mutation could still complete.
export function coordination(db: Db) {
  const collection = db.collection<{
    _id: string;
    paused?: string;
    job?: string;
    writers?: string[];
    revision?: string;
    cleanupKeys?: string[];
  }>("media-maintenance", {
    writeConcern: { w: "majority" },
    readPreference: "primary",
  });
  const scope = { _id: "media" };
  const absent = { $exists: false };
  async function initialize() {
    await collection.updateOne(
      scope,
      { $setOnInsert: { writers: [] } },
      { upsert: true },
    );
  }
  async function claim(kind: "writer" | "copy" | "backfill", bucket?: string) {
    const id = `${kind}:${process.env.FLY_MACHINE_ID ?? "local"}:${process.pid}:${randomUUID()}`;
    const writer = kind === "writer";
    if (writer) await initialize();
    else if (!bucket) throw new MediaError("Missing target bucket");
    const result = writer
      ? await collection.updateOne(
          { ...scope, paused: absent, job: absent },
          { $push: { writers: id }, $set: { revision: id } },
        )
      : await collection.updateOne(
          { ...scope, paused: bucket, job: absent, writers: { $size: 0 } },
          { $set: { job: id, revision: id } },
        );
    if (!result.matchedCount)
      throw new MediaError(
        writer
          ? "Media editing is paused"
          : "Pause media writes and drain all writers first",
      );
    return async () => {
      const released = writer
        ? await collection.updateOne(
            { ...scope, writers: id },
            { $pull: { writers: id } },
          )
        : await collection.updateOne(
            { ...scope, job: id },
            { $unset: { job: "" } },
          );
      if (!released.matchedCount) throw new MediaError("Lost media ownership");
    };
  }
  async function pause(bucket: string) {
    await initialize();
    const row = await collection.findOneAndUpdate(
      { ...scope, $or: [{ paused: absent }, { paused: bucket }] },
      { $set: { paused: bucket } },
      { returnDocument: "after" },
    );
    if (!row) throw new MediaError("Already paused for a different bucket");
    if (row.writers?.length || row.job)
      throw new MediaError(
        "Paused, waiting for active owners. Retry pause after they drain",
      );
  }
  async function resume(bucket: string) {
    const result = await collection.updateOne(
      { ...scope, paused: bucket, writers: { $size: 0 }, job: absent },
      { $unset: { paused: "" } },
    );
    if (!result.matchedCount)
      throw new MediaError(
        "Check the target bucket and drain outstanding work before resuming",
      );
  }
  // An idle observation alone misses writers that finish during the scan.
  const idle = {
    ...scope,
    paused: absent,
    job: absent,
    writers: { $size: 0 },
    cleanupKeys: absent,
  };
  async function revision() {
    const row = await collection.findOne(idle);
    if (
      !row ||
      (row.revision !== undefined &&
        (typeof row.revision !== "string" || !row.revision))
    )
      throw new MediaError("Missing or busy media gate");
    return row.revision;
  }

  async function cleanupBatch(
    expected: string | undefined,
    keys: string[],
    work: () => Promise<void>,
  ) {
    const id = `cleanup:${process.env.FLY_MACHINE_ID}:${process.pid}:${randomUUID()}`;
    const result = await collection.updateOne(
      { ...idle, revision: expected ?? absent },
      { $set: { job: id, revision: id, cleanupKeys: keys } },
    );
    if (!result.matchedCount) throw new MediaError("Media changed during scan");
    // A failed mutation may still complete remotely. Retain its claim and keys.
    try {
      await work();
    } catch (error) {
      if (error instanceof UncertainMutation) throw error;
      await releaseBatch(id);
      throw error;
    }
    await releaseBatch(id);
    return id;
  }

  async function releaseBatch(job: string) {
    const result = await collection.updateOne(
      { ...scope, job },
      { $unset: { job: "", cleanupKeys: "" } },
    );
    if (!result.matchedCount) throw new MediaError("Lost cleanup ownership");
  }
  return { claim, pause, resume, revision, cleanupBatch };
}
