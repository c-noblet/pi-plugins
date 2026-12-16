/** Tool results: a short text for the agent (summary + decisions as JSON) and the same data in `details`. */
import { ACTION_IDS, ACTIONS, type ActionId } from "./actions.ts";
import { counts, type DecisionResult, type State, toDecisions } from "./state.ts";

export interface ReviewDetails {
  status: "submitted" | "cancelled" | "error";
  decisions: DecisionResult[];
  errors?: string[];
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: ReviewDetails;
  isError?: boolean;
}

const text = (value: string) => [{ type: "text" as const, text: value }];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const GUIDANCE: Readonly<Record<ActionId, string>> = {
  fix: "fix it in the code (follow the item's fix section)",
  edit_fix: "apply the Owner's `correction` (MR review: push it to the MR branch, post nothing)",
  comment: "post `comment` on the MR line (already edited by the Owner)",
  comment_fix: "post `comment` on the MR line AND fix it in the code",
  todo: "record it as a todo, change nothing now",
  ignore: "do nothing",
  understood: "nothing to do: the Owner understood and accepts this change",
  ask: "post `comment` as a question to the author (local review: answer the Owner's question yourself)",
  request_change: "make the change described in `correction` (MR review: push it to the MR branch)",
  fix_change:
    "fix this risky change in the code: apply `correction` (starts from the item's fix section; MR review: push it to the MR branch)",
  investigate:
    "the Owner wants more information before deciding: spawn a read-only sub-agent briefed with `investigation` (where to look, what to find out) plus the item (file, lines, sections), report its findings to the Owner, then call review_findings again for that item with the new facts in its sections",
};

function tallyLine(state: State): string {
  const tally = counts(state);
  const parts = ACTION_IDS.flatMap((id) => {
    const count = tally.byAction[id];
    return count === undefined ? [] : [`${count} ${ACTIONS[id].label}`];
  });
  return parts.length === 0 ? "no action" : parts.join(", ");
}

export function submittedResult(state: State): ToolResult {
  const decisions = toDecisions(state);
  const tally = counts(state);
  const defaulted = decisions.filter((d) => !d.explicit).length;

  const extras = [
    defaulted > 0 ? `${defaulted} never decided, treated as ignore` : undefined,
    tally.edited > 0 ? plural(tally.edited, "comment") + " edited" : undefined,
    tally.noted > 0 ? plural(tally.noted, "note") : undefined,
  ].filter((part): part is string => part !== undefined);

  const summary = `The Owner submitted the ${state.review.scope === "mr" ? "MR" : "local"} review of "${state.review.title}": ${tallyLine(state)}${extras.length > 0 ? ` (${extras.join("; ")})` : ""}.`;
  const used = ACTION_IDS.filter((id) => decisions.some((d) => d.action === id));
  const guidance = [
    "For each decision, `action` says what to do:",
    ...used.map((id) => `- ${id}: ${GUIDANCE[id]}`),
    "A `note` is for you, not for the forge.",
    ...(decisions.some((d) => d.noAnchor === true)
      ? [
          "Items with `noAnchor: true` lie outside every diff hunk: never post anything on the forge for them (report them to the Owner instead).",
        ]
      : []),
  ].join("\n");

  return {
    content: text(`${summary}\n${guidance}\n${JSON.stringify(decisions)}`),
    details: { status: "submitted", decisions },
  };
}

export function cancelledResult(): ToolResult {
  return {
    content: text(
      "The Owner cancelled the review: no decisions were made. Do not post any comment; ask what to do next.",
    ),
    details: { status: "cancelled", decisions: [] },
  };
}

export function noUiResult(): ToolResult {
  return {
    content: text(
      "Error: review_findings needs the interactive pi terminal UI and none is available (non-interactive, print, JSON or RPC mode). The Owner has not seen the items. Fall back to the ask_user_question tool, one item at a time, with the same fields (severity, location, sections, planned comment) and the action choices of the scope (MR finding: comment / fix / edit then fix / comment+fix / ignore; local finding: fix / todo / ignore / edit then fix; risky change: understood / ask / request change / todo).",
    ),
    details: { status: "error", decisions: [] },
    isError: true,
  };
}

export function errorResult(errors: string[]): ToolResult {
  return {
    content: text(
      `Error: invalid review_findings arguments, nothing was shown. Fix and call again:\n- ${errors.join("\n- ")}`,
    ),
    details: { status: "error", decisions: [], errors },
    isError: true,
  };
}

const STATUSES: readonly string[] = ["submitted", "cancelled", "error"];

/** Narrow the untyped `details` pi hands back to a renderer. */
export function isReviewDetails(value: unknown): value is ReviewDetails {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const status: unknown = Reflect.get(value, "status");
  return typeof status === "string" && STATUSES.includes(status) && Array.isArray(Reflect.get(value, "decisions"));
}
