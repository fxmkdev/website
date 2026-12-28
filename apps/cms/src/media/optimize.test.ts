import { registerWriter, finishStandalone } from "./writers";
import type { PayloadRequest } from "payload";
import assert from "node:assert/strict";
import { test } from "node:test";
import sharp from "sharp";
import {
  mediaObjectKey,
  publicMediaUrl,
  readImageManifest,
} from "@fxmk/payload-types/media";
import {
  canOptimizeImage,
  checksum,
  cropRegion,
  encodeImage,
  normalizePoint,
  planImage,
} from "./optimize";
import { optimizeMedia, mediaFileFetchOptions } from "./hooks";

const image = () =>
  sharp({
    create: { width: 28, height: 16, channels: 4, background: "transparent" },
  });
test("small transparent originals produce exact PNG icons, capped WebP and opaque social JPEGs", async () => {
  const input = await image().png().toBuffer();
  const plan = await planImage(input, normalizePoint(100, 0));
  assert.ok(plan);
  const manifest = await encodeImage(
    input,
    plan,
    async (key, data, mime, hash) => {
      const meta = await sharp(data).metadata();
      assert.ok(key.includes(`${meta.width}x${meta.height}-${hash}`));
      assert.equal(mime, "image/" + meta.format);
      assert.equal(meta.hasAlpha, mime !== "image/jpeg");
      assert.equal(hash, checksum(data));
      if (meta.format !== "png")
        assert.ok(meta.width <= 28 && meta.height <= 16);
    },
  );
  assert.ok(readImageManifest(manifest));
  assert.equal(manifest.sourceHash, checksum(input));
  assert.deepEqual(
    manifest.variants.filter((v) => v.preset === "icon").map((v) => v.width),
    [96, 180, 192, 512],
  );
  assert.deepEqual(
    manifest.variants
      .filter((v) => v.mimeType === "image/jpeg")
      .map((v) => v.preset),
    ["opengraph", "twitter"],
  );
  assert.equal(
    manifest.variants.filter((v) => v.preset === "natural").length,
    1,
  );
  manifest.variants[0].key = manifest.variants[0].key.replace(
    "/100-0/",
    "/../",
  );
  assert.equal(readImageManifest(manifest), undefined);
});

test("EXIF rotation precedes focal crops, including edge coordinates", async () => {
  const input = await image()
    .jpeg()
    .withMetadata({ orientation: 6 })
    .toBuffer();
  const plan = await planImage(input, normalizePoint(0, 100));
  assert.ok(plan);
  const manifest = await encodeImage(input, plan, async () => {});
  assert.deepEqual(
    [manifest.variants[0].width, manifest.variants[0].height],
    [16, 28],
  );
  assert.deepEqual(cropRegion(16, 28, 1, normalizePoint(0, 100)), {
    width: 16,
    height: 16,
    left: 0,
    top: 12,
    focalX: 0,
    focalY: 100,
  });
  assert.equal(canOptimizeImage(input, { format: "webp", pages: 2 }), false);
  assert.equal(
    canOptimizeImage(
      Buffer.concat([Buffer.alloc(12), Buffer.from("acTL"), Buffer.alloc(4)]),
      { format: "png" },
    ),
    false,
  );
});

test("upload hooks protect manifests, skip metadata, regenerate focal edits and clear original-only replacements", async () => {
  const input = await image().png().toBuffer();
  const originalDoc = {
    filename: "a #.png",
    prefix: "folder",
    _objectKey: "id",
    mimeType: "image/png",
    imageVariants: { old: true },
  };
  const key = mediaObjectKey(originalDoc);
  assert.equal(
    publicMediaUrl("https://example.org", key),
    "https://example.org/folder/id/a%20%23.png",
  );
  let reads = 0,
    writes = 0;
  const hook = optimizeMedia({
    read: async (filename) => {
      assert.equal(filename, key);
      reads++;
      return input;
    },
    write: async () => {
      writes++;
    },
  });
  const db = {
    collection: () => ({ updateOne: async () => ({ matchedCount: 1 }) }),
  };
  const save = async (data: object, file?: object) => {
    const req = {
      file,
      payload: { db: { connection: { db } } },
    } as unknown as PayloadRequest;
    await registerWriter(req);
    try {
      return await hook({ data, originalDoc, req } as Parameters<
        typeof hook
      >[0]);
    } finally {
      await finishStandalone(req);
    }
  };
  assert.deepEqual(
    (await save({ imageVariants: "forged" })).imageVariants,
    originalDoc.imageVariants,
  );
  for (const mimetype of [
    "video/mp4",
    "image/svg+xml",
    "image/vnd.microsoft.icon",
    "image/gif",
    "image/bmp",
  ]) {
    assert.equal((await save({}, { mimetype })).imageVariants, null);
  }
  assert.equal(reads + writes, 0);
  const edited = await save({ focalX: 0 });
  assert.equal(edited.imageVariants.focalX, 0);
  assert.equal(reads, 1);
  assert.ok(writes > 0);
  await assert.rejects(async () =>
    save({}, { mimetype: "image/png", data: Buffer.from("corrupt") }),
  );
  const uploaded = await save({}, { mimetype: "image/png", data: input });
  assert.notEqual(
    uploaded.imageVariants.variants[0].key,
    edited.imageVariants.variants[0].key,
  );
});

test("full size social crops retain the advertised dimensions across rounding boundaries", async () => {
  for (const width of [1203, 2401]) {
    const input = await sharp({
      create: { width, height: 1500, channels: 3, background: "blue" },
    })
      .jpeg()
      .toBuffer();
    const plan = await planImage(input, normalizePoint());
    assert.ok(plan);
    const social = plan.outputs.filter((output) => output.format === "jpeg");
    assert.deepEqual([social[0].w, social[0].h], [1200, 630]);
    if (width === 2401)
      assert.deepEqual([social[1].w, social[1].h], [2400, 1200]);
  }
});

test("focal refetches send credentials only to the configured CMS file route", () => {
  const origin = "https://cms.example.com";
  assert.equal(mediaFileFetchOptions(origin).skipSafeFetch, false);
  const filter = mediaFileFetchOptions(origin).externalFileHeaderFilter!;
  const headers = {
    authorization: "Bearer token",
    cookie: "session",
    other: "omit",
  };
  const request = (url: string) =>
    filter(headers, { url, isSameOrigin: false });
  assert.deepEqual(request(origin + "/api/media/file/photo.jpg"), {
    authorization: headers.authorization,
    cookie: headers.cookie,
    origin,
  });
  assert.deepEqual(
    request("https://elsewhere.example.com/api/media/file/photo.jpg"),
    {},
  );
  assert.deepEqual(request(origin + "/api/users"), {});
});

test("very tall PNGs produce bounded, deduplicated natural WebP images", async () => {
  const input = await sharp({
    create: { width: 100, height: 20000, channels: 3, background: "blue" },
  })
    .png()
    .toBuffer();
  const plan = await planImage(input, normalizePoint());
  assert.ok(plan);
  const manifest = await encodeImage(input, plan, async (key, data) => {
    const { width, height } = await sharp(data).metadata();
    assert.ok(key.includes(`${width}x${height}-`));
    assert.ok(height <= 16383);
  });
  const natural = manifest.variants.filter(
    ({ preset }) => preset === "natural",
  );
  assert.equal(natural.length, 1);
  assert.equal(natural[0].height, 200 * natural[0].width);
  assert.ok(natural[0].height > 16000);
  assert.ok(readImageManifest(manifest));
});
