import type { Media, Meta } from "@fxmk/payload-types";
import { socialImage } from "./media-image";
import type { MetaDescriptor } from "react-router";

type Environment = {
  mediaPublicBaseUrl: string;
};

type PageMeta = {
  title?: string | null;
  image?: (string | null) | Media;
  description?: string | null;
};

export function getPageMetaDescriptors(
  canonicalUrl: string | undefined,
  pageMeta: PageMeta | undefined,
  siteMeta: Meta,
  environment: Environment,
): MetaDescriptor[] {
  const title = pageMeta?.title ?? "";
  const description = pageMeta?.description ?? "";
  const og = socialImage(
    environment.mediaPublicBaseUrl,
    pageMeta?.image,
    "opengraph",
  );
  const twitter = socialImage(
    environment.mediaPublicBaseUrl,
    pageMeta?.image,
    "twitter",
  );
  return [
    { tagName: "link", rel: "canonical", href: canonicalUrl },
    { title },
    { name: "description", content: description },
    { property: "og:title", content: title },
    { property: "og:description", content: description },
    ...(siteMeta.locale
      ? [{ property: "og:locale", content: siteMeta.locale }]
      : []),
    { property: "og:type", content: "website" },
    ...(siteMeta.siteName
      ? [{ property: "og:site_name", content: siteMeta.siteName }]
      : []),
    {
      property: "og:url",
      content: canonicalUrl,
    },
    ...(og
      ? [
          { property: "og:image", content: og.src },
          { property: "og:image:alt", content: og.alt },
          ...(og.mimeType
            ? [{ property: "og:image:type", content: og.mimeType }]
            : []),
          ...(og.width && og.height
            ? [
                { property: "og:image:width", content: String(og.width) },
                { property: "og:image:height", content: String(og.height) },
              ]
            : []),
        ]
      : []),
    {
      name: "twitter:card",
      content: "summary_large_image",
    },
    {
      name: "twitter:title",
      content: title,
    },
    {
      name: "twitter:description",
      content: description,
    },
    ...(twitter
      ? [
          { name: "twitter:image", content: twitter.src },
          { name: "twitter:image:alt", content: twitter.alt },
        ]
      : []),
  ];
}
