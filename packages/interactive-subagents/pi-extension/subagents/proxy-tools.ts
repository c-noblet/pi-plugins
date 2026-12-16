/**
 * Child side of the proxy tools (see proxy.ts).
 *
 * The child still loads the real extension of `ask_user_question` /
 * `review_findings` through pi's own loader, so pi resolves its TypeScript and
 * dependencies. At `session_start`, once every extension is loaded, we read the
 * tool's description, guidelines and parameter schema from `pi.getAllTools()`
 * and register a tool of the same name over it whose `execute` sends the call
 * to the parent instead of drawing a UI. The real `execute` never runs.
 *
 * (Importing the packages' TypeScript ourselves does not work: Node refuses
 * type stripping under node_modules, and the installed review-findings has no
 * `typebox` to resolve. Reading the registry avoids both.)
 *
 * When a requested tool is not found, one warning goes to stderr (the child's
 * log) and to the parent, and a stub with that name tells the model plainly
 * that the tool is unavailable.
 */
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { PROXY_DECLINED_TEXT, decodeProxyResult, encodeProxyRequest, type ProxyToolName } from "./proxy.ts";

export const PROXY_UNAVAILABLE_TEXT = (tool: string) =>
  `${tool} is not available in this session: its extension did not load. Continue without it; ask your orchestrator with ask_user_question if you need a decision.`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/**
 * The real tools undo JSON-in-a-string arguments some models emit
 * (`questions` / `findings` as a string, or its items). The registry does not
 * expose their `prepareArguments`, so the same repair is done here.
 */
export function prepareProxyArguments(args: unknown): unknown {
  if (!isRecord(args)) return args;
  const out: Record<string, unknown> = { ...args };
  for (const key of ["questions", "findings"]) {
    const list = parseJson(out[key]);
    if (!Array.isArray(list)) continue;
    out[key] = list.map((item) => {
      const entry = parseJson(item);
      if (!isRecord(entry)) return entry;
      const options = parseJson(entry.options);
      return Array.isArray(options) ? { ...entry, options: options.map(parseJson) } : entry;
    });
  }
  return out;
}

/**
 * The one diagnostic line a child logs at `session_start`. Names only.
 * `rawEnv` is the untouched PI_SUBAGENT_PROXY_TOOLS: `undefined` means the
 * coordinator did not send it, i.e. it runs an older interactive-subagents
 * than this child (pi loads extensions once per process; /pull replaces the
 * files but a running coordinator keeps the old code until it restarts).
 */
export function describeProxyState(
  registered: string[],
  active: string[],
  missing: string[],
  rawEnv: string | undefined,
): string {
  const base = `proxy tools registered: [${registered.join(", ")}] / active: [${active.join(", ")}] / missing: [${missing.join(", ")}] (PI_SUBAGENT_PROXY_TOOLS=${rawEnv === undefined ? "unset" : JSON.stringify(rawEnv)})`;
  return rawEnv === undefined
    ? `${base}. The coordinator did not send it: it runs an older interactive-subagents than this child. Restart the coordinator pi so it loads the installed version.`
    : base;
}

export interface ProxyHooks {
  /** Always log one line to the child's stderr log (the subagent log file). */
  log(message: string): void;
  /** Report a problem to the child's stderr log and to the parent. */
  warn(message: string, ui?: { notify(message: string, type?: "info" | "warning" | "error"): void }): void;
}

export function registerProxyTools(
  pi: ExtensionAPI,
  tools: ProxyToolName[],
  hooks: ProxyHooks,
  rawEnv: string | undefined = process.env.PI_SUBAGENT_PROXY_TOOLS,
): void {
  pi.on("session_start", (_event, ctx) => {
    const registered: string[] = [];
    const missing: string[] = [];
    for (const name of tools) {
      const info = pi.getAllTools().find((tool) => tool.name === name);
      if (info) {
        registerProxy(pi, name, info);
        registered.push(name);
      } else {
        missing.push(name);
        hooks.warn(`subagent proxy: ${name} was requested but its extension is not loaded; registering an "unavailable" stub.`, ctx.ui);
        registerStub(pi, name);
      }
    }
    // A registered tool that is not in the active set never reaches the model: activate it.
    const activeNames = new Set(pi.getActiveTools());
    const inactive = registered.filter((name) => !activeNames.has(name));
    if (inactive.length > 0) pi.setActiveTools([...activeNames, ...inactive]);
    const active = registered.filter((name) => new Set(pi.getActiveTools()).has(name));
    const line = describeProxyState(registered, active, missing, rawEnv);
    hooks.log(line);
    if (rawEnv === undefined) ctx.ui?.notify(line, "warning");
  });
}

function registerProxy(pi: ExtensionAPI, name: ProxyToolName, info: ReturnType<ExtensionAPI["getAllTools"]>[number]) {
  pi.registerTool({
    name,
    label: name,
    description: info.description,
    promptGuidelines: info.promptGuidelines,
    parameters: info.parameters as never,
    executionMode: "sequential",
    prepareArguments: prepareProxyArguments as (args: unknown) => never,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const request = encodeProxyRequest(name, params);
      const answer = await ctx.ui.editor(request.title, request.prefill);
      if (answer === undefined) {
        return { content: [{ type: "text" as const, text: PROXY_DECLINED_TEXT }], details: { cancelled: true } };
      }
      const result = decodeProxyResult(answer);
      return { content: result.content as never, details: result.details as never };
    },
  });
}

function registerStub(pi: ExtensionAPI, name: ProxyToolName) {
  pi.registerTool({
    name,
    label: name,
    description: `${name} (unavailable in this session)`,
    parameters: Type.Object({}, { additionalProperties: true }),
    async execute() {
      return { content: [{ type: "text" as const, text: PROXY_UNAVAILABLE_TEXT(name) }], details: { error: "unavailable" } };
    },
  });
}
