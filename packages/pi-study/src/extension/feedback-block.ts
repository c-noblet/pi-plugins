import { truncateToWidth, visibleWidth, type Component, type MarkdownTheme } from "@earendil-works/pi-tui";

import type { Rating } from "../core/mastery.js";

import { questionLines } from "./answer-box.js";

export const RATING_LABELS: Record<Rating, string> = {
  again: "À revoir",
  hard: "Difficile",
  good: "Bien",
  easy: "Facile",
};

const RATING_COLORS = { again: "error", hard: "warning", good: "success", easy: "success" } as const satisfies Record<
  Rating,
  string
>;

const EDGE = 1;
const RULE = "─";
const CORRECTION_CHIP = "Correction";
const SUMMARY_CHIP = "Bilan";

/** What the extension shows the learner itself, so it never depends on the tutor writing chat text. */
export type ShownBlock =
  | { readonly chip: typeof CORRECTION_CHIP; readonly body: string; readonly rating?: Rating }
  | { readonly chip: typeof SUMMARY_CHIP; readonly body: string };

export function correctionBlock(body: string, rating?: Rating): ShownBlock {
  return rating === undefined ? { chip: CORRECTION_CHIP, body } : { chip: CORRECTION_CHIP, body, rating };
}

export function summaryBlock(body: string): ShownBlock {
  return { chip: SUMMARY_CHIP, body };
}

/** The slice of Pi's Theme the block paints with: theme colors only, no raw ANSI. */
export interface BlockStyler {
  readonly fg: (color: "accent" | "text" | "success" | "warning" | "error", text: string) => string;
  readonly bg: (color: "selectedBg", text: string) => string;
  readonly bold: (text: string) => string;
}

/**
 * Feedback or close shown in the transcript, in the look of the answer box and lesson screen:
 *
 *   ────────────────────────────────────────
 *    Correction  Bien
 *
 *    Body text (markdown, wraps), ```text diagrams cut not reflowed
 *
 *   ────────────────────────────────────────
 *
 * The Rating label is green for Good and Easy, yellow for Hard, red for Again.
 */
export class FeedbackBlock implements Component {
  constructor(
    private readonly theme: BlockStyler,
    private readonly markdown: MarkdownTheme,
    private readonly block: ShownBlock,
  ) {}

  render(width: number): string[] {
    const inner = Math.max(1, width - 2 * EDGE);
    const margin = " ".repeat(EDGE);
    const rule = this.theme.fg("accent", RULE.repeat(Math.max(1, width)));
    const body = questionLines(this.block.body, inner, this.markdown).map((line) => margin + line);

    return ["", rule, this.headerLine(width), "", ...body, "", rule];
  }

  invalidate(): void {}

  private headerLine(width: number): string {
    const chip = this.theme.bg("selectedBg", this.theme.fg("text", ` ${this.block.chip} `));
    const rating = "rating" in this.block ? this.block.rating : undefined;
    if (rating === undefined) {
      return `${" ".repeat(EDGE)}${chip}`;
    }
    const room = Math.max(0, width - EDGE - visibleWidth(` ${this.block.chip} `) - 1);
    const label = truncateToWidth(RATING_LABELS[rating], room, "…");

    return `${" ".repeat(EDGE)}${chip} ${this.theme.bold(this.theme.fg(RATING_COLORS[rating], label))}`;
  }
}

/** Renders nothing: for a tool call whose only visible part is its result block. */
export const NOTHING: Component = { render: () => [], invalidate: () => {} };
