import {
  Key,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type MarkdownTheme,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

import { questionLines, type BoxHeader, type Styler } from "./answer-box.js";

export type LessonOutcome = { readonly kind: "next" } | { readonly kind: "stop" };

const NEXT_LABEL = "Continuer";
const POINTER = "❯ ";
const EDGE = 1;
const RULE = "─";
const CHIP = "Nouvelle notion";
const TOPIC_SEPARATOR = " · ";
/** Rows around the body: rule, blank, header, blank, (body), blank, button, blank, rule. */
const CHROME_ROWS = 8;
/** Extra row for the scroll marker when the lesson is taller than the screen. */
const MARKER_ROWS = 1;
const MIN_BODY_ROWS = 3;
const WHEEL_STEP = 3;

/**
 * Lesson screen shown before the first Question of a new Notion, in the look of the answer box:
 *
 *   ────────────────────────────────────────
 *    Nouvelle notion  Subject · Notion
 *
 *    Lesson text (wraps), ```text diagrams cut not reflowed
 *
 *    ❯ Continuer
 *
 *   ────────────────────────────────────────
 *
 * Enter, Space or a tap on the button goes on; Esc stops the Session.
 * When the lesson is taller than the screen, Up/Down, PageUp/PageDown or the wheel scroll it.
 */
export class LessonScreen implements Component, Focusable {
  focused = false;
  private scroll = 0;
  private bodyRows = 0;
  private totalRows = 0;
  private buttonRow = -1;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Styler,
    private readonly markdown: MarkdownTheme,
    private readonly header: BoxHeader,
    private readonly lesson: string,
    private readonly done: (outcome: LessonOutcome) => void,
  ) {}

  render(width: number): readonly string[] {
    const inner = Math.max(1, width - 2 * EDGE);
    const margin = " ".repeat(EDGE);
    const rule = this.theme.fg("accent", RULE.repeat(Math.max(1, width)));
    const body = questionLines(this.lesson, inner, this.markdown);
    const room = Math.max(MIN_BODY_ROWS, this.tui.terminal.rows - CHROME_ROWS);
    const scrolls = body.length > room;
    this.bodyRows = scrolls ? Math.max(MIN_BODY_ROWS, room - MARKER_ROWS) : body.length;
    this.totalRows = body.length;
    this.scroll = Math.min(this.scroll, Math.max(0, body.length - this.bodyRows));

    const lines: string[] = [rule, "", this.headerLine(width), ""];
    lines.push(...body.slice(this.scroll, this.scroll + this.bodyRows).map((line) => margin + line));
    if (scrolls) {
      lines.push(
        margin +
          this.theme.fg(
            "dim",
            truncateToWidth(`↑↓ ${this.scroll + 1}-${this.scroll + this.bodyRows}/${body.length}`, inner, "…"),
          ),
      );
    }
    lines.push("");
    this.buttonRow = lines.length;
    lines.push(margin + this.theme.bold(this.theme.fg("accent", POINTER + NEXT_LABEL)), "", rule);

    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.done({ kind: "stop" });
    } else if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
      this.done({ kind: "next" });
    } else if (matchesKey(data, Key.down)) {
      this.scrollBy(1);
    } else if (matchesKey(data, Key.up)) {
      this.scrollBy(-1);
    } else if (matchesKey(data, Key.pageDown)) {
      this.scrollBy(this.bodyRows);
    } else if (matchesKey(data, Key.pageUp)) {
      this.scrollBy(-this.bodyRows);
    }
  }

  handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
    if (event.wheelDelta !== undefined && event.wheelDelta !== 0) {
      this.scrollBy(Math.sign(event.wheelDelta) * WHEEL_STEP);

      return { handled: true };
    }

    const buttonWidth = visibleWidth(POINTER + NEXT_LABEL);
    const onButton = event.y === this.buttonRow && event.x >= EDGE && event.x < EDGE + buttonWidth;
    if (event.type !== "click" || !onButton) {
      return undefined;
    }
    this.done({ kind: "next" });

    return { handled: true };
  }

  invalidate(): void {}

  private scrollBy(delta: number): void {
    this.scroll = Math.max(0, Math.min(this.scroll + delta, this.totalRows - this.bodyRows));
    this.tui.requestRender();
  }

  private headerLine(width: number): string {
    const chip = this.theme.bg("selectedBg", this.theme.fg("text", ` ${CHIP} `));
    const room = Math.max(0, width - EDGE - visibleWidth(` ${CHIP} `) - 1);
    const topic = truncateToWidth(`${this.header.subject}${TOPIC_SEPARATOR}${this.header.title}`, room, "…");

    return `${" ".repeat(EDGE)}${chip} ${this.theme.fg("muted", topic)}`;
  }
}
