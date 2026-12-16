/** Transcript rendering of the tool call and its result (the interactive UI itself leaves no trace in the chat). */
import type { Theme } from "@earendil-works/pi-coding-agent";

import { type Component, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { ACTIONS } from "./actions.ts";
import { isReviewDetails } from "./result.ts";
import { sanitizeLine } from "./schema.ts";

const INDENT = "  ";
const MAX_COMMENT_LINES_COLLAPSED = 1;

class WidthLines implements Component {
  private readonly layout: (width: number) => string[];

  constructor(layout: (width: number) => string[]) {
    this.layout = layout;
  }

  render(width: number): string[] {
    return this.layout(width);
  }
  invalidate(): void {}
}

interface CallArgs {
  title?: unknown;
  findings?: unknown;
}

export function renderReviewCall(args: CallArgs | undefined, theme: Theme): Component {
  // The call is rendered before validation: the title is still raw agent text.
  const title = typeof args?.title === "string" ? sanitizeLine(args.title) : "";
  const count = Array.isArray(args?.findings) ? args.findings.length : 0;
  const head = theme.fg("toolTitle", theme.bold("Review findings"));
  const text = `${head} ${theme.fg("accent", title)}${count > 0 ? theme.fg("muted", ` · ${count} finding${count === 1 ? "" : "s"}`) : ""}`;
  return new WidthLines((width) => [truncateToWidth(text, width, "…")]);
}

interface ResultView {
  content: ReadonlyArray<{ type: string; text?: string }>;
  details?: unknown;
}

function firstTextLine(result: ResultView): string {
  return (result.content.find((part) => part.type === "text")?.text ?? "").split("\n")[0] ?? "";
}

/** `✓ 4 decided · 1 left undecided`, then one line per item (full texts when expanded). */
export function renderReviewResult(result: ResultView, theme: Theme, expanded: boolean): Component {
  const details = isReviewDetails(result.details) ? result.details : undefined;
  if (details === undefined || details.status === "error") {
    return new WidthLines((width) => wrapTextWithAnsi(theme.fg("error", `✗ ${firstTextLine(result)}`), width));
  }
  if (details.status === "cancelled") {
    return new WidthLines(() => [theme.fg("dim", "✗ review cancelled, no decisions")]);
  }

  const explicit = details.decisions.filter((d) => d.explicit).length;
  const summary = `${theme.fg("success", `✓ ${explicit} decided`)}${theme.fg("muted", ` · ${details.decisions.length - explicit} left undecided`)}`;

  return new WidthLines((width) => {
    const lines = [truncateToWidth(summary, width, "…")];
    for (const decision of details.decisions) {
      const mark = decision.explicit ? theme.fg("success", "●") : theme.fg("dim", "○");
      const prefix = `${INDENT}${mark} ${decision.id} ${theme.fg("accent", ACTIONS[decision.action].label)} `;
      const body = decision.comment ?? decision.correction ?? decision.investigation ?? "";
      const shown = expanded ? body : (body.split("\n")[0] ?? "");
      const wrapped = wrapTextWithAnsi(theme.fg("dim", shown), Math.max(1, width - visibleWidth(prefix)));
      wrapped.slice(0, expanded ? undefined : MAX_COMMENT_LINES_COLLAPSED).forEach((line, i) => {
        lines.push(truncateToWidth(`${i === 0 ? prefix : " ".repeat(visibleWidth(prefix))}${line}`, width, "…"));
      });
      if (decision.note !== null && expanded) {
        lines.push(truncateToWidth(`${INDENT}  ${theme.fg("dim", `✉ ${decision.note}`)}`, width, "…"));
      }
    }
    return lines;
  });
}
