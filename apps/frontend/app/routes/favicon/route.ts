import { redirect } from "react-router";
import { getMeta } from "~/utils/cms-data.server";
import { originalUrl } from "~/utils/media-image";
import type { Route } from "../../+types/root";
import { getEnvironment } from "~/utils/environment.server";

export async function loader({ request, url }: Route.LoaderArgs) {
  const meta = await getMeta();
  const environment = getEnvironment(request, url);

  const href = originalUrl(environment.mediaPublicBaseUrl, meta.faviconIco);
  return href ? redirect(href) : new Response(null, { status: 404 });
}
