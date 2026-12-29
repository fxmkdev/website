import { originalUrl } from "~/utils/media-image";
import type { Media } from "@fxmk/payload-types";
import { useEnvironment } from "~/utils/environment";

type MediaVideoProps = {
  media: Media | string;
};
export function MediaVideo({ media }: MediaVideoProps) {
  const { mediaPublicBaseUrl } = useEnvironment();

  const src = originalUrl(mediaPublicBaseUrl, media);
  if (!src || typeof media !== "object") return null;
  return (
    <video
      src={src}
      autoPlay
      muted
      loop
      playsInline
      controlsList="nodownload nofullscreen noremoteplayback"
      disablePictureInPicture
      disableRemotePlayback
    >
      {media.alt && <p>{media.alt}</p>}
    </video>
  );
}
