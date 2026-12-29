export function mediaPublicOrigin(
  base: string | undefined,
  { allowLocalHttp = false } = {},
) {
  if (!base) throw new Error("Missing MEDIA_PUBLIC_BASE_URL");
  const url = URL.parse(base);
  const local =
    allowLocalHttp &&
    url?.protocol === "http:" &&
    ["localhost", "127.0.0.1"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !local) ||
    (base !== url.origin && base !== url.origin + "/")
  )
    throw new Error("Invalid MEDIA_PUBLIC_BASE_URL origin");
  return url.origin;
}
