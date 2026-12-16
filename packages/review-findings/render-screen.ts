/**
 * Whole-screen renderer: title, findings list, detail pane (one scroll area of titled sections: the agent's,
 * then the Owner's own texts), footer. Pure: given the state, a size and a palette it returns lines. The pi component only feeds it.
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import type { Palette } from "./palette.ts";
import type { Finding, Section, Tone } from "./schema.ts";

import { ACTIONS, type ActionDef } from "./actions.ts";
import { osc8 } from "./file-context.ts";
import { chooseLayout } from "./layout.ts";
import {
  counts,
  currentFinding,
  findingById,
  isVisibleIndex,
  itemById,
  offeredActions,
  onSubmitRow,
  type State,
  tierItemCount,
  undecidedByTier,
  undecidedToDecide,
} from "./state.ts";
import { budgetLine, TIER_LABELS, type Tier, tierOf } from "./tiers.ts";

export interface ScreenInput {
  state: State;
  width: number;
  height: number;
  palette: Palette;
  /** Lines of the inline editor, pinned at the bottom of the detail pane while editing. */
  editorLines?: readonly string[];
  /** Where a click on the finding's path should go (an OSC 8 target), if anywhere. */
  linkOf?: (finding: Finding) => string | undefined;
}

/** A rectangle of the screen in component-local cells. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Screen {
  lines: string[];
  /** Largest scroll of the sections area, in rows. */
  maxScroll: number;
  /** Visible rows of the sections area (PgUp/PgDn step). */
  pageSize: number;
  /** Where the wheel scrolls the sections. Empty box (height 0) when there is nothing to scroll. */
  scrollBox: Box;
}

const MIN_BODY_ROWS = 6;
const STACKED_LIST_MAX_ROWS = 6;
const STACKED_LIST_MIN_ROWS = 2;
const SEVERITY_TAGS = { critical: "CRIT", high: "HIGH", medium: "MED ", low: "LOW ", info: "INFO" } as const;
const ELLIPSIS = "…";
/** Agent sections an auto-tier item shows until the Owner asks for more. */
const AUTO_SECTIONS = 2;

const NARROW_WIDTH = 80;
const EDIT_HINTS = "Enter save · Shift+Enter newline · Ctrl+G $EDITOR · Esc cancel edit";
const SUBMIT_ROW_LABEL = "Submit batch";

function browseHints(width: number): string {
  return width < NARROW_WIDTH
    ? "←→ action · Enter confirm · ↑↓ item · n note · z fold · X ignore auto · m more · s submit · Esc"
    : "←→ action · Enter confirm · ↑↓ item · e edit text · n note · z fold auto · X ignore all auto · m more sections · s submit · PgUp/PgDn scroll · Esc cancel";
}

/** Truncate then pad to exactly `width` columns. */
function fit(line: string, width: number): string {
  return truncateToWidth(line, width, ELLIPSIS, true);
}

function wrapParagraphs(text: string, width: number): string[] {
  return text
    .split("\n")
    .flatMap((paragraph) => (paragraph === "" ? [""] : wrapTextWithAnsi(paragraph, Math.max(1, width))));
}

function moodMarker(action: ActionDef | undefined, palette: Palette): string {
  if (action === undefined) {
    return palette.dim("○");
  }
  switch (action.mood) {
    case "act":
      return palette.success("●");
    case "todo":
      return palette.accent("◆");
    case "done":
      return palette.success("✓");
    case "skip":
      return palette.dim("–");
    default: {
      const unreachable: never = action.mood;
      return unreachable;
    }
  }
}

function statusMarker(state: State, id: string, palette: Palette): string {
  const chosen = itemById(state, id).action;
  return moodMarker(chosen === undefined ? undefined : ACTIONS[chosen], palette);
}

/** Last path segments that fit, prefixed with an ellipsis when cut. */
function pathTail(path: string, width: number): string {
  if (width <= 0) {
    return "";
  }
  if (visibleWidth(path) <= width) {
    return path;
  }
  if (width <= 1) {
    return ELLIPSIS;
  }
  // Keep the tail: drop leading characters until the rest fits (column-aware, not UTF-16 units).
  const chars = [...path];
  let start = 0;
  while (start < chars.length && visibleWidth(chars.slice(start).join("")) > width - 1) {
    start += 1;
  }
  return `${ELLIPSIS}${chars.slice(start).join("")}`;
}

