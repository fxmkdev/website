import { getMeta } from "~/utils/cms-data.server";
import { getEnvironment } from "~/utils/environment.server";
import type { Route } from "./+types/route";
import { iconUrl } from "~/utils/media-image";

export async function loader({ request, url }: Route.LoaderArgs) {
  const meta = await getMeta();

  const environment = getEnvironment(request, url);
  return Response.json({
    ...(meta.siteName
      ? {
          name: meta.siteName,
          short_name: meta.siteName,
        }
      : {}),
    icons: ([192, 512] as const).flatMap((size) => {
      const src = iconUrl(environment.mediaPublicBaseUrl, meta.favicon, size);
      return src
        ? [
            {
              src,
              sizes: `${size}x${size}`,
              type: "image/png",
              purpose: "maskable",
            },
          ]
        : [];
    }),
    ...(meta.themeColor ? { theme_color: meta.themeColor } : {}),
    ...(meta.backgroundColor ? { background_color: meta.backgroundColor } : {}),
    display: "browser",
  });
}
