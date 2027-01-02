import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// This module and both bundled entry points live one level below the package root.
export const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

let cachedVersion: string | undefined;

export function readPackageVersion(): string {
  if (cachedVersion !== undefined) return cachedVersion;
  try {
    const pkgPath = resolve(PROJECT_ROOT, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    cachedVersion = pkg.version?.trim() || "1.0.0";
  } catch {
    cachedVersion = "1.0.0";
  }
  return cachedVersion;
}
