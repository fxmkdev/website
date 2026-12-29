import { spawnSync } from "node:child_process";
import { expect, test } from "vitest";
import { mediaPublicOrigin } from "./media-origin.server";

const origin = "https://media.example.test";

function preflight(value?: string) {
  return spawnSync(
    process.execPath,
    ["../../.github/scripts/check-media-origin.mjs"],
    {
      env: { NODE_ENV: "test", MEDIA_PUBLIC_BASE_URL: value },
      encoding: "utf8",
    },
  );
}

test.each([origin, origin + "/"])(
  "deployment accepts the frontend origin %s",
  (value) => {
    expect(preflight(value).status).toBe(0);
    expect(mediaPublicOrigin(value)).toBe(origin);
  },
);

test.each([
  undefined,
  "",
  "not a URL",
  "http://media.example.test",
  "https://user:password@media.example.test",
  origin + "/bucket",
  origin + "/bucket/..",
  origin + "?token=secret",
  origin + "#fragment",
])("deployment and runtime reject invalid media origin %s", (value) => {
  const result = preflight(value);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("MEDIA_PUBLIC_BASE_URL");
  expect(result.stderr).not.toMatch(/password|token=secret/);
  expect(() => mediaPublicOrigin(value, { allowLocalHttp: true })).toThrow(
    /MEDIA_PUBLIC_BASE_URL/,
  );
});

test.each(["http://localhost:9000", "http://127.0.0.1:9000"])(
  "deployment requires HTTPS even for local development origins %s",
  (value) => {
    expect(preflight(value).status).toBe(1);
    expect(mediaPublicOrigin(value, { allowLocalHttp: true })).toBe(value);
  },
);
