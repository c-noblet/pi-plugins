/**
 * Pure state of one review session: which item is selected, which action the Owner chose for each, the
 * texts they typed, the current mode. A reducer, no I/O: the pi component only maps keys to actions and renders.
 *
 * Cursor: `0..order.length-1` are the items (sorted by attention tier, then severity), `order.length` is the "Submit batch" row.
 * Picking an action: left/right cycles the actions of the item, Enter confirms the highlighted one.
 */
import { ACTIONS, type ActionDef, type ActionId, actionForKey, actionsFor, type TextRole } from "./actions.ts";
import { type Finding, MAX_TEXT_CHARS, type Review, sanitizeText, SEVERITIES, type Severity } from "./schema.ts";
import { type Tier, type TierCounts, tierOf, tierRank } from "./tiers.ts";

export type EditTarget = TextRole | "note";

export type Mode =
  | { kind: "browse" }
  /** `pending`: the action to record once the text is saved (choosing it opened the editor). */
  | { kind: "edit"; target: EditTarget; pending?: ActionId }
  | { kind: "confirmSubmit" }
  | { kind: "confirmCancel" };

export interface ItemState {
  action?: ActionId;
  /** The comment / question that goes with a comment-role action (starts as the agent's planned comment). */
  comment: string;
  /** Whether the Owner changed the comment. */
  edited: boolean;
  /** The correction the Owner wants (Edit then fix, Request change). */
  correction: string;
  /** Where the Owner wants a sub-agent to look for more information (Investigate). */
  investigation: string;
  note: string;
  /** Show every agent section of an auto-tier item (they start reduced to the first two). */
  allSections: boolean;
}

export interface State {
  review: Review;
  /** Item ids sorted by tier (decide, skim, auto), then severity, then the agent's order. */
  order: string[];
  items: Record<string, ItemState>;
  cursor: number;
  /** Highlighted action of the current item: an index into its offered actions. */
  choice: number;
  /** Scroll of the sections area, in rows from the top. */
  scroll: number;
  /** Whether the auto-ignorable group is open in the list (collapsed by default, unless it is all there is). */
  autoExpanded: boolean;
  mode: Mode;
  /** One-line feedback shown in the footer until the next action. */
  notice?: string;
  outcome?: "submitted" | "cancelled";
}

export type Action =
  | { type: "move"; delta: number }
  | { type: "jump"; to: "first" | "last" }
  | { type: "scroll"; delta: number; max: number }
  /** Left / right: cycle the highlighted action. */
  | { type: "cycle"; delta: number }
  /** Enter: confirm the highlighted action (or submit, on the Submit row). */
  | { type: "enter" }
  /** A shortcut letter that selects an action directly. */
  | { type: "shortcut"; letter: string }
  /** `e`: edit the text of the highlighted action. */
  | { type: "editText" }
  | { type: "clear" }
  /** `z`: fold / unfold the auto-ignorable group of the list. */
  | { type: "toggleAuto" }
  /** `X`: ignore every still-undecided auto-tier item at once (never a decide / skim one). */
  | { type: "ignoreAuto" }
  /** `m`: show every section of the selected auto-tier item, or go back to the first two. */
  | { type: "toggleMore" }
  | { type: "beginNote" }
  | { type: "commitEdit"; text: string }
  | { type: "cancelEdit" }
  | { type: "submit" }
  | { type: "cancel" }
  /** Cancel without confirmation (the tool call was aborted). */
  | { type: "forceCancel" }
  | { type: "dismiss" };

export interface DecisionResult {
  id: string;
  kind: Finding["kind"];
  action: ActionId;
  /** false when the Owner never chose and the item defaulted to ignore. */
  explicit: boolean;
  /** Comment to post / question to ask, for the actions that carry one. */
  comment: string | null;
  /** Whether the Owner changed the comment from the agent's draft. */
  edited: boolean;
  /** The correction the Owner wants, for the actions that carry one. */
  correction: string | null;
  /** Where to look / what to find out, for Investigate. */
  investigation: string | null;
  note: string | null;
  /** true when the item lies outside every diff hunk: nothing may be posted on the forge for it. */
  noAnchor?: true;
}

