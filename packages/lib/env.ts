/**
 * Shared env loader/helpers for the local extensions (library, NOT an extension entrypoint:
 * pi only loads extensions/*.ts and subdirs with an index.ts; lib/ has neither).
 *
 * Precedence for extension config: real env > ${PI_CODING_AGENT_DIR ?? ~/.pi/agent}/.env > JSON file > defaults.
 * Helpers return undefined when the variable is unset or invalid, so callers fall back to JSON.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Env = Record<string, string | undefined>;

export function envFilePath(env: Env = process.env): string {
  return join(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), ".env");
}

/** Parses KEY=VALUE lines (# comments, optional `export `, single/double quotes). */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) {
      continue;
    }
    const key = m[1];
    if (key === undefined) {
      continue;
    }
    let v = m[2] ?? "";
    const q = v[0];
    if ((q === '"' || q === "'") && v.length >= 2 && v.endsWith(q)) {
      v = v.slice(1, -1);
    } else {
      v = v.replace(/\s+#.*$/, "");
    }
    out[key] = v;
  }
  return out;
}

let loaded = false;

/** Loads the .env file into process.env without overwriting existing vars. Idempotent. */
export function loadEnvFile(env: Env = process.env, force = false): void {
  if (loaded && !force) {
    return;
  }
  if (env === process.env) {
    loaded = true;
  }
  const path = envFilePath(env);
  if (!existsSync(path)) {
    return;
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return;
  }
  for (const [k, v] of Object.entries(parseEnvFile(text))) {
    if (env[k] === undefined) {
      env[k] = v;
    }
  }
}

export function envString(name: string, env: Env = process.env): string | undefined {
  const v = env[name];
  return v === undefined || v.trim() === "" ? undefined : v.trim();
}

export function envBool(name: string, env: Env = process.env): boolean | undefined {
  const v = envString(name, env)?.toLowerCase();
  if (v === undefined) {
    return undefined;
  }
  if (["1", "true", "yes", "on"].includes(v)) {
    return true;
  }
  if (["0", "false", "no", "off"].includes(v)) {
    return false;
  }
  return undefined;
}

export function envNumber(name: string, env: Env = process.env): number | undefined {
  const v = envString(name, env);
  if (v === undefined) {
    return undefined;
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

export function envInt(name: string, env: Env = process.env): number | undefined {
  const n = envNumber(name, env);
  return n !== undefined && Number.isInteger(n) ? n : undefined;
}

/** Comma-separated list; empty items dropped. Undefined when unset or empty. */
export function envList(name: string, env: Env = process.env): string[] | undefined {
  const v = envString(name, env);
  if (v === undefined) {
    return undefined;
  }
  const items = v
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : undefined;
}
