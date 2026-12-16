/** Opens the review screen through `ctx.ui.custom` and resolves with the final state (undefined: no TUI here). */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { Review } from "./schema.ts";

import { ReviewComponent } from "./component.ts";
import { debugLog } from "./debug-log.ts";
import { initState, reduce, type State } from "./state.ts";

/** A floating overlay over the whole terminal: the inline slot shares the screen with pi's widgets (todos, status, footer), whose height varies. */
const FULLSCREEN = {
  overlay: true,
  overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
} as const;

export async function runReview(
  ctx: ExtensionContext,
  review: Review,
  signal?: AbortSignal,
  /** Directory finding paths are relative to (default: the session's). */
  cwd: string = ctx.cwd,
): Promise<State | undefined> {
  if (ctx.mode !== "tui") {
    return undefined;
  }
  if (signal?.aborted === true) {
    return reduce(initState(review), { type: "forceCancel" });
  }
  debugLog("custom:open", { items: review.findings.length, cols: process.stdout.columns, rows: process.stdout.rows });
  return ctx.ui.custom<State | undefined>((tui, theme, _keybindings, done) => {
    const component = new ReviewComponent(tui, theme, review, cwd, (state) => {
      debugLog("custom:done", state === undefined ? "undefined" : state.outcome);
      done(state);
    });
    const render = component.render.bind(component);
    component.render = (width: number) => {
      try {
        return render(width);
      } catch (error) {
        debugLog("render:error", error);
        throw error;
      }
    };
    const handleInput = component.handleInput.bind(component);
    component.handleInput = (data: string) => {
      try {
        handleInput(data);
      } catch (error) {
        debugLog("input:error", error);
        throw error;
      }
    };
    const onAbort = () => component.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    component.onClose(() => signal?.removeEventListener("abort", onAbort));
    return component;
  }, FULLSCREEN);
}
