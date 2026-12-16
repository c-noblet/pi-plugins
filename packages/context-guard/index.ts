import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Warn once when the context grows large, so the user can /compact or hand off.
 *
 * Warn-only on purpose: ctx.compact() is Pi's manual compaction, which starts
 * with abort() and kills the in-flight agent run (and Pi's own threshold
 * compaction with it). Automatic compaction is left to Pi's native threshold
 * (compaction.modelOverrides in settings.json), which compacts between turns
 * without interrupting the run.
 */

const envInt = (name: string, fallback: number): number => {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const WARN_TOKENS = envInt("PI_CONTEXT_WARN_TOKENS", 150_000);

export default function (pi: ExtensionAPI) {
  if (process.env.PI_CONTEXT_GUARD === "off") {
    return;
  }

  let warned = false;
  const reset = () => {
    warned = false;
  };

  pi.on("session_start", reset);
  pi.on("session_compact", reset);

  pi.on("turn_end", (_event, ctx) => {
    if (warned) {
      return;
    }
    const tokens = ctx.getContextUsage()?.tokens;
    if (tokens == null || tokens < WARN_TOKENS) {
      return;
    }
    warned = true;
    if (ctx.hasUI) {
      ctx.ui.notify(`Context ~${Math.round(tokens / 1000)}k: consider /compact or a handoff`, "warning");
    }
  });
}