function listRow(state: State, index: number, width: number, palette: Palette): string {
  const id = state.order[index] ?? "";
  const finding = findingById(state, id);
  const item = itemById(state, id);
  const selected = index === state.cursor;

  const flags = `${item.edited ? " ✎" : ""}${item.note === "" ? "" : " ✉"}`;
  const kindTag = finding.kind === "change" ? palette.warning("Δ") : " ";
  const head = `${selected ? "›" : " "} ${statusMarker(state, id, palette)} ${palette.severity(finding.severity, SEVERITY_TAGS[finding.severity])} ${kindTag}${id} `;
  const location = pathTail(`${finding.file}:${finding.startLine}`, width - visibleWidth(head) - visibleWidth(flags));
  const row = fit(`${head}${palette.muted(location)}${flags}`, width);
  return selected ? palette.selected(palette.bold(row)) : row;
}

/** Window of `size` rows around the cursor. */
function windowStart(cursor: number, total: number, size: number): number {
  if (total <= size) {
    return 0;
  }
  return Math.max(0, Math.min(total - size, cursor - Math.floor(size / 2)));
}

function submitRow(state: State, width: number, palette: Palette): string {
  const tally = counts(state);
  const selected = onSubmitRow(state);
  const row = fit(
    `${selected ? "›" : " "} ${palette.accent("▶")} ${SUBMIT_ROW_LABEL} ${palette.muted(`${tally.decided}/${state.order.length}`)}`,
    width,
  );
  return selected ? palette.selected(palette.bold(row)) : row;
}

/** What the list shows, top to bottom: a heading per non-empty tier, its items (none while the auto group is folded), then Submit. */
type ListRow = { kind: "heading"; tier: Tier } | { kind: "item"; index: number } | { kind: "submit" };

function listRows(state: State): ListRow[] {
  const rows: ListRow[] = [];
  let current: Tier | undefined;
  state.order.forEach((id, index) => {
    const tier = tierOf(findingById(state, id));
    if (tier !== current) {
      current = tier;
      rows.push({ kind: "heading", tier });
    }
    if (isVisibleIndex(state, index)) {
      rows.push({ kind: "item", index });
    }
  });
  return [...rows, { kind: "submit" }];
}

function headingRow(state: State, tier: Tier, width: number, palette: Palette): string {
  const label = `${TIER_LABELS[tier]} (${tierItemCount(state, tier)})`;
  if (tier !== "auto") {
    return fit(palette.bold(label), width);
  }
  return fit(
    state.autoExpanded
      ? `${palette.dim("▾")} ${palette.bold(label)}${palette.dim(" · z fold")}`
      : palette.dim(`▸ ${label} · z expand`),
    width,
  );
}

/** Display row of the cursor, so the window follows it. */
function cursorRow(state: State, rows: readonly ListRow[]): number {
  const found = rows.findIndex((row) =>
    row.kind === "item" ? row.index === state.cursor : row.kind === "submit" && onSubmitRow(state),
  );
  return Math.max(0, found);
}

function listBlock(state: State, width: number, rows: number, palette: Palette): string[] {
  const items = state.order.length;
  const display = listRows(state);
  const total = display.length;
  const visible = Math.max(1, rows - 1);
  const start = windowStart(cursorRow(state, display), total, visible);
  const label = fit(
    palette.bold(`Review (${items})`) +
      (total > visible ? palette.dim(` ${start + 1}-${Math.min(total, start + visible)}`) : ""),
    width,
  );
  const body = display.slice(start, start + visible).map((row) => {
    switch (row.kind) {
      case "heading":
        return headingRow(state, row.tier, width, palette);
      case "item":
        return listRow(state, row.index, width, palette);
      case "submit":
        return submitRow(state, width, palette);
      default: {
        const unreachable: never = row;
        return unreachable;
      }
    }
  });
  return [label, ...body];
}

/** Bar colour by tone: info grey, risk warning, fix success. */
function barPaint(tone: Tone, palette: Palette): (text: string) => string {
  switch (tone) {
    case "info":
      return palette.dim;
    case "risk":
      return palette.warning;
    case "fix":
      return palette.success;
    default: {
      const unreachable: never = tone;
      return unreachable;
    }
  }
}

