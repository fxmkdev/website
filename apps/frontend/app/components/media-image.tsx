import type { Media } from "@fxmk/payload-types";
import { useEnvironment } from "~/utils/environment";
import { imageSources, type ImagePreset } from "~/utils/media-image";

type MediaImageProps = {
  media: Media | string;
  preset?: ImagePreset;
  preferredWidth?: number;
} & Omit<React.ComponentProps<"img">, "alt" | "src" | "srcSet">;

export function MediaImage({
  media,
  preset,
  preferredWidth,
  style,
  ...props
}: MediaImageProps) {
  const { mediaPublicBaseUrl } = useEnvironment();
  if (!media || typeof media !== "object") return null;
  const sources = imageSources(
    mediaPublicBaseUrl,
    media,
    preset,
    preferredWidth,
  );
  if (!sources) return null;
  const { objectPosition, ...image } = sources;
  return (
    <img
      {...image}
      alt={media.alt ?? undefined}
      style={{ objectPosition, ...style }}
      {...props}
    />
  );
}
