import { mediaPublicOrigin } from "./media-origin.server";
import { getRequestUrl } from "./routing";

export function getEnvironment(request: Request, url: URL) {
  return {
    payloadCmsBaseUrl: process.env.PAYLOAD_CMS_BASE_URL as string,
    mediaPublicBaseUrl: mediaPublicOrigin(process.env.MEDIA_PUBLIC_BASE_URL, {
      allowLocalHttp: true,
    }),
    analyticsDomain: process.env.ANALYTICS_DOMAIN as string | undefined,
    livePreviewDocument:
      getRequestUrl(request, url).searchParams.get("livePreviewDocument") ||
      undefined,
  };
}