/** Bold title line, then the Markdown body behind a left bar coloured by tone. */
function sectionBlock(section: Section, width: number, palette: Palette): string[] {
  const bar = `${barPaint(section.tone, palette)("│")} `;
  const body = palette.markdown?.(section.body, width) ?? wrapParagraphs(section.body, width);
  return [palette.bold(section.title), ...body.map((line) => `${bar}${line}`)];
}

function submitSummary(input: ScreenInput, width: number): string[] {
  const { state, palette } = input;
  const tally = counts(state);
  const lines = [palette.bold(palette.accent("Submit batch")), ""];
  lines.push(
    `${tally.decided} of ${state.order.length} items have an action${tally.pending > 0 ? `, ${tally.pending} will be ignored` : ""}.`,
    "",
  );
  for (const action of Object.values(ACTIONS)) {
    const count = tally.byAction[action.id];
    if (count !== undefined) {
      lines.push(`${moodMarker(action, palette)} ${action.label}: ${count}`);
    }
  }
  const toDecide = undecidedToDecide(state);
  if (toDecide.length > 0) {
    lines.push(
      "",
      palette.warning(
        `${toDecide.length} undecided to-decide item${toDecide.length === 1 ? "" : "s"}: ${toDecide.join(", ")}`,
      ),
    );
  }
  const open = state.order.filter((id) => itemById(state, id).action === undefined);
  if (open.length > 0) {
    lines.push("", palette.warning(`Undecided: ${open.join(", ")}`));
  }
  lines.push("", palette.muted("Enter or s submits the batch. Esc goes back to the items."));
  return lines.flatMap((line) => wrapParagraphs(line, width));
}

/** Columns of left padding inside the detail pane: text does not touch the separator. */
const PAD = 1;
const PAD_TEXT = " ".repeat(PAD);
const MIN_CONTENT_ROWS = 4;
const HEADER_ROWS = 3;

/** The agent's sections the detail shows: an auto-tier item starts with the first two, `hidden` counts the rest. */
function agentSections(input: ScreenInput, finding: Finding): { shown: Section[]; hidden: number } {
  const reduced = tierOf(finding) === "auto" && !itemById(input.state, finding.id).allSections;
  const shown = reduced ? finding.sections.slice(0, AUTO_SECTIONS) : finding.sections;
  return { shown, hidden: finding.sections.length - shown.length };
}

/** The Owner's own texts as sections, in a fixed order. */
function ownSections(input: ScreenInput, finding: Finding): Section[] {
  const item = itemById(input.state, finding.id);
  const own: Section[] = [];
  if (item.comment !== "") {
    const title = finding.kind === "change" ? "Question to ask" : "Planned comment";
    own.push({ title: item.edited ? `${title} (edited)` : title, body: item.comment, tone: "info" });
  }
  if (item.correction !== "") {
    own.push({ title: "Wanted correction", body: item.correction, tone: "info" });
  }
  if (item.investigation !== "") {
    own.push({ title: "Investigation brief", body: item.investigation, tone: "info" });
  }
  if (item.note !== "") {
    own.push({ title: "Note", body: item.note, tone: "info" });
  }
  return own;
}

/** Every section wrapped to the detail width, separated by a blank row: the agent's, a dim "more" line when some are hidden, then the Owner's. */
function detailRows(input: ScreenInput, finding: Finding, width: number): string[] {
  const inner = Math.max(1, width - 2 * PAD - 2);
  const { shown, hidden } = agentSections(input, finding);
  const blocks = [...shown, ...ownSections(input, finding)].map((section) =>
    sectionBlock(section, inner, input.palette),
  );
  if (hidden > 0) {
    blocks.splice(shown.length, 0, [
      input.palette.dim(`+${hidden} more section${hidden === 1 ? "" : "s"} · m show all`),
    ]);
  }
  return blocks.flatMap((block, index) => (index === 0 ? block : ["", ...block])).map((line) => `${PAD_TEXT}${line}`);
}

/** Greedy wrap of already styled `chips` (with their visible width) into rows of at most `width` columns. */
function chipRows(chips: { text: string; width: number }[], width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let used = 0;
  for (const chip of chips) {
    if (used > 0 && used + 1 + chip.width > width) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += `${used === 0 ? "" : " "}${chip.text}`;
    used += (used === 0 ? 0 : 1) + chip.width;
  }
  return row === "" ? rows : [...rows, row];
}