export interface Counts {
  decided: number;
  pending: number;
  edited: number;
  noted: number;
  byAction: Partial<Record<ActionId, number>>;
}

/** Severities the Owner must decide explicitly: no silent default on high risk. */
const BLOCKING_SEVERITIES: readonly Severity[] = ["critical", "high"];

const severityRank = (severity: Severity) => SEVERITIES.indexOf(severity);

export function initState(review: Review): State {
  const sorted = review.findings
    .map((finding, index) => ({ finding, index }))
    .sort(
      (a, b) =>
        tierRank(tierOf(a.finding)) - tierRank(tierOf(b.finding)) ||
        severityRank(a.finding.severity) - severityRank(b.finding.severity) ||
        a.index - b.index,
    );

  // fromEntries defines own properties, so an agent-supplied id such as "__proto__" stays plain data.
  const items: Record<string, ItemState> = Object.fromEntries(
    review.findings.map((finding) => [
      finding.id,
      {
        comment: finding.plannedComment,
        edited: false,
        correction: "",
        investigation: "",
        note: "",
        allSections: false,
      },
    ]),
  );

  // Nothing to fold away when every item is auto-ignorable: the list opens with them shown.
  const autoExpanded = review.findings.every((finding) => tierOf(finding) === "auto");
  return {
    review,
    order: sorted.map((entry) => entry.finding.id),
    items,
    cursor: 0,
    choice: 0,
    scroll: 0,
    autoExpanded,
    mode: { kind: "browse" },
  };
}

export function findingById(state: State, id: string): Finding {
  const finding = state.review.findings.find((candidate) => candidate.id === id);
  if (finding === undefined) {
    throw new Error(`unknown finding id ${id}`);
  }
  return finding;
}

export function itemById(state: State, id: string): ItemState {
  const item = state.items[id];
  if (item === undefined) {
    throw new Error(`unknown finding id ${id}`);
  }
  return item;
}

export const onSubmitRow = (state: State): boolean => state.cursor >= state.order.length;

/** The selected item. Only call when not `onSubmitRow`. */
export function currentFinding(state: State): Finding {
  return findingById(state, state.order[state.cursor] ?? "");
}

export function currentItem(state: State): ItemState {
  return itemById(state, currentFinding(state).id);
}

/** Actions offered for the selected item (none on the Submit row). */
export function offeredActions(state: State): readonly ActionDef[] {
  return onSubmitRow(state) ? [] : actionsFor(state.review.scope, currentFinding(state).kind);
}

export function highlightedAction(state: State): ActionDef | undefined {
  return offeredActions(state)[state.choice];
}

const isUndecided = (state: State, id: string) => itemById(state, id).action === undefined;

export const tierOfId = (state: State, id: string): Tier => tierOf(findingById(state, id));

/** Whether the list shows the item at `index` of `order` (an auto-tier item is hidden while its group is folded). */
export const isVisibleIndex = (state: State, index: number): boolean =>
  state.autoExpanded || tierOfId(state, state.order[index] ?? "") !== "auto";

/** Cursor positions the list shows, in order, ending with the Submit row. */
export function visibleCursors(state: State): number[] {
  const shown = state.order.flatMap((_, index) => (isVisibleIndex(state, index) ? [index] : []));
  return [...shown, state.order.length];
}

/** Undecided items per tier (decided and ignored ones drop out). */
export function undecidedByTier(state: State): TierCounts {
  const result: TierCounts = { decide: 0, skim: 0, auto: 0 };
  for (const id of state.order) {
    if (isUndecided(state, id)) {
      result[tierOfId(state, id)] += 1;
    }
  }
  return result;
}

/** Ids of the undecided decide-tier items, in list order. */
export const undecidedToDecide = (state: State): string[] =>
  state.order.filter((id) => isUndecided(state, id) && tierOfId(state, id) === "decide");

