/**
 * Run the REAL tool a child called, in the coordinator, with the coordinator's own ctx.
 *
 * `ctx.executeTool()` refuses tools whose exposure is not direct (ask_user_question is
 * `model-only`), and pi's public API gives no handle on another extension's `execute`.
 * What works with public API only: load the same extension file that registers the tool
 * and run its default export against a pi whose `registerTool` just records the
 * definition; every other registration (`on`, commands, shortcuts, renderers, flags,
 * providers) is dropped so nothing is registered twice. The recorded definition's own
 * `execute(toolCallId, params, signal, onUpdate, ctx)` is then called with the real ctx,
 * so the tool opens its real UI (`ctx.ui.custom` in a TUI, its own dialogs over rpc) and
 * returns its real result.
 *
 * Reliance, stated plainly: the extension file is TypeScript (often under node_modules),
 * which plain Node cannot run. This module is itself loaded by pi through jiti, and a
 * dynamic `import()` from it goes through the same jiti (aliases for pi's packages
 * included). A failed load is never hidden: `loadRealTools` returns the reason and the
 * caller reports it to the child and the human.
 */

export interface RealTool {
  name: string;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: unknown,
  ): Promise<{ content?: unknown; details?: unknown; isError?: boolean }>;
  prepareArguments?: (args: unknown) => unknown;
}

export type RealToolsLoad = { ok: true; tools: Map<string, RealTool> } | { ok: false; reason: string };

const DROPPED = /^(on|off|register[A-Z].*|unregister[A-Z].*|setActiveTools|setModel|setThinkingLevel|setLabel|setSessionName|appendEntry|sendMessage|sendUserMessage|exec)$/;

/** Run `entry`'s default export against a recording pi and return the tools it registers. */
export async function loadRealTools(
  pi: object,
  entry: string,
  importer: (path: string) => Promise<any> = (path) => import(path),
): Promise<RealToolsLoad> {
  try {
    const mod = await importer(entry);
    const setup = mod?.default;
    if (typeof setup !== "function") return { ok: false, reason: `${entry} has no default export function` };
    const tools = new Map<string, RealTool>();
    const recording = new Proxy(pi, {
      get(target, key) {
        if (key === "registerTool") return (definition: RealTool) => void tools.set(definition.name, definition);
        if (typeof key === "string" && DROPPED.test(key)) return () => undefined;
        const value = (target as Record<PropertyKey, unknown>)[key];
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
    await setup(recording);
    if (tools.size === 0) return { ok: false, reason: `${entry} registered no tool` };
    return { ok: true, tools };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}