/** The action chips of the selected item, ← → cycle them, Enter confirms the highlighted one. */
function actionRows(input: ScreenInput, finding: Finding, width: number): string[] {
  const { state, palette } = input;
  const chosen = itemById(state, finding.id).action;
  const chips = offeredActions(state).map((action, index) => {
    const focused = index === state.choice;
    // Pills: the fill shows the state; ✓ marks the chosen action.
    const label = `  ${action.id === chosen ? "✓ " : ""}${action.label}  `;
    const buttonState = focused
      ? "focus"
      : action.id === chosen
        ? "chosen"
        : action.mood === "skip"
          ? "danger"
          : "idle";
    return { text: palette.button(buttonState, label), width: visibleWidth(label) };
  });
  const rows = chipRows(chips, Math.max(1, width - PAD - 2));
  return rows.map((row, i) =>
    fit(`${PAD_TEXT}${i === 0 ? palette.dim("‹") : " "}${row}${i === rows.length - 1 ? palette.dim("›") : ""}`, width),
  );
}

function detailHeader(input: ScreenInput, finding: Finding, width: number, scrollInfo: string): string[] {
  const { state, palette } = input;
  const meta = [
    finding.zone === undefined ? undefined : `zone ${finding.zone}`,
    finding.lane === undefined ? undefined : `lane ${finding.lane}`,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
  const badge =
    finding.kind === "change"
      ? palette.badge("change", " Δ RISKY CHANGE · to validate ")
      : palette.badge("finding", " FINDING · problem found ");
  const title = `${PAD_TEXT}${statusMarker(state, finding.id, palette)} ${palette.bold(finding.id)} ${badge} ${palette.severity(finding.severity, finding.severity.toUpperCase())}${meta === "" ? "" : palette.muted(` · ${meta}`)}`;

  const location = `${finding.file}:${finding.startLine}${finding.endLine === finding.startLine ? "" : `-${finding.endLine}`}`;
  const room = Math.max(1, width - PAD - (scrollInfo === "" ? 0 : visibleWidth(scrollInfo) + 1));
  // Truncate before wrapping in the hyperlink: a cut-off OSC 8 sequence would leave the rest of the row linked.
  const label = palette.accent(pathTail(location, room));
  const url = input.linkOf?.(finding);
  const path = url === undefined ? label : osc8(label, url);
  const second =
    scrollInfo === "" ? `${PAD_TEXT}${path}` : `${fit(`${PAD_TEXT}${path}`, room + PAD)} ${palette.dim(scrollInfo)}`;
  return [fit(title, width), fit(second, width), " ".repeat(width)];
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const rangeLabel = (start: number, shown: number, total: number, atEnd: boolean) =>
  `${start + 1}-${start + shown}/${total}${atEnd ? "" : " ▼"}${start > 0 ? " ▲" : ""}`;

interface Pane {
  lines: string[];
  maxScroll: number;
  /** Rows of the sections area. */
  pageSize: number;
  /** Pane-relative row span of the scrollable content. */
  scroll: { top: number; rows: number };
}

function detailPane(input: ScreenInput, width: number, height: number): Pane {
  const none = { top: 0, rows: 0 };
  if (onSubmitRow(input.state)) {
    const content = submitSummary(input, width - 2 * PAD).map((line) => `${PAD_TEXT}${line}`);
    const lines = content.slice(0, height).map((line) => fit(line, width));
    while (lines.length < height) {
      lines.push(" ".repeat(width));
    }
    return { lines, maxScroll: 0, pageSize: height, scroll: none };
  }

  const { state, palette } = input;
  const finding = currentFinding(state);
  const actions = actionRows(input, finding, width);

  // A tall editor must not push the screen past `height`: keep at least a few rows of content.
  const pinned = (input.editorLines ?? []).slice(
    0,
    Math.max(1, height - HEADER_ROWS - 1 - actions.length - MIN_CONTENT_ROWS),
  );
  const contentRows = Math.max(1, height - HEADER_ROWS - 1 - actions.length - pinned.length);

  // One scrollable area: every section, agent's first.
  const rows = detailRows(input, finding, width);
  const rule = fit(palette.dim("─".repeat(Math.max(1, width))), width);

  const maxTop = Math.max(0, rows.length - contentRows);
  const top = clamp(state.scroll, 0, maxTop);
  const view = rows.slice(top, top + contentRows);
  const info = rows.length > contentRows ? rangeLabel(top, view.length, rows.length, top >= maxTop) : "";

  const lines = [...detailHeader(input, finding, width, info), ...view.map((line) => fit(line, width))];
  while (lines.length < HEADER_ROWS + contentRows) {
    lines.push(" ".repeat(width));
  }
  lines.push(rule, ...actions, ...pinned.map((line) => fit(line, width)));
  while (lines.length < height) {
    lines.push(" ".repeat(width));
  }

  return {
    // Too tight: cut from the top (header, sections), never the action row at the bottom.
    lines: lines.slice(Math.max(0, lines.length - height)),
    maxScroll: maxTop,
    pageSize: contentRows,
    scroll: { top: HEADER_ROWS, rows: contentRows },
  };
}

function footer(input: ScreenInput, width: number): string[] {
  const { state, palette } = input;
  const tally = counts(state);
  const status = `${palette.success(`✓${tally.decided}`)} ${palette.dim(`○${tally.pending}`)}`;

  switch (state.mode.kind) {
    case "confirmSubmit":
      return [
        fit(
          palette.warning(
            `${tally.pending} undecided item${tally.pending === 1 ? "" : "s"} will be ignored. s/Enter submit · any other key goes back`,
          ),
          width,
        ),
      ];
    case "confirmCancel":
      return [
        fit(
          palette.warning(
            "Discard all decisions and cancel the review? Esc again to discard · any other key goes back",
          ),
          width,
        ),
      ];
    case "edit":
    case "browse": {
      const hints = state.mode.kind === "edit" ? EDIT_HINTS : browseHints(width);
      const notice = state.notice === undefined ? [] : [fit(palette.warning(state.notice), width)];
      const wrapped = wrapTextWithAnsi(`${status}  ${palette.muted(hints)}`, Math.max(1, width));
      return [...notice, ...wrapped.map((line) => fit(line, width))];
    }
    default: {
      const unreachable: never = state.mode;
      return unreachable;
    }
  }
}

function header(input: ScreenInput, width: number): string[] {
  const { palette, state } = input;
  const lines = [fit(`${palette.bold(palette.accent("Review"))} ${palette.bold(state.review.title)}`, width)];
  if (state.review.context !== undefined) {
    lines.push(fit(palette.muted(state.review.context.split("\n")[0] ?? ""), width));
  }
  return [...lines, fit(palette.muted(budgetLine(undecidedByTier(state))), width)];
}

const boxOf = (span: { top: number; rows: number }, x: number, y: number, width: number): Box => ({
  x,
  y: y + span.top,
  width,
  height: span.rows,
});

export function renderScreen(input: ScreenInput): Screen {
  const width = Math.max(1, input.width);
  const { palette } = input;
  const layout = chooseLayout(width);

  const top = header(input, width);
  const bottom = footer(input, width);
  const rule = palette.dim("─".repeat(width));
  const bodyRows = Math.max(MIN_BODY_ROWS, input.height - top.length - bottom.length - 2);

  let body: string[];
  let detail: Pane;
  let scrollBox: Box;
  const bodyTop = top.length + 1;

  if (layout.kind === "split") {
    const list = listBlock(input.state, layout.listWidth, bodyRows, palette);
    detail = detailPane(input, layout.detailWidth, bodyRows);
    const pane = detail;
    const separator = palette.dim("│");
    body = Array.from({ length: Math.max(bodyRows, list.length) }, (_, i) => {
      const left = fit(list[i] ?? "", layout.listWidth);
      return `${left}${separator}${pane.lines[i] ?? " ".repeat(layout.detailWidth)}`;
    });
    const x = layout.listWidth + 1;
    scrollBox = boxOf(detail.scroll, x, bodyTop, layout.detailWidth);
  } else {
    const listRows = Math.max(STACKED_LIST_MIN_ROWS, Math.min(STACKED_LIST_MAX_ROWS, Math.floor(bodyRows / 3)));
    const list = listBlock(input.state, width, listRows, palette);
    detail = detailPane(input, width, Math.max(MIN_BODY_ROWS - 1, bodyRows - list.length - 1));
    body = [...list, rule, ...detail.lines];
    scrollBox = boxOf(detail.scroll, 0, bodyTop + list.length + 1, width);
  }

  return {
    lines: [...top, rule, ...body, rule, ...bottom],
    maxScroll: detail.maxScroll,
    pageSize: detail.pageSize,
    scrollBox,
  };
}
