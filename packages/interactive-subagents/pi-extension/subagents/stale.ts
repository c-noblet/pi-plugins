/**
 * Stale-extension alert. pi loads an extension once per process: after an install or /pull
 * replaced the files, a running session keeps the old code (children pick up the new files,
 * which then disagree with their coordinator). The stamp is the package.json version plus the
 * newest mtime of pi-extension/subagents/*.ts; comparing it with the one taken at load tells
 * whether the files on disk changed since this session started.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON = join(SOURCE_DIR, "../..", "package.json");
export const STALE_MESSAGE = "installed interactive-subagents changed since this session started: restart pi to load it";
/** The widget re-checks at most this often; a spawn always checks. */
export const STALE_WIDGET_INTERVAL_MS = 5 * 60 * 1000;

function readVersion(packageJson: string): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJson, "utf8"));
    const version = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>).version : undefined;
    return typeof version === "string" ? version : "?";
  } catch {
    return "?";
  }
}

/** `version@newest-mtime-ms` of the extension's own source files. Never throws. */
export function computeStamp(sourceDir: string = SOURCE_DIR, packageJson: string = PACKAGE_JSON): string {
  let newest = 0;
  try {
    for (const name of readdirSync(sourceDir)) {
      if (!name.endsWith(".ts")) continue;
      newest = Math.max(newest, Math.floor(statSync(join(sourceDir, name)).mtimeMs));
    }
  } catch {
    // unreadable directory: the stamp stays 0 and reads as unchanged only if it was 0 at load too
  }
  return `${readVersion(packageJson)}@${newest}`;
}

export interface StaleWatch {
  readonly baseline: string;
  /** The warning when the files changed since load, else undefined. `throttleMs` skips the disk check when the last one is newer. */
  check(throttleMs?: number): string | undefined;
}

export function createStaleWatch(
  stamp: () => string = computeStamp,
  now: () => number = Date.now,
): StaleWatch {
  const baseline = stamp();
  let lastCheck = Number.NEGATIVE_INFINITY;
  let lastResult: string | undefined;
  return {
    baseline,
    check(throttleMs = 0) {
      if (throttleMs > 0 && now() - lastCheck < throttleMs) return lastResult;
      lastCheck = now();
      const current = stamp();
      lastResult = current === baseline ? undefined : `${STALE_MESSAGE} (loaded ${baseline}, on disk ${current})`;
      return lastResult;
    },
  };
}
