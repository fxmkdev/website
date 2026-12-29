import { createHash } from "node:crypto";
import sharp from "sharp";
import {
  variantKey,
  type ImageManifest,
  type ImageVariant,
} from "@fxmk/payload-types/media";

export const IMAGE_RECIPE_VERSION = 1;

/** Formats handled by our derivative recipes; other uploads stay original-only. */
export function isOptimizableImageMimeType(mimeType?: string | null) {
  return [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/avif",
    "image/heif",
    "image/heic",
  ].includes(mimeType ?? "");
}

export const checksum = (data: Buffer) =>
  createHash("sha256").update(data).digest("hex");
export type Point = { x: number; y: number };
export const normalizePoint = (
  x?: number | null,
  y?: number | null,
): Point => ({
  x:
    typeof x === "number" && Number.isFinite(x)
      ? Math.min(100, Math.max(0, x))
      : 50,
  y:
    typeof y === "number" && Number.isFinite(y)
      ? Math.min(100, Math.max(0, y))
      : 50,
});

type Recipe = {
  preset: string;
  width: number;
  ratio?: number;
  format: "webp" | "jpeg" | "png";
};
function webp(preset: string, widths: number[], ratio?: number): Recipe[] {
  return widths.map((width) => ({ preset, width, ratio, format: "webp" }));
}
const recipes: Recipe[] = [
  ...webp("natural", [96, 192, 300, 600, 900, 1400, 1920, 2400, 3200]),
  ...webp("square", [36, 64, 72, 128, 320, 640, 1024], 1),
  ...webp("column", [176, 288, 352, 576], 9 / 10),
  { preset: "opengraph", width: 1200, ratio: 1200 / 630, format: "jpeg" },
  { preset: "twitter", width: 2400, ratio: 2, format: "jpeg" },
  ...[96, 180, 192, 512].map((width) => ({
    preset: "icon",
    width,
    ratio: 1,
    format: "png" as const,
  })),
];

