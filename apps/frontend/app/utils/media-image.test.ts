import { expect, test } from "vitest";
import type { Meta } from "@fxmk/payload-types";
import { base, media, variant } from "../../tests/media";
import { iconUrl, imageSources, originalUrl, socialImage } from "./media-image";
import { getPageMetaDescriptors } from "./page-meta";

test.each(["square", "column", "natural"] as const)(
  "selects sorted %s WebPs at actual widths with post-crop focus",
  (preset) => {
    const small = variant(preset, 96, 96);
    const large = variant(preset, 243, 243);
    const image = media(
      large,
      variant("icon", 96, 96, "image/png"),
      small,
      variant(preset, 512, 512, "image/jpeg"),
    );
    expect(imageSources(base, image, preset, 320)).toEqual({
      src: base + "/" + large.key,
      srcSet: `${base}/${small.key} 96w, ${base}/${large.key} 243w`,
      width: 243,
      height: 243,
      objectPosition: "0% 60%",
    });
  },
);

test("missing, incomplete and malformed manifests use versioned originals with the saved focal point", () => {
  const invalid = { ...variant("square", 320, 320), key: "../elsewhere" };
  for (const image of [
    media(),
    media(invalid),
    media(variant("natural", 192, 144)),
  ]) {
    expect(imageSources(base, image, "square")).toMatchObject({
      src: base + "/nested/path/cover%20%231.png?v=2026-02-01",
      srcSet: undefined,
      width: 800,
      height: 600,
      objectPosition: "0% 80%",
    });
    expect(socialImage(base, image, "opengraph")).toMatchObject({
      src: originalUrl(base, image),
      mimeType: "image/png",
      width: 800,
      height: 600,
    });
  }
});

test("original SVG, ICO and video use encoded object keys and unresolved relations are omitted", () => {
  for (const filename of ["icon.svg", "favicon.ico", "clip.mp4"]) {
    expect(originalUrl(base + "/", { ...media(), filename })).toBe(
      `${base}/nested/path/${filename}?v=2026-02-01`,
    );
  }
  expect(originalUrl(base, "id")).toBeUndefined();
  expect(imageSources(base, { ...media(), filename: null })).toBeUndefined();
  expect(socialImage(base, null, "twitter")).toBeUndefined();
  expect(socialImage(base, "id", "opengraph")).toBeUndefined();
});

test("only exact PNG icons are advertised", () => {
  const png = variant("icon", 192, 192, "image/png");
  const image = media(
    png,
    variant("icon", 512, 500, "image/png"),
    variant("icon", 180, 180),
  );
  expect(iconUrl(base, image, 192)).toBe(base + "/" + png.key);
  expect(iconUrl(base, image, 512)).toBeUndefined();
  expect(iconUrl(base, image, 180)).toBeUndefined();
  const exact = { ...media(), width: 96, height: 96 };
  expect(iconUrl(base, exact, 96)).toBe(originalUrl(base, exact));
});

test("social tags describe the selected JPEG and use distinct Twitter and Open Graph crops", () => {
  const og = variant("opengraph", 800, 420, "image/jpeg");
  const twitter = variant("twitter", 800, 400, "image/jpeg");
  const image = media(og, twitter);
  const tags = getPageMetaDescriptors(undefined, { image }, {} as Meta, {
    mediaPublicBaseUrl: base,
  });
  expect(tags).toEqual(
    expect.arrayContaining([
      { property: "og:image", content: base + "/" + og.key },
      { property: "og:image:type", content: "image/jpeg" },
      { property: "og:image:width", content: "800" },
      { property: "og:image:height", content: "420" },
      { name: "twitter:image", content: base + "/" + twitter.key },
    ]),
  );
});

test("stale focal crops fall back to the original until the new manifest arrives", () => {
  const image = {
    ...media(
      variant("square", 320, 320),
      variant("opengraph", 800, 420, "image/jpeg"),
    ),
    focalX: 100,
  };
  expect(imageSources(base, image, "square")).toMatchObject({
    src: originalUrl(base, image),
    srcSet: undefined,
    objectPosition: "100% 80%",
  });
  expect(socialImage(base, image, "opengraph")?.src).toBe(
    originalUrl(base, image),
  );
});

test("a partial record still delivers the known social JPEG without guessing original metadata", () => {
  const og = variant("opengraph", 800, 420, "image/jpeg");
  const image = { ...media(og), mimeType: null };
  expect(socialImage(base, image, "opengraph")).toMatchObject({
    src: base + "/" + og.key,
    mimeType: "image/jpeg",
  });
  expect(socialImage(base, image, "twitter")).toBeUndefined();
});

test("duplicate manifest entries do not create duplicate width descriptors", () => {
  const small = variant("natural", 96, 72);
  expect(imageSources(base, media(small, small))?.srcSet).toBe(
    base + "/" + small.key + " 96w",
  );
});
