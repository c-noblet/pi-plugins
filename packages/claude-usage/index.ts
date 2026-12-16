import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CACHE_DIR = join(homedir(), ".cache", "pi");
const CACHE_PATH = join(CACHE_DIR, "claude-usage.json");
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes
const CREDENTIALS_PATH = join(homedir(), ".claude", ".credentials.json");
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

interface UsageLimit {
  kind: string;
  percent: number;
  resets_at: string | null;
  scope?: { model?: { display_name?: string | null } | null } | null;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
  }
}

function formatReset(resetsAt: string | null): string {
  if (!resetsAt) {
    return "";
  }
  const ms = new Date(resetsAt).getTime() - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) {
    return "";
  }
  const totalMinutes = Math.round(ms / 60_000);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return h > 0 ? `${h}h${m.toString().padStart(2, "0")}` : `${m}m`;
}

function severityColor(percent: number): "success" | "warning" | "error" {
  if (percent >= 90) {
    return "error";
  }
  if (percent >= 70) {
    return "warning";
  }
  return "success";
}

interface CachedUsage {
  limits: UsageLimit[];
  fetchedAt: number;
}

async function readCache(): Promise<UsageLimit[]> {
  const fresh = await readFreshCache();
  return fresh?.limits ?? [];
}

/** Like readCache, but reports the entry only when still within CACHE_TTL. */
async function readFreshCache(): Promise<CachedUsage | undefined> {
  try {
    const data = await readFile(CACHE_PATH, "utf8");
    const cached: CachedUsage = JSON.parse(data);
    if (Date.now() - cached.fetchedAt < CACHE_TTL) {
      return cached;
    }
  } catch {
    // cache miss or stale
  }
  return undefined;
}

async function writeCache(limits: UsageLimit[]): Promise<void> {
  try {
    await mkdir(CACHE_DIR, { recursive: true });
    await writeFile(CACHE_PATH, JSON.stringify({ limits, fetchedAt: Date.now() }));
  } catch {
    // best-effort cache write
  }
}

async function fetchUsageLimits(): Promise<UsageLimit[]> {
  // Standalone extension files (not packages under `npm/`) have no node_modules
  // of their own, so this reads the credentials file directly rather than
  // depending on @cgaravitoq/claude-code-core, which only resolves for files
  // loaded as part of a package with that dependency declared.
  let raw: string;
  try {
    raw = await readFile(CREDENTIALS_PATH, "utf8");
  } catch {
    throw new UsageError("credentials file missing");
  }
  // biome-ignore lint: credentials shape is untyped JSON from disk
  let oauth: any;
  try {
    oauth = JSON.parse(raw)?.claudeAiOauth;
  } catch {
    throw new UsageError("credentials file is corrupt");
  }
  const token: unknown = oauth?.accessToken;
  if (typeof token !== "string" || token.length === 0) {
    throw new UsageError("no access token");
  }
  if (typeof oauth?.expiresAt === "number" && oauth.expiresAt <= Date.now()) {
    throw new UsageError("token expired, run claude to refresh");
  }

  let response: Response;
  try {
    response = await fetch(USAGE_URL, {
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    const reason = error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network error";
    throw new UsageError(reason);
  }
  if (response.status === 401) {
    throw new UsageError("token rejected (401), run claude to refresh");
  }
  if (response.status === 429) {
    throw new UsageError("rate limited (429)");
  }
  if (!response.ok) {
    throw new UsageError(`HTTP ${response.status}`);
  }
  const body: any = await response.json();
  const limits: UsageLimit[] = Array.isArray(body?.limits) ? body.limits : [];
  void writeCache(limits);
  return limits;
}

export default function (pi: ExtensionAPI) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let token = 0; // in-flight guard against race between concurrent updates

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) {
      return;
    }

    const render = (limits: UsageLimit[]): string | undefined => {
      const parts: string[] = [];
      for (const limit of limits) {
        if (typeof limit.percent !== "number") {
          continue;
        }
        let label: string | undefined;
        if (limit.kind === "session") {
          label = "5h";
        } else if (limit.kind === "weekly_all") {
          label = "Weekly";
        } else if (limit.kind === "weekly_scoped") {
          label = limit.scope?.model?.display_name ?? "Weekly*";
        }
        if (!label) {
          continue;
        }
        const pct = ctx.ui.theme.fg(severityColor(limit.percent), `${limit.percent}%`);
        const reset = formatReset(limit.resets_at);
        const suffix = reset ? ctx.ui.theme.fg("dim", ` (~${reset})`) : "";
        parts.push(`${label}: ${pct}${suffix}`);
      }
      if (parts.length === 0) {
        return undefined;
      }
      return parts.join(ctx.ui.theme.fg("dim", " │ "));
    };

    const update = async () => {
      const t = ++token;
      try {
        const limits = await fetchUsageLimits();
        if (token !== t) {
          return;
        } // stale — newer update already running
        const text = render(limits);
        if (text) {
          ctx.ui.setStatus("claude-usage", text);
        }
        await writeCache(limits);
      } catch {
        // fetch failed; fall back to cached value
        const cached = await readCache();
        if (token !== t) {
          return;
        }
        if (cached.length > 0) {
          const text = render(cached);
          if (text) {
            ctx.ui.setStatus("claude-usage", text);
          }
        }
      }
    };

    // Cache-first startup: render a still-fresh cached value immediately and skip
    // the network call entirely, instead of always refetching on every launch.
    void (async () => {
      const fresh = await readFreshCache();
      if (fresh) {
        const text = render(fresh.limits);
        if (text) {
          ctx.ui.setStatus("claude-usage", text);
        }
        return;
      }
      await update();
    })();
    timer = setInterval(() => void update(), 300_000);
  });

  pi.on("session_shutdown", () => {
    if (timer) {
      clearInterval(timer);
    }
    timer = undefined;
  });
}
