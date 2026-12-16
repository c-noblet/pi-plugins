/**
 * review_findings: a native pi tool that lets the agent hand the Owner a batch of review findings to triage
 * (and risky changes) to triage in a list + sections UI, picking an action per item, and returns the decisions. Also registers `/review-demo` to try it without a real MR.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { debugLog } from "./debug-log.ts";
import { DEMO_USAGE, demoPrompt, demoReview, parseDemoArgs } from "./demo.ts";
import { unanchoredIds } from "./hunks.ts";
import { reconcileTools, TOOL_NAME, toolAvailable } from "./reconcile.ts";
import { cancelledResult, errorResult, noUiResult, submittedResult } from "./result.ts";
import { walkReview } from "./rpc.ts";
import { runReview } from "./run.ts";
import { parseReview, type ReviewParams, ReviewParamsSchema, undoDoubleEncoding } from "./schema.ts";
import { renderReviewCall, renderReviewResult } from "./transcript.ts";

const DESCRIPTION = [
  "Show the Owner review items (findings, or risky MR changes) in a list + sections view; returns the action chosen per item.",
  "Pass all items in one call. The schema describes each item's fields, including its sections.",
  "Scope: 'mr' (default) or 'local'. Actions: MR finding comment / fix / edit_fix / comment_fix / ignore; local finding fix / todo / ignore / edit_fix; change understood / ask / request_change / fix_change / todo.",
  "Act on each action as the result text explains. With no UI, fall back to ask_user_question, one item at a time.",
].join(" ");

export default function reviewFindings(pi: ExtensionAPI) {
  pi.registerTool({
    name: TOOL_NAME,
    label: "Review findings",
    description: DESCRIPTION,
    promptSnippet:
      "Let the Owner triage review findings and risky changes (list + sections view) and get the chosen action per item back",
    promptGuidelines: [
      "Use review_findings, not a series of ask_user_question calls, to let the Owner triage several code-review findings or risky MR changes; call it once with all items.",
      "After review_findings returns, do exactly what each item's action says (the result text explains every action) and nothing for ignored or undecided items.",
    ],
    parameters: ReviewParamsSchema,
    executionMode: "sequential",
    // Boundary shim: pi validates the result against the schema and `parseReview` re-validates it in `execute`.
    prepareArguments: (args) => undoDoubleEncoding(args) as ReviewParams,

    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      debugLog("execute:start", { mode: ctx.mode, hasUI: ctx.hasUI });
      if (!toolAvailable({ hasUI: ctx.hasUI, env: process.env })) {
        return noUiResult();
      }
      const parsed = parseReview(params);
      if (!parsed.ok) {
        return errorResult(parsed.errors);
      }
      const review =
        params.base !== undefined && params.head !== undefined
          ? { ...parsed.review, unanchored: unanchoredIds(ctx.cwd, params.base, params.head, parsed.review.findings) }
          : parsed.review;

      const final =
        ctx.mode === "tui" ? await runReview(ctx, review, signal) : await walkReview(ctx.ui, review, signal);
      if (final === undefined) {
        return noUiResult();
      }
      return final.outcome === "submitted" ? submittedResult(final) : cancelledResult();
    },

    renderCall: (args, theme) => renderReviewCall(args, theme),
    renderResult: (result, options, theme) => renderReviewResult(result, theme, options.expanded),
  });

  pi.on("before_agent_start", (_event, ctx) => {
    const next = reconcileTools(pi.getActiveTools(), { hasUI: ctx.hasUI, env: process.env });
    if (next !== undefined) {
      pi.setActiveTools(next);
    }
  });

  pi.registerCommand("review-demo", {
    description: `Try review_findings with sample items. ${DEMO_USAGE}`,
    getArgumentCompletions: (prefix) => {
      const options = ["agent", "agent local", "ui mr", "ui local"].filter((option) => option.startsWith(prefix));
      return options.length === 0 ? null : options.map((value) => ({ value, label: value }));
    },
    async handler(args, ctx) {
      const command = parseDemoArgs(args);
      if (command.mode === "invalid") {
        ctx.ui.notify(command.message, "warning");
        return;
      }
      if (command.mode === "agent") {
        pi.sendUserMessage(demoPrompt(command.scope));
        return;
      }

      const parsed = parseReview(demoReview(command.scope));
      if (!parsed.ok) {
        ctx.ui.notify(`Demo items are invalid: ${parsed.errors.join("; ")}`, "error");
        return;
      }
      const final = await runReview(ctx, parsed.review);
      if (final === undefined) {
        ctx.ui.notify("review_findings needs the interactive TUI", "warning");
        return;
      }
      ctx.ui.notify(
        final.outcome === "submitted" ? (submittedResult(final).content[0]?.text ?? "submitted") : "Review cancelled",
        "info",
      );
    },
  });
}