export const tierItemCount = (state: State, tier: Tier): number =>
  state.order.filter((id) => tierOfId(state, id) === tier).length;

export function counts(state: State): Counts {
  const result: Counts = { decided: 0, pending: 0, edited: 0, noted: 0, byAction: {} };
  for (const id of state.order) {
    const item = itemById(state, id);
    if (item.action === undefined) {
      result.pending += 1;
    } else {
      result.decided += 1;
      result.byAction[item.action] = (result.byAction[item.action] ?? 0) + 1;
    }
    result.edited += item.edited ? 1 : 0;
    result.noted += item.note === "" ? 0 : 1;
  }
  return result;
}

/** Decisions in the agent's input order. Items the Owner never decided come back as an unflagged-explicit ignore. */
export function toDecisions(state: State): DecisionResult[] {
  return state.review.findings.map((finding) => {
    const item = itemById(state, finding.id);
    const action = item.action ?? "ignore";
    const role = ACTIONS[action].role;
    const noAnchor = state.review.unanchored?.includes(finding.id) === true;
    return {
      id: finding.id,
      kind: finding.kind,
      action,
      explicit: item.action !== undefined,
      comment: role === "comment" && !noAnchor ? item.comment : null,
      edited: role === "comment" && item.edited,
      correction: role === "correction" ? item.correction : null,
      investigation: role === "investigation" ? item.investigation : null,
      note: item.note === "" ? null : item.note,
      ...(noAnchor ? { noAnchor: true as const } : {}),
    };
  });
}

/** Body of the first `fix` section: what "Edit then fix" starts with when the Owner has typed nothing yet. */
function fixSuggestion(finding: Finding): string {
  return finding.sections.find((section) => section.tone === "fix")?.body ?? "";
}

/** What the editor starts with for the given target. */
export function editInitialText(state: State, target: EditTarget): string {
  const item = currentItem(state);
  switch (target) {
    case "comment":
      return item.comment;
    case "correction":
      if (item.correction !== "") {
        return item.correction;
      }
      if (state.mode.kind === "edit" && state.mode.pending === "fix_change") {
        return fixSuggestion(currentFinding(state));
      }
      // Request change (change items) starts from the "Question to ask" text.
      return currentFinding(state).kind === "change" ? item.comment : fixSuggestion(currentFinding(state));
    case "investigation":
      // Starts from the planned question ("Question to ask" / "Planned comment") so the brief only has to be sharpened.
      return item.investigation !== "" ? item.investigation : item.comment;
    case "note":
      return item.note;
    default: {
      const unreachable: never = target;
      return unreachable;
    }
  }
}

function hasWork(state: State): boolean {
  return Object.values(state.items).some((item) => item.action !== undefined || item.edited || item.note !== "");
}

/** Where the highlight starts for an item: its chosen action, else the first one. */
function choiceFor(state: State, cursor: number): number {
  if (cursor >= state.order.length) {
    return 0;
  }
  const finding = findingById(state, state.order[cursor] ?? "");
  const chosen = itemById(state, finding.id).action;
  const index = actionsFor(state.review.scope, finding.kind).findIndex((action) => action.id === chosen);
  return Math.max(0, index);
}

function moveTo(state: State, cursor: number): State {
  const clamped = Math.max(0, Math.min(state.order.length, cursor));
  if (clamped === state.cursor) {
    return { ...state, notice: undefined };
  }
  return { ...state, cursor: clamped, choice: choiceFor(state, clamped), scroll: 0, notice: undefined };
}

/** Next undecided item after the cursor, wrapping to the top; falls back to the Submit row when all are decided. */
function advance(state: State): State {
  const total = state.order.length;
  for (let step = 1; step < total; step += 1) {
    const index = (state.cursor + step) % total;
    if (isVisibleIndex(state, index) && isUndecided(state, state.order[index] ?? "")) {
      return moveTo(state, index);
    }
  }
  return moveTo(state, total);
}

