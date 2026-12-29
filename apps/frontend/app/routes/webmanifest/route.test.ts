import { afterEach, expect, test, vi } from "vitest";
import { getMeta } from "~/utils/cms-data.server";
import { base, media, variant } from "../../../tests/media";
import { loader } from "./route";

vi.mock("~/utils/cms-data.server", () => ({ getMeta: vi.fn() }));
afterEach(() => vi.unstubAllEnvs());

test("the web manifest advertises only available exact PNGs", async () => {
  vi.stubEnv("MEDIA_PUBLIC_BASE_URL", base);
  const small = variant("icon", 192, 192, "image/png");
  const large = variant("icon", 512, 512, "image/png");
  const url = new URL("https://example.com/site.webmanifest");
  for (const icons of [[large, small], [small], []]) {
    vi.mocked(getMeta).mockResolvedValue({
      favicon: media(...icons),
    } as Awaited<ReturnType<typeof getMeta>>);
    const response = await loader({
      request: new Request(url),
      url,
    } as Parameters<typeof loader>[0]);
    expect((await response.json()).icons).toEqual(
      [small, large]
        .filter((v) => icons.includes(v))
        .map((v) => ({
          src: base + "/" + v.key,
          sizes: `${v.width}x${v.height}`,
          type: "image/png",
          purpose: "maskable",
        })),
    );
  }
});
