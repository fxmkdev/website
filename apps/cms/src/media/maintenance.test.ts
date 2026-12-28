import assert from "node:assert/strict";
import { test } from "node:test";
import { ObjectId, type Collection } from "mongodb";
import { readImageManifest } from "@fxmk/payload-types/media";
import sharp from "sharp";
import {
  referencedKeys,
  backfill,
  verify,
  type MediaRecord,
} from "./maintenance";

async function fixture() {
  const doc: MediaRecord = {
    _id: new ObjectId(),
    updatedAt: new Date(),
    filename: "photo.png",
    _objectKey: "folder",
    mimeType: "image/png",
    focalX: 0,
    sizes: { thumbnail: { filename: "small.png" }, square: { filename: null } },
  };
  const objects = new Map<string, Buffer>();
  const photo = await sharp({
    create: { width: 18, height: 20, channels: 3, background: "red" },
  })
    .png()
    .toBuffer();
  objects.set("folder/photo.png", photo);
  objects.set("folder/small.png", photo);
  const store = {
    read: async (key: string) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error("Missing " + key);
      return bytes;
    },
    write: async (key: string, data: Buffer) => {
      objects.set(key, data);
    },
  };
  const collection = {
    async updateOne(filter: object, update: { $set: Partial<MediaRecord> }) {
      assert.deepEqual(filter, {
        _id: doc._id,
        filename: doc.filename,
        updatedAt: doc.updatedAt,
        imageVariants: doc.imageVariants ?? null,
      });
      assert.deepEqual(Object.keys(update.$set), ["imageVariants"]);
      Object.assign(doc, update.$set);
      return { matchedCount: 1 };
    },
  } as unknown as Collection<MediaRecord>;
  return { doc, store, objects, collection };
}

test("backfill preserves metadata and existing sizes, resumes and detects changed originals", async () => {
  const { doc, store, objects, collection } = await fixture();
  assert.equal(await backfill(doc, store, collection, false), "would-generate");
  assert.equal(objects.size, 2);
  assert.equal(await backfill(doc, store, collection, true), "generated");
  assert.equal(await backfill(doc, store, collection, true), "skipped");
  assert.equal(await verify(doc, store), "verified");
  const manifest = readImageManifest(doc.imageVariants)!;
  assert.equal(manifest.focalX, 0);
  objects.delete("folder/small.png");
  await assert.rejects(verify(doc, store), /Missing folder\/small.png/);
  objects.set("folder/small.png", objects.get("folder/photo.png")!);
  objects.set(manifest.variants[0].key, Buffer.from("bad"));
  await assert.rejects(verify(doc, store), /checksum mismatch/);
  manifest.variants.pop();
  await assert.rejects(verify(doc, store), /incomplete/);
  assert.equal(await backfill(doc, store, collection, true), "generated");
  doc.focalX = 81;
  await assert.rejects(verify(doc, store), /stale/);
  doc.focalX = 0;
  objects.set(
    "folder/photo.png",
    await sharp(objects.get("folder/photo.png")).negate().png().toBuffer(),
  );
  await assert.rejects(verify(doc, store), /stale/);
  assert.equal(await backfill(doc, store, collection, true), "generated");
});

test("failures do not publish a partial manifest or overwrite concurrent edits", async () => {
  const { doc, store, collection } = await fixture();
  await assert.rejects(
    backfill(
      doc,
      {
        ...store,
        write: async () => {
          throw new Error("write failed");
        },
      },
      collection,
      true,
    ),
    /write failed/,
  );
  assert.equal(doc.imageVariants, undefined);
  const stale = {
    updateOne: async () => ({ matchedCount: 0 }),
  } as unknown as Collection<MediaRecord>;
  await assert.rejects(backfill(doc, store, stale, true), /changed during/);
  doc.mimeType = "video/mp4";
  doc.imageVariants = { stale: true };
  assert.equal(await backfill(doc, store, collection, true), "cleared");
  assert.equal(await verify(doc, store), "verified");
});

test("referenced inventory deduplicates originals and every saved size, including prefixes", async () => {
  const { doc } = await fixture();
  const second = {
    ...doc,
    prefix: "/new/",
    filename: "other.png",
    sizes: { mini: { filename: "mini.png" }, og: { filename: "other.png" } },
  };
  assert.deepEqual(
    [...(await referencedKeys([doc, second, doc]))],
    [
      "folder/photo.png",
      "folder/small.png",
      "new/folder/other.png",
      "new/folder/mini.png",
    ],
  );
  await assert.rejects(referencedKeys([]), /No media/);
  await assert.rejects(
    referencedKeys([{ ...doc, filename: null }]),
    /Missing media filename/,
  );
});