const cleanEdit = (text: string): string => sanitizeText(text).trim().slice(0, MAX_TEXT_CHARS);

function updateCurrent(state: State, patch: Partial<ItemState>): State {
  const id = currentFinding(state).id;
  return { ...state, items: { ...state.items, [id]: { ...itemById(state, id), ...patch } } };
}

const browse: Mode = { kind: "browse" };

/** Record `action` for the selected item, or open the editor first when the action asks for text. */
function applyAction(state: State, action: ActionDef): State {
  if (onSubmitRow(state)) {
    return { ...state, notice: "Select an item first" };
  }
  if (action.prompt === "always" && action.role !== undefined) {
    return { ...state, mode: { kind: "edit", target: action.role, pending: action.id }, notice: undefined };
  }
  return advance({ ...updateCurrent(state, { action: action.id }), mode: browse, notice: undefined });
}

function editText(state: State): State {
  const highlighted = highlightedAction(state);
  if (highlighted === undefined) {
    return { ...state, notice: "Select an item first" };
  }
  if (highlighted.role !== undefined) {
    return { ...state, mode: { kind: "edit", target: highlighted.role, pending: highlighted.id }, notice: undefined };
  }
  const editFix = offeredActions(state).find((action) => action.id === "edit_fix");
  if (editFix !== undefined) {
    return applyAction(state, editFix);
  }
  return { ...state, notice: `"${highlighted.label}" has no text to edit: highlight an action that has one` };
}

function enter(state: State): State {
  if (onSubmitRow(state)) {
    return submit(state);
  }
  const highlighted = highlightedAction(state);
  return highlighted === undefined ? state : applyAction({ ...state, mode: browse }, highlighted);
}

function shortcut(state: State, letter: string): State {
  const action = actionForKey(letter, offeredActions(state));
  if (action === undefined) {
    return { ...state, notice: undefined };
  }
  return applyAction({ ...state, mode: browse, choice: offeredActions(state).indexOf(action) }, action);
}

function commitEdit(state: State, text: string): State {
  if (state.mode.kind !== "edit") {
    return state;
  }
  const { target, pending } = state.mode;
  const cleaned = cleanEdit(text);

  if (target === "note") {
    return { ...updateCurrent(state, { note: cleaned }), mode: browse, notice: undefined };
  }

  if (cleaned === "") {
    const notice =
      target === "comment"
        ? "Comment can't be empty: kept the previous one"
        : target === "investigation"
          ? "Say what to look for and where: nothing recorded"
          : "Describe the wanted change: nothing recorded";
    return { ...state, mode: browse, notice };
  }

  const actionId = pending ?? highlightedAction(state)?.id;
  const patch: Partial<ItemState> =
    target === "comment"
      ? { comment: cleaned, edited: cleaned !== currentFinding(state).plannedComment.trim() }
      : target === "investigation"
        ? { investigation: cleaned }
        : { correction: cleaned };
  return advance({
    ...updateCurrent(state, { ...patch, ...(actionId === undefined ? {} : { action: actionId }) }),
    mode: browse,
    notice: undefined,
  });
}

function submit(state: State): State {
  const blocking = state.order.findIndex(
    (id) => isUndecided(state, id) && BLOCKING_SEVERITIES.includes(findingById(state, id).severity),
  );
  if (blocking !== -1) {
    const id = state.order[blocking] ?? "";
    return {
      ...moveTo({ ...state, mode: browse }, blocking),
      notice: `Decide ${id} (${findingById(state, id).severity}) first: no default on high risk`,
    };
  }
  if (counts(state).pending > 0 && state.mode.kind !== "confirmSubmit") {
    return { ...state, mode: { kind: "confirmSubmit" }, notice: undefined };
  }
  return { ...state, mode: browse, notice: undefined, outcome: "submitted" };
}

function cancel(state: State): State {
  if (state.mode.kind === "confirmCancel" || !hasWork(state)) {
    return { ...state, mode: browse, outcome: "cancelled" };
  }
  return { ...state, mode: { kind: "confirmCancel" }, notice: undefined };
}