/** One limiter shared by all uploads in this process, not one limiter per photo. */
let active = 0;
const waiting: (() => void)[] = [];
async function limited<T>(work: () => Promise<T>): Promise<T> {
  await new Promise<void>((resolve) => {
    const start = () => {
      active++;
      resolve();
    };
    if (active < 2) start();
    else waiting.push(start);
  });
  try {
    return await work();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

export function cropRegion(
  width: number,
  height: number,
  ratio: number | undefined,
  point: Point,
) {
  const cropWidth = ratio
    ? Math.min(width, Math.max(1, Math.floor(height * ratio)))
    : width;
  const cropHeight = ratio
    ? Math.min(height, Math.max(1, Math.floor(width / ratio)))
    : height;
  const left = Math.max(
    0,
    Math.min(
      width - cropWidth,
      Math.round((width * point.x) / 100 - cropWidth / 2),
    ),
  );
  const top = Math.max(
    0,
    Math.min(
      height - cropHeight,
      Math.round((height * point.y) / 100 - cropHeight / 2),
    ),
  );
  return {
    left,
    top,
    width: cropWidth,
    height: cropHeight,
    focalX: (((width * point.x) / 100 - left) / cropWidth) * 100,
    focalY: (((height * point.y) / 100 - top) / cropHeight) * 100,
  };
}

export function canOptimizeImage(
  input: Buffer,
  metadata: { format?: string; pages?: number },
) {
  if (
    !["jpeg", "png", "webp", "avif", "heif"].includes(metadata.format ?? "") ||
    (metadata.pages ?? 1) > 1
  )
    return false;
  if (metadata.format === "png") {
    // Sharp's frame count does not identify APNG. PNG requires acTL before IDAT.
    for (
      let offset = 8;
      offset + 12 <= input.length;
      offset += input.readUInt32BE(offset) + 12
    ) {
      const type = input.toString("ascii", offset + 4, offset + 8);
      if (type === "acTL") return false;
      if (type === "IDAT" || type === "IEND") break;
    }
  }
  return true;
}

export type WriteVariant = (
  key: string,
  data: Buffer,
  mimeType: string,
  sha256: string,
) => Promise<void>;

// Sharp's WebP encoder limits each dimension, including the unconstrained
// height of natural images. Cap width before deduplication and key generation.
const webpLimit = 16383;
function outputSize(
  { width, height }: ReturnType<typeof cropRegion>,
  { format, ratio, width: target }: Recipe,
) {
  if (format === "png") return { w: target, h: target };
  if (ratio) {
    const w = Math.min(width, target);
    return { w, h: Math.min(height, Math.max(1, Math.round(w / ratio))) };
  }
  const maxWidth = Math.max(1, Math.floor((webpLimit * width) / height));
  const w = Math.min(width, target, maxWidth, webpLimit);
  const h = Math.min(webpLimit, Math.max(1, Math.round((w * height) / width)));
  return { w, h };
}

/** Check whether any source could produce this v1 output. For a crop the
 * limiting dimension is either the source width, the minimum source height
 * allowing that width, or the preset cap. Use the encoder's actual rounding.
 */
export function feasibleOutput(
  preset: string,
  ext: string,
  w: number,
  h: number,
) {
  return recipes.some((recipe) => {
    const { format, ratio, width } = recipe;
    if (
      recipe.preset !== preset ||
      (format === "jpeg" ? "jpg" : format) !== ext ||
      w > width
    )
      return false;
    if (format === "png") return w === width && h === width;
    if (!ratio) return h <= webpLimit;
    // At twice the largest target, the other axis cannot limit these crops.
    const large = 6400;
    const minHeight = Math.ceil(w / ratio);
    return [
      [w, large],
      [large, minHeight],
      [large, minHeight + 1],
      [large, large],
    ].some(([x, y]) => {
      const result = outputSize(
        cropRegion(x, y, ratio, { x: 50, y: 50 }),
        recipe,
      );
      return result.w === w && result.h === h;
    });
  });
}

export async function planImage(input: Buffer, point: Point) {
  const metadata = await sharp(input).metadata();
  if (!canOptimizeImage(input, metadata)) return null;
  const { width, height } = metadata.autoOrient;
  const sourceHash = checksum(input);
  const header = {
    sourceHash,
    recipeVersion: IMAGE_RECIPE_VERSION,
    focalX: point.x,
    focalY: point.y,
  };
  const seen = new Set<string>();
  const outputs = recipes.flatMap((recipe) => {
    const { preset, ratio, format } = recipe;
    const region = cropRegion(width, height, ratio, point);
    const { w, h } = outputSize(region, recipe);
    const identity = `${preset}-${w}x${h}`;
    if (seen.has(identity)) return [];
    seen.add(identity);
    const variant = (sha256: string): ImageVariant => {
      const details: Omit<ImageVariant, "key"> = {
        preset,
        width: w,
        height: h,
        mimeType: `image/${format}`,
        focalX: region.focalX,
        focalY: region.focalY,
        sha256,
      };
      return { ...details, key: variantKey(header, details) };
    };
    return [{ region, format, w, h, variant }];
  });
  return { ...header, outputs };
}

type Plan = NonNullable<Awaited<ReturnType<typeof planImage>>>;

export function matchesPlan(plan: Plan, manifest?: ImageManifest) {
  return (
    manifest &&
    manifest.recipeVersion === plan.recipeVersion &&
    manifest.sourceHash === plan.sourceHash &&
    manifest.focalX === plan.focalX &&
    manifest.focalY === plan.focalY &&
    manifest.variants.length === plan.outputs.length &&
    plan.outputs.every(({ variant }, i) => {
      const actual = manifest.variants[i];
      const expected = variant(actual.sha256);
      return (Object.keys(expected) as (keyof ImageVariant)[]).every(
        (key) => actual[key] === expected[key],
      );
    })
  );
}

export async function encodeImage(
  input: Buffer,
  plan: Plan,
  write: WriteVariant,
): Promise<ImageManifest> {
  const { outputs, ...header } = plan;
  const results = await Promise.allSettled(
    outputs.map(({ region, format, w, h, variant }) =>
      limited(async () => {
        const { left, top, width, height } = region;
        const pipeline = sharp(input)
          .autoOrient()
          .extract({ left, top, width, height })
          .resize(w, h, { fit: "fill" });
        if (format === "jpeg")
          pipeline.flatten({ background: "#fff" }).jpeg({ quality: 85 });
        else if (format === "png") pipeline.png();
        else pipeline.webp({ quality: 80 });
        const data = await pipeline.toBuffer();
        const output = variant(checksum(data));
        await write(output.key, data, output.mimeType, output.sha256);
        return output;
      }),
    ),
  );
  // Wait for all writes before releasing the writer, even when one failed.
  const variants = results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
  return { ...header, variants };
}
