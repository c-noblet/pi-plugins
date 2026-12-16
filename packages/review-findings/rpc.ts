import type { Finding, Review } from "./schema.ts";

/**
 * RPC fallback: pi in RPC mode has dialogs (`select`, `input`) but no custom components. Walk the items one by one,
 * the diff and sections folded to plain text, and drive the same reducer as the TUI so the result is identical.
 * The first `select` is what parks a headless run waiting for the Owner.
 */
import { actionsFor } from "./actions.ts";
import { findingById, initState, reduce, type State } from "./state.ts";

/** The slice of pi's `ctx.ui` the walker needs. */
export interface DialogUi {
  select(title: string, options: string[]): Promise<string | undefined>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
}

const SKIP = "Skip (decide later)";
const CANCEL = "Cancel the review";

export function foldFinding(finding: Finding, position: string): string {
  const head = `[${position}] ${finding.severity.toUpperCase()} ${finding.id} ${finding.file}:${finding.startLine}-${finding.endLine}`;
  const body = finding.sections.map((section) => `${section.title}:\n${section.body}`).join("\n\n");
  return `${head}\n\n${body}`;
}

export async function walkReview(ui: DialogUi, review: Review, signal?: AbortSignal): Promise<State> {
  let state = initState(review);
  const total = state.order.length;
  for (const [index, id] of state.order.entries()) {
    if (signal?.aborted === true) {
      return reduce(state, { type: "forceCancel" });
    }
    const finding = findingById(state, id);
    const offered = actionsFor(review.scope, finding.kind);
    state = { ...state, cursor: index, choice: 0, mode: { kind: "browse" } };
    const picked = await ui.select(foldFinding(finding, `${index + 1}/${total}`), [
      ...offered.map((def) => def.label),
      SKIP,
      CANCEL,
    ]);
    if (picked === undefined || picked === CANCEL) {
      return reduce(state, { type: "forceCancel" });
    }
    const def = offered.find((candidate) => candidate.label === picked);
    if (def === undefined) {
      continue;
    }
    state = reduce(state, { type: "shortcut", letter: def.key });
    if (state.mode.kind === "edit") {
      const prefill = state.items[id]?.comment ?? "";
      const text = await ui.input(`${id}: ${def.label}`, prefill);
      state = reduce(state, text === undefined ? { type: "cancelEdit" } : { type: "commitEdit", text });
    }
  }
  state = reduce(state, { type: "submit" });
  if (state.mode.kind === "confirmSubmit") {
    state = reduce(state, { type: "submit" });
  }
  return state.outcome === undefined ? reduce(state, { type: "forceCancel" }) : state;
}
