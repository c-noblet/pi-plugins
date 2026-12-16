/**
 * The ghostty backend was removed: rpc is the only backend. A leftover
 * `PI_SUBAGENT_BACKEND` env var or a `"backend"` key in config.json is ignored;
 * `ignoredBackendNotice` returns the one line telling the user so.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "../..", "config.json");

function configHasBackend(configPath: string): boolean {
  if (!existsSync(configPath)) return false;
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return parsed !== null && typeof parsed === "object" && "backend" in parsed;
  } catch {
    return false;
  }
}

export function ignoredBackendNotice(
  env: Record<string, string | undefined> = process.env,
  configPath: string = DEFAULT_CONFIG_PATH,
): string | undefined {
  const source = env.PI_SUBAGENT_BACKEND
    ? "PI_SUBAGENT_BACKEND"
    : configHasBackend(configPath)
      ? 'the "backend" key of config.json'
      : undefined;
  if (!source) return undefined;
  return `interactive-subagents: ghostty support was removed, rpc is the only backend; ${source} is ignored (delete it).`;
}
