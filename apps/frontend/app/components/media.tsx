import type { Media } from "@fxmk/payload-types";
import { MediaImage } from "./media-image";
import { MediaVideo } from "./media-video";

type MediaProps = {
  media: Media | string;
};

export function Media({ media }: MediaProps) {
  if (!media || typeof media !== "object") return null;

  if (media.mimeType?.startsWith("image/")) {
    return <MediaImage media={media} sizes="(min-width: 672px) 42rem, 100vw" />;
  } else if (media.mimeType?.startsWith("video/")) {
    return <MediaVideo media={media} />;
  }

  console.warn("Unsupported media type", media.mimeType);
  return null;
}
