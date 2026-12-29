import { getRequestUrl } from "./routing";

export function getEnvironment(request: Request, url: URL) {
  const base = process.env.MEDIA_PUBLIC_BASE_URL;
  if (!base) throw new Error("Missing MEDIA_PUBLIC_BASE_URL");
  const publicUrl = new URL(base);
  if (
    (publicUrl.protocol !== "https:" &&
      !(
        publicUrl.protocol === "http:" &&
        ["localhost", "127.0.0.1"].includes(publicUrl.hostname)
      )) ||
    (base !== publicUrl.origin && base !== publicUrl.origin + "/")
  )
    throw new Error("Invalid MEDIA_PUBLIC_BASE_URL origin");
  return {
    payloadCmsBaseUrl: process.env.PAYLOAD_CMS_BASE_URL as string,
    mediaPublicBaseUrl: publicUrl.origin,
    analyticsDomain: process.env.ANALYTICS_DOMAIN as string | undefined,
    livePreviewDocument:
      getRequestUrl(request, url).searchParams.get("livePreviewDocument") ||
      undefined,
  };
}
