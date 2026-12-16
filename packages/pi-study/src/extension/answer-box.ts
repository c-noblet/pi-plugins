import {
  Editor,
  type EditorTheme,
  type Focusable,
  Key,
  Markdown,
  type MarkdownTheme,
  type DefaultTextStyle,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";

export type AnswerOutcome =
  | { readonly kind: "answer"; readonly text: string }
  | { readonly kind: "hint" }
  | { readonly kind: "dont-know" }
  | { readonly kind: "stop" };

export type Button = "send" | "stop" | "hint" | "dont-know";

const STATIC_LABELS = {
  send: "Envoyer",
  stop: "Arrêter",
  "dont-know": "Je ne sais pas",
} as const;

/** Keyboard shortcut per button, since taps only reach Pi in fullscreen mode. */
const SHORTCUTS = {
  hint: "alt+i",
  "dont-know": "alt+j",
} as const;

/** Same pointer as rpiv's option list (wrapping-select.ts:45-46). */
const ACTIVE_POINTER = "❯ ";
const INACTIVE_POINTER = "  ";
/** One column of margin on each side, like rpiv's `Text(.., 1, 0)` rows. */
const EDGE = 1;
const BUTTON_GAP = 2;
const FALLBACK_WIDTH = 80;
const RULE = "─";
const TOPIC_SEPARATOR = " · ";

export interface BoxOptions {
  readonly hintsLeft: number;
  /** Shown in the header chip row; absent when the box has no topic to name. */
  readonly header?: BoxHeader;
}

export interface BoxHeader {
  readonly kind: "review" | "new";
  readonly subject: string;
  readonly title: string;
}

const CHIPS: Record<BoxHeader["kind"], string> = { review: "Révision", new: "Nouvelle notion" };

/** A button placed on screen: `x` is its first column, `width` includes the pointer. */
export interface PlacedButton {
  readonly button: Button;
  readonly x: number;
  readonly width: number;
}

function labelOf(button: Button, options: BoxOptions): string {
  return button === "hint" ? `Indice (${options.hintsLeft})` : STATIC_LABELS[button];
}

/** Every visible button, in tab order: Envoyer, Indice, Je ne sais pas, Arrêter. */
function visibleButtons(options: BoxOptions): Button[] {
  const buttons: Button[] = ["send"];
  if (options.hintsLeft > 0) {
    buttons.push("hint");
  }
  buttons.push("dont-know");
  buttons.push("stop");

  return buttons;
}

/**
 * Buttons on one line, wrapped onto as few rows as needed when the width is short.
 * Order never changes; the keyboard and the mouse use these same rows.
 *
 *   wide    ❯ Envoyer  Indice (2)  Je ne sais pas  Arrêter
 *
 *   narrow  ❯ Envoyer  Indice (2)
 *             Je ne sais pas  Arrêter
 */
export function layoutButtons(options: BoxOptions, width: number): PlacedButton[][] {
  const rows: PlacedButton[][] = [[]];
  let x = EDGE;

  for (const button of visibleButtons(options)) {
    const cellWidth = ACTIVE_POINTER.length + labelOf(button, options).length;
    let row = rows[rows.length - 1] ?? [];
    if (row.length > 0 && x + cellWidth > width - EDGE) {
      row = [];
      rows.push(row);
      x = EDGE;
    }
    row.push({ button, x, width: cellWidth });
    x += cellWidth + BUTTON_GAP;
  }

  return rows;
}

/** Which button a click at column `x` lands on in one placed row. */
export function buttonAt(x: number, row: readonly PlacedButton[]): Button | undefined {
  return row.find((cell) => x >= cell.x && x < cell.x + cell.width)?.button;
}

const FENCE = "```";

/**
 * Question lines for a given width. Prose wraps; lines inside a ``` fence
 * (text diagrams) keep their leading spaces and are cut, never reflowed,
 * so the alignment survives a narrow terminal. Fence markers are hidden.
 */
export function questionLines(
  question: string,
  width: number,
  markdown: MarkdownTheme,
  style?: DefaultTextStyle,
): string[] {
  const lines: string[] = [];
  let prose: string[] = [];
  let inFence = false;
  const flushProse = (): void => {
    if (prose.length === 0) {
      return;
    }
    lines.push(...renderProse(prose.join("\n"), width, markdown, style));
    prose = [];
  };

  for (const line of question.split("\n")) {
    if (line.trim().startsWith(FENCE)) {
      flushProse();
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      lines.push(truncateToWidth(line, width, ""));
      continue;
    }
    prose.push(line);
  }
  flushProse();

  return lines;
}

/** Markdown-rendered prose lines, without the blank rows the component adds at both ends. */
function renderProse(text: string, width: number, markdown: MarkdownTheme, style?: DefaultTextStyle): string[] {
  const rendered = new Markdown(text, 0, 0, markdown, style).render(width).map((line) => line.trimEnd());
  while (rendered.length > 0 && visibleWidth(rendered[0] ?? "") === 0) {
    rendered.shift();
  }
  while (rendered.length > 0 && visibleWidth(rendered.at(-1) ?? "") === 0) {
    rendered.pop();
  }

  return rendered;
}

/** The slice of Pi's Theme the box paints with: theme colors only, no raw ANSI. */
export interface Styler {
  readonly fg: (color: "accent" | "muted" | "dim" | "text", text: string) => string;
  readonly bg: (color: "selectedBg", text: string) => string;
  readonly bold: (text: string) => string;
}

/** Where the keyboard focus sits: the editor, or one button of the button rows. */
type Focus = "editor" | { readonly row: number; readonly col: number };

/**
 * Multi-line answer box, laid out like rpiv's question dialog:
 * accent rule above and below, a chip with the topic, the Question in bold,
 * the editor, then the action buttons on one line (wrapped when short).
 *
 *   ────────────────────────────────────────
 *    Révision  Rust · Ownership
 *
 *    Question text...
 *
 *    ┌ editor ┐
 *
 *    ❯ Envoyer  Indice (2)  Je ne sais pas  Arrêter
 *
 *   ────────────────────────────────────────
 *
 * Focus is on the editor or on one button (accent, bold, with a pointer).
 * Editor: Enter sends, Shift+Enter new line; Up on the first line or Down on the last line, and Tab, move to the buttons.
 * Buttons: Left/Right within a row, Up/Down between rows (and back to the editor), Tab/Shift+Tab cycle, Enter or Space press, typing returns to the editor.
 * Tab order is the display order: Envoyer, Indice, Je ne sais pas, Arrêter.
 * Anywhere: Esc stops, Alt+I hint, Alt+J don't know (Ctrl+T/N/R clash with Pi bindings).
 * Pointer: a tap on a button presses it, a tap on the editor focuses it, where the terminal forwards mouse events (fullscreen mode).
 *
 * The focus pattern (arrows leave the editor at its edge, wrap around) follows
 * rpiv-ask-user-question (MIT, juicesharp), state/key-router.ts; the look follows
 * its view/dialog-builder.ts and view/components/wrapping-select.ts. That package has no mouse support.
 */
export class AnswerBox implements Component, Focusable {
  private readonly editor: Editor;
  private layout: PlacedButton[][];
  private buttonTop = -1;
  private editorTop = 0;
  private editorHeight = 0;
  private focus: Focus = "editor";
  private _focused = false;

  constructor(
    tui: TUI,
    editorTheme: EditorTheme,
    private readonly theme: Styler,
    private readonly markdown: MarkdownTheme,
    private readonly question: string,
    private readonly options: BoxOptions,
    private readonly done: (outcome: AnswerOutcome) => void,
  ) {
    this.layout = layoutButtons(options, FALLBACK_WIDTH);
    this.editor = new Editor(tui, editorTheme);
    // Editor clears itself before calling onSubmit, so the text comes from its argument.
    this.editor.onSubmit = (text) => this.send(text);
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.syncEditorFocus();
  }

  render(width: number): readonly string[] {
    this.relayout(width);
    const inner = Math.max(1, width - 2 * EDGE);
    const margin = " ".repeat(EDGE);
    const rule = this.theme.fg("accent", RULE.repeat(Math.max(1, width)));
    const lines: string[] = [rule, ""];

    const header = this.headerLine(width);
    if (header !== undefined) {
      lines.push(header, "");
    }
    lines.push(...questionLines(this.question, inner, this.markdown, { bold: true }).map((line) => margin + line), "");

    const editorLines = this.editor.render(inner);
    this.editorTop = lines.length;
    this.editorHeight = editorLines.length;
    lines.push(...editorLines.map((line) => margin + line), "");

    this.buttonTop = lines.length;
    this.layout.forEach((row, rowIndex) => {
      lines.push(this.renderButtonRow(row, rowIndex));
    });
    lines.push("", rule);

    return lines;
  }

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.press("stop");
      return;
    }
    for (const button of Object.keys(SHORTCUTS) as (keyof typeof SHORTCUTS)[]) {
      if (matchesKey(data, SHORTCUTS[button])) {
        this.press(button);
        return;
      }
    }

    if (this.focus === "editor") {
      this.handleEditorInput(data);
      return;
    }

    this.handleButtonInput(data, this.focus);
  }

  handleMouse(event: TuiMouseEvent): { handled: boolean } | undefined {
    if (event.y >= this.editorTop && event.y < this.editorTop + this.editorHeight) {
      return this.mouseOnEditor(event);
    }

    const row = this.layout[event.y - this.buttonTop];
    if (event.type !== "click" || row === undefined) {
      return undefined;
    }

    const button = buttonAt(event.x, row);
    if (button === undefined) {
      return undefined;
    }
    this.press(button);

    return { handled: true };
  }

  invalidate(): void {
    this.editor.invalidate();
  }

  /** A tap in the editor focuses it; the click position is forwarded so the cursor lands where tapped. */
  private mouseOnEditor(event: TuiMouseEvent): { handled: boolean; focus: boolean } | undefined {
    if (event.type !== "click") {
      return undefined;
    }
    this.setFocus("editor");
    this.editor.handleMouse({
      ...event,
      x: event.x - EDGE,
      y: event.y - this.editorTop,
      width: Math.max(1, event.width - 2 * EDGE),
      height: this.editorHeight,
    });

    return { handled: true, focus: true };
  }

  private handleEditorInput(data: string): void {
    if (matchesKey(data, Key.tab)) {
      this.setFocus({ row: 0, col: 0 });
      return;
    }
    if (matchesKey(data, Key.shift("tab"))) {
      this.focusLastButton();
      return;
    }
    if (!matchesKey(data, Key.up) && !matchesKey(data, Key.down)) {
      this.editor.handleInput(data);
      return;
    }

    // The editor moves the cursor first; when the arrow changes nothing we are at its edge and focus leaves.
    const before = this.editor.getCursor();
    this.editor.handleInput(data);
    const after = this.editor.getCursor();
    if (before.line !== after.line || before.col !== after.col) {
      return;
    }

    if (matchesKey(data, Key.down)) {
      this.setFocus({ row: 0, col: 0 });
    } else {
      this.focusLastButton();
    }
  }

  private handleButtonInput(data: string, focus: { readonly row: number; readonly col: number }): void {
    const rows = this.buttonRows();
    const row = rows[focus.row] ?? [];
    const button = row[focus.col];

    if (matchesKey(data, Key.enter) || matchesKey(data, Key.space)) {
      if (button !== undefined) {
        this.press(button);
      }
    } else if (matchesKey(data, Key.tab)) {
      this.stepFocus(1);
    } else if (matchesKey(data, Key.shift("tab"))) {
      this.stepFocus(-1);
    } else if (matchesKey(data, Key.right)) {
      this.setFocus({ row: focus.row, col: (focus.col + 1) % row.length });
    } else if (matchesKey(data, Key.left)) {
      this.setFocus({ row: focus.row, col: (focus.col - 1 + row.length) % row.length });
    } else if (matchesKey(data, Key.down)) {
      this.moveRow(rows, focus, 1);
    } else if (matchesKey(data, Key.up)) {
      this.moveRow(rows, focus, -1);
    } else {
      // Anything else is typing: go back to the editor and let it have the key.
      this.setFocus("editor");
      this.editor.handleInput(data);
    }
  }

  /** Up/Down between button rows; past either end focus returns to the editor. */
  private moveRow(
    rows: readonly (readonly Button[])[],
    focus: { readonly row: number; readonly col: number },
    delta: number,
  ): void {
    const next = rows[focus.row + delta];
    if (next === undefined) {
      this.setFocus("editor");
      return;
    }

    this.setFocus({ row: focus.row + delta, col: Math.min(focus.col, next.length - 1) });
  }

  /** Tab order: editor, then every button row by row, then back to the editor. */
  private stepFocus(delta: 1 | -1): void {
    const order: Focus[] = ["editor"];
    this.buttonRows().forEach((row, rowIndex) => {
      row.forEach((_, col) => order.push({ row: rowIndex, col }));
    });
    const current = order.findIndex((entry) => this.sameFocus(entry, this.focus));
    this.setFocus(order[(current + delta + order.length) % order.length] ?? "editor");
  }

  private focusLastButton(): void {
    const rows = this.buttonRows();
    const last = rows.length - 1;
    this.setFocus({ row: last, col: 0 });
  }

  private sameFocus(a: Focus, b: Focus): boolean {
    if (a === "editor" || b === "editor") {
      return a === b;
    }

    return a.row === b.row && a.col === b.col;
  }

  private setFocus(focus: Focus): void {
    this.focus = focus;
    this.syncEditorFocus();
  }

  private syncEditorFocus(): void {
    this.editor.focused = this._focused && this.focus === "editor";
  }

  private isFocusedButton(row: number, col: number): boolean {
    return this.focus !== "editor" && this.focus.row === row && this.focus.col === col;
  }

  private buttonRows(): Button[][] {
    return this.layout.map((row) => row.map((cell) => cell.button));
  }

  /** Re-place the buttons for this width, keeping the focus on the same button when the grouping changes. */
  private relayout(width: number): void {
    const focused = this.focus === "editor" ? undefined : this.layout[this.focus.row]?.[this.focus.col]?.button;
    this.layout = layoutButtons(this.options, width);
    if (focused === undefined) {
      return;
    }

    this.layout.forEach((row, rowIndex) => {
      const col = row.findIndex((cell) => cell.button === focused);
      if (col >= 0) {
        this.focus = { row: rowIndex, col };
      }
    });
  }

  /** `Révision` chip (bg like rpiv's header badge, dialog-builder / tab-content-strategy.ts:114) then `Subject · Notion`. */
  private headerLine(width: number): string | undefined {
    const header = this.options.header;
    if (header === undefined) {
      return undefined;
    }

    const chip = this.theme.bg("selectedBg", this.theme.fg("text", ` ${CHIPS[header.kind]} `));
    const room = Math.max(0, width - EDGE - visibleWidth(` ${CHIPS[header.kind]} `) - 1);
    const topic = truncateToWidth(`${header.subject}${TOPIC_SEPARATOR}${header.title}`, room, "…");

    return `${" ".repeat(EDGE)}${chip} ${this.theme.fg("muted", topic)}`;
  }

  private renderButtonRow(row: readonly PlacedButton[], rowIndex: number): string {
    const cells = row.map((cell, col) => this.renderButton(cell.button, this.isFocusedButton(rowIndex, col)));

    return " ".repeat(EDGE) + cells.join(" ".repeat(BUTTON_GAP));
  }

  /** Focused: accent, bold, with the pointer. Idle: Envoyer in text color, the rest muted. */
  private renderButton(button: Button, focused: boolean): string {
    const label = labelOf(button, this.options);
    if (focused) {
      return this.theme.bold(this.theme.fg("accent", ACTIVE_POINTER + label));
    }

    return INACTIVE_POINTER + this.theme.fg(button === "send" ? "text" : "muted", label);
  }

  /** Same path for a tap and a shortcut. A hidden or empty control does nothing. */
  private press(button: Button): void {
    if (button === "send") {
      this.send(this.editor.getText());
    } else if (button === "hint" && this.options.hintsLeft > 0) {
      this.done({ kind: "hint" });
    } else if (button === "dont-know" || button === "stop") {
      this.done({ kind: button });
    }
  }

  private send(raw: string): void {
    const text = raw.trim();
    if (text === "") {
      return;
    }

    this.done({ kind: "answer", text });
  }
}