/** Step over the rows the list shows: folded items are skipped. */
function move(state: State, delta: number): State {
  const shown = visibleCursors(state);
  const position = shown.findIndex((cursor) => cursor >= state.cursor);
  const target = Math.max(0, Math.min(shown.length - 1, (position === -1 ? shown.length - 1 : position) + delta));
  return moveTo(state, shown[target] ?? state.cursor);
}

function toggleAuto(state: State): State {
  if (tierItemCount(state, "auto") === 0) {
    return { ...state, notice: "No auto-ignorable items" };
  }
  const next: State = { ...state, autoExpanded: !state.autoExpanded, notice: undefined };
  if (next.autoExpanded || isVisibleIndex(next, next.cursor) || onSubmitRow(next)) {
    return next;
  }
  // The cursor was inside the group that just folded: land on the closest item above, else the Submit row.
  const above = visibleCursors(next).filter((cursor) => cursor < next.cursor && cursor < next.order.length);
  return moveTo(next, above[above.length - 1] ?? next.order.length);
}

function ignoreAuto(state: State): State {
  const ids = state.order.filter(
    (id) => tierOfId(state, id) === "auto" && findingById(state, id).kind !== "change" && isUndecided(state, id),
  );
  if (ids.length === 0) {
    return { ...state, notice: "No undecided auto-ignorable findings" };
  }
  const items = { ...state.items };
  for (const id of ids) {
    items[id] = { ...itemById(state, id), action: "ignore" };
  }
  const plural = ids.length === 1 ? "item" : "items";
  return {
    ...state,
    items,
    choice: choiceFor({ ...state, items }, state.cursor),
    notice: `${ids.length} auto-ignorable ${plural} ignored`,
  };
}

function toggleMore(state: State): State {
  if (onSubmitRow(state)) {
    return { ...state, notice: "Select an item first" };
  }
  if (tierOf(currentFinding(state)) !== "auto") {
    return { ...state, notice: "All sections are already shown for this item" };
  }
  return { ...updateCurrent(state, { allSections: !currentItem(state).allSections }), scroll: 0, notice: undefined };
}

function cycle(state: State, delta: number): State {
  const total = offeredActions(state).length;
  if (total === 0) {
    return state;
  }
  return { ...state, choice: (state.choice + delta + total) % total, notice: undefined };
}

export function reduce(state: State, action: Action): State {
  switch (action.type) {
    case "move":
      return move(state, action.delta);
    case "jump":
      return moveTo(
        { ...state, mode: browse },
        action.to === "first" ? (visibleCursors(state)[0] ?? 0) : state.order.length,
      );
    case "scroll":
      return { ...state, scroll: Math.max(0, Math.min(action.max, state.scroll + action.delta)) };
    case "cycle":
      return cycle(state, action.delta);
    case "enter":
      return enter(state);
    case "shortcut":
      return shortcut(state, action.letter);
    case "editText":
      return editText(state);
    case "clear":
      return onSubmitRow(state) ? state : { ...updateCurrent(state, { action: undefined }), notice: undefined };
    case "toggleAuto":
      return toggleAuto(state);
    case "ignoreAuto":
      return ignoreAuto(state);
    case "toggleMore":
      return toggleMore(state);
    case "beginNote":
      return onSubmitRow(state)
        ? { ...state, notice: "Select an item first" }
        : { ...state, mode: { kind: "edit", target: "note" }, notice: undefined };
    case "commitEdit":
      return commitEdit(state, action.text);
    case "cancelEdit":
      return { ...state, mode: browse };
    case "submit":
      return submit(state);
    case "cancel":
      return cancel(state);
    case "forceCancel":
      return { ...state, mode: browse, outcome: "cancelled" };
    case "dismiss":
      return { ...state, mode: browse, notice: undefined };
    default: {
      const unreachable: never = action;
      return unreachable;
    }
  }
}
