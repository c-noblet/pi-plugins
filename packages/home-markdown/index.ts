import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { getMarkdownTheme, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
/**
 * Home markdown: renders a Markdown file as the pi startup header ("homepage"),
 * styled with pi's active markdown theme.
 *
 *   /home-md                 show status + usage
 *   /home-md set <path|url>  choose the markdown file (~, relative paths, or http(s) URL)
 *   /home-md on | off        show markdown / restore built-in header
 *   /home-md reload          re-read the file from disk
 *   /home-md edit            (re)open path prompt
 *
 * Config: ~/.pi/agent/home-markdown.json  { "path": string, "enabled": boolean }
 * Env overrides (win over the file; also via ~/.pi/agent/.env): PI_HOME_MD_PATH, PI_HOME_MD_ENABLED.
 * /home-md set|on|off still saves to the JSON file only.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { envBool, envString, loadEnvFile } from "../lib/env.ts";

interface Config {
  path: string;
  enabled: boolean;
}

const CONFIG_PATH = join(homedir(), ".pi", "agent", "home-markdown.json");

function loadFileConfig(): Config {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    return { path: typeof raw.path === "string" ? raw.path : "", enabled: raw.enabled !== false };
  } catch {
    return { path: "", enabled: true };
  }
}

function envOverrides(): { path?: string; enabled?: boolean } {
  return { path: envString("PI_HOME_MD_PATH"), enabled: envBool("PI_HOME_MD_ENABLED") };
}

function overrideNote(): string {
  const env = envOverrides();
  const names = [env.path !== undefined && "PI_HOME_MD_PATH", env.enabled !== undefined && "PI_HOME_MD_ENABLED"].filter(
    Boolean,
  );
  return names.length ? `Env overrides the file: ${names.join(", ")}\n` : "";
}

/** Effective config: JSON file, overridden by env. */
function loadConfig(): Config {
  loadEnvFile();
  const file = loadFileConfig();
  const env = envOverrides();
  return { path: env.path ?? file.path, enabled: env.enabled ?? file.enabled };
}

function saveConfig(cfg: Config): void {
  mkdirSync(dirname(CONFIG_PATH), { recursive: true });
  writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`);
}

/**
 * Quiet startup is derived at runtime (nothing is written to settings.json):
 * while a readable markdown file is configured and enabled, SettingsManager reports
 * quietStartup="header" (unless the user set it to true themselves); otherwise the
 * user's own setting is returned untouched.
 */
const QUIET_KEY = Symbol.for("home-markdown.quiet");
const quietState: { active: boolean } = ((globalThis as any)[QUIET_KEY] ??= { active: false });

function patchQuietStartup(): void {
  const proto = SettingsManager.prototype as any;
  if (proto.__homeMdPatched) {
    return;
  }
  const original = proto.getQuietStartup;
  proto.getQuietStartup = function (this: unknown) {
    const value = original.call(this);
    return quietState.active && value === false ? "header" : value;
  };
  proto.__homeMdPatched = true;
}

function syncQuietStartup(active: boolean): void {
  quietState.active = active;
}

function isUrl(p: string): boolean {
  return /^https?:\/\//i.test(p.trim());
}

/** GitHub blob URLs -> raw content URLs, so pasting a browser link works. */
function normalizeUrl(u: string): string {
  const m = u.trim().match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/i);
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}` : u.trim();
}

async function fetchMarkdown(url: string): Promise<string> {
  const res = await fetch(normalizeUrl(url), { signal: AbortSignal.timeout(5000), redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  return await res.text();
}

function resolvePath(p: string, cwd: string): string {
  if (p === "~") {
    return homedir();
  }
  if (p.startsWith("~/")) {
    return join(homedir(), p.slice(2));
  }
  return isAbsolute(p) ? p : resolve(cwd, p);
}

export default function (pi: ExtensionAPI) {
  let cfg = loadConfig();
  patchQuietStartup();
  // Decide before the startup listing renders (session_start may be too late).
  try {
    syncQuietStartup(
      cfg.enabled && !!cfg.path && (isUrl(cfg.path) || existsSync(resolvePath(cfg.path, process.cwd()))),
    );
  } catch {
    syncQuietStartup(false);
  }

  async function apply(ctx: ExtensionContext): Promise<string> {
    if (ctx.mode !== "tui") {
      return "";
    }
    if (!cfg.enabled || !cfg.path) {
      syncQuietStartup(false);
      ctx.ui.setHeader(undefined);
      return cfg.enabled ? "No file set. Use /home-md set <path>." : "Disabled; built-in header restored.";
    }
    const url = isUrl(cfg.path);
    const file = url ? normalizeUrl(cfg.path) : resolvePath(cfg.path, ctx.cwd);
    let text: string;
    try {
      text = url ? await fetchMarkdown(cfg.path) : readFileSync(file, "utf8");
    } catch (e) {
      syncQuietStartup(false);
      ctx.ui.setHeader(undefined);
      return `Cannot ${url ? "fetch" : "read"} ${file}: ${(e as Error).message}`;
    }
    syncQuietStartup(true);
    ctx.ui.setHeader((_tui, _theme) => {
      // Markdown component picks up the active theme via getMarkdownTheme()
      const md = new Markdown(text, 1, 1, getMarkdownTheme());
      return {
        render: (width: number) => md.render(width),
        invalidate: () => md.invalidate(),
      };
    });
    return `Rendering ${file}`;
  }

  pi.on("session_start", async (_event, ctx) => {
    cfg = loadConfig();
    await apply(ctx);
  });

  pi.registerCommand("home-md", {
    description: "Configure the markdown file shown on the pi homepage (set <path> | on | off | reload)",
    getArgumentCompletions: (prefix: string) => {
      const opts = ["set", "on", "off", "reload", "status"];
      const items = opts.filter((o) => o.startsWith(prefix)).map((o) => ({ value: o, label: o }));
      return items.length ? items : null;
    },
    handler: async (args, ctx) => {
      const [sub = "status", ...rest] = args.trim().split(/\s+/).filter(Boolean);
      const arg = rest.join(" ");
      switch (sub) {
        case "set": {
          let p = arg;
          if (!p) {
            p = (await ctx.ui.input("Markdown file path or URL", cfg.path || "~/HOME.md")) ?? "";
          }
          if (!p.trim()) {
            return ctx.ui.notify("No path given", "warning");
          }
          if (!isUrl(p) && !existsSync(resolvePath(p.trim(), ctx.cwd))) {
            return ctx.ui.notify(`File not found: ${resolvePath(p.trim(), ctx.cwd)}`, "error");
          }
          saveConfig({ path: p.trim(), enabled: true });
          cfg = loadConfig();
          return ctx.ui.notify(await apply(ctx), "info");
        }
        case "on":
          saveConfig({ ...loadFileConfig(), enabled: true });
          cfg = loadConfig();
          return ctx.ui.notify(await apply(ctx), "info");
        case "off":
          saveConfig({ ...loadFileConfig(), enabled: false });
          cfg = loadConfig();
          return ctx.ui.notify(await apply(ctx), "info");
        case "reload":
          cfg = loadConfig();
          return ctx.ui.notify(await apply(ctx), "info");
        case "status":
          return ctx.ui.notify(
            `home-md: ${cfg.enabled ? "on" : "off"}, path: ${cfg.path || "(unset)"}\n` +
              overrideNote() +
              "Usage: /home-md set <path> | on | off | reload",
            "info",
          );
        default:
          return ctx.ui.notify("Usage: /home-md set <path> | on | off | reload | status", "warning");
      }
    },
  });
}
