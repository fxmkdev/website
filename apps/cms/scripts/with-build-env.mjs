import { spawnSync } from "node:child_process";

// Payload loads its storage adapter even when only generating types or building.
const result = spawnSync(process.argv[2], process.argv.slice(3), {
  stdio: "inherit",
  env: {
    ...process.env,
    NODE_OPTIONS: "--no-deprecation",
    MEDIA_STORAGE_PROVIDER: "tigris",
    MEDIA_STORAGE_ENDPOINT: "https://t3.storage.dev",
    MEDIA_STORAGE_REGION: "auto",
    MEDIA_STORAGE_BUCKET: "build-only",
    MEDIA_STORAGE_ACCESS_KEY_ID: "build-only",
    MEDIA_STORAGE_SECRET_ACCESS_KEY: "build-only",
    MEDIA_PUBLIC_BASE_URL: "https://build-only.invalid",
  },
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
