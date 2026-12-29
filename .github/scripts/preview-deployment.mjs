import { execFileSync } from "node:child_process";

const cleanupFiles = new Set([
  ".github/workflows/clean-preview.yml",
  ".github/scripts/clean-preview.mjs",
  ".github/scripts/clean-preview.test.mjs",
  ".github/scripts/preview-deployment.mjs",
]);

export function shouldDeploy(paths) {
  if (!paths.length) return false;
  if (!paths.some((path) => cleanupFiles.has(path))) return true;
  return paths.some(
    (path) =>
      !cleanupFiles.has(path) &&
      path !== ".github/workflows/build.yml" &&
      path !== "CONTRIBUTING.md",
  );
}

if (import.meta.main) {
  const base = process.argv[2];
  if (!/^[a-f0-9]{40}$/.test(base))
    throw new Error("Missing or invalid PR base");
  // A rename must account for both the removed and the added path.
  const diff = execFileSync(
    "git",
    ["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"],
    { encoding: "utf8" },
  );
  console.log(`deploy=${shouldDeploy(diff.split("\0").filter(Boolean))}`);
}
