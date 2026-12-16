/**
 * Proxy tools: `ask_user_question` and `review_findings` need a real TUI
 * (`ctx.ui.custom()`), which an rpc child does not have. The child registers
 * tools of the same names; calling one sends the call upward as an `editor`
 * dialog whose `prefill` carries a JSON envelope. The top-level coordinator
 * recognises the envelope, runs the real tool in its own TUI through
 * `ctx.executeTool()` and answers with the tool result as JSON.
 *
 * The envelope rides in `prefill`, which every hop forwards unchanged, so
 * nested chains need no special casing.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DialogRequest } from "./rpc.ts";

export type ProxyToolName = string;

/**
 * Tools a child may call that are forwarded to the coordinator, with the extension
 * file that registers the real tool (absolute, or relative to the agent dir).
 * Extend with config.json `"proxyTools": { "my_tool": "extensions/my-tool/index.ts" }`.
 */
export const DEFAULT_PROXY_TOOLS: Readonly<Record<string, string>> = {
  ask_user_question: "npm/node_modules/@juicesharp/rpiv-ask-user-question/index.ts",
  review_findings: "extensions/review-findings/index.ts",
};

const registry = new Map<string, string>(Object.entries(DEFAULT_PROXY_TOOLS));
const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "../..", "config.json");

/** Add the tools named in config.json `proxyTools` (name to extension file). Bad entries are ignored. */
export function configureProxyTools(configPath: string = CONFIG_PATH): void {
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { proxyTools?: unknown };
    const extra = parsed.proxyTools;
    if (extra === null || typeof extra !== "object" || Array.isArray(extra)) return;
    for (const [name, path] of Object.entries(extra)) {
      if (/^[A-Za-z0-9_-]+$/.test(name) && typeof path === "string" && path.trim()) registry.set(name, path.trim());
    }
  } catch {
    // no config file: defaults only
  }
}

export function proxyToolNames(): string[] {
  return [...registry.keys()];
}

/** The extension file that registers the real tool `name`, or undefined when it is not a proxy tool. */
export function proxyEntryPath(name: string, agentDir: string): string | undefined {
  const path = registry.get(name);
  if (!path) return undefined;
  return isAbsolute(path) ? path : resolve(agentDir, path);
}

/** Parent to child: which proxy tools the child must register (comma separated). */
export const PROXY_ENV_VAR = "PI_SUBAGENT_PROXY_TOOLS";

/** Marker key inside the envelope. */
const ENVELOPE_KEY = "piProxyTool";
const ENVELOPE_VERSION = 1;

/** What the child's tool returns when the developer declined (or nobody can answer). */
export const PROXY_DECLINED_TEXT =
  "The developer declined to answer. Continue without this input, or state what you assumed.";

export interface ProxyRequest {
  tool: ProxyToolName;
  params: unknown;
}

export function isProxyToolName(name: string): boolean {
  return registry.has(name);
}

/** The proxy tools to give a child, from its tool allowlist (null = unrestricted: none, the real ones load). */
export function proxyToolsFor(allowlist: string | null | undefined): ProxyToolName[] {
  if (!allowlist) return [];
  return allowlist.split(",").map((tool) => tool.trim()).filter(isProxyToolName);
}

/** In a child: the names the coordinator sent. The coordinator already filtered them against its registry. */
export function parseProxyEnv(value: string | undefined): ProxyToolName[] {
  return (value ?? "").split(",").map((tool) => tool.trim()).filter(Boolean);
}

/** The `editor` dialog arguments for a proxied call. Params are carried unmodified. */
export function encodeProxyRequest(tool: ProxyToolName, params: unknown): { title: string; prefill: string } {
  return {
    title: `${tool} (asked by a subagent)`,
    prefill: JSON.stringify({ [ENVELOPE_KEY]: ENVELOPE_VERSION, tool, params }),
  };
}

export function parseProxyRequest(dialog: Pick<DialogRequest, "method" | "prefill">): ProxyRequest | undefined {
  if (dialog.method !== "editor" || !dialog.prefill?.startsWith(`{"${ENVELOPE_KEY}"`)) return undefined;
  try {
    const parsed = JSON.parse(dialog.prefill) as Record<string, unknown>;
    const tool = parsed.tool;
    if (parsed[ENVELOPE_KEY] !== ENVELOPE_VERSION || typeof tool !== "string" || !isProxyToolName(tool)) return undefined;
    return { tool, params: parsed.params };
  } catch {
    return undefined;
  }
}

export interface ProxyResult {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
  isError?: boolean;
}

/** The answer text the parent sends back for a finished proxied call. */
export function encodeProxyResult(result: ProxyResult): string {
  return JSON.stringify({ content: result.content, details: result.details, isError: result.isError === true });
}

export function decodeProxyResult(value: string): ProxyResult {
  try {
    const parsed = JSON.parse(value) as Partial<ProxyResult>;
    if (Array.isArray(parsed.content)) {
      return { content: parsed.content, details: parsed.details, isError: parsed.isError === true };
    }
  } catch {
    // fall through: not our JSON, hand the text over as is
  }
  return { content: [{ type: "text", text: value }] };
}

/**
 * True when the human closed the real tool's UI without answering (Esc): the tools'
 * own convention is `details.cancelled === true` or `details.status === "cancelled"`.
 * The question then stays pending instead of reaching the child as an answer.
 */
export function isCancelledResult(details: unknown): boolean {
  if (details === null || typeof details !== "object") return false;
  const record = details as Record<string, unknown>;
  return record.cancelled === true || record.status === "cancelled";
}

const SUMMARY_KEYS = ["question", "title"] as const;
const SUMMARY_MAX_ITEMS = 3;

/** Leading `question`/`title` strings of the params (top level, or the items of the first array): what the call is about. */
function labelsOf(params: unknown): string[] {
  if (params === null || typeof params !== "object") return [];
  const record = params as Record<string, unknown>;
  const records: Array<Record<string, unknown>> = [record];
  const list = Object.values(record).find(Array.isArray) as unknown[] | undefined;
  for (const item of list ?? []) if (item !== null && typeof item === "object") records.push(item as Record<string, unknown>);
  const out: string[] = [];
  for (const item of records) {
    const key = SUMMARY_KEYS.find((candidate) => typeof item[candidate] === "string" && (item[candidate] as string).trim());
    if (key) out.push(String(item[key]));
  }
  return out;
}

/** Short, human-readable summary for the badge, the widget and /parked. */
export function summarizeProxy(request: ProxyRequest): string {
  const labels = labelsOf(request.params).slice(0, SUMMARY_MAX_ITEMS);
  return labels.length > 0 ? `${request.tool}: ${labels.join(" | ")}` : request.tool;
}
