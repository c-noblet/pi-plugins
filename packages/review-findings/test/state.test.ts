import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Scope } from "../actions.ts";
import type { Finding, Review } from "../schema.ts";

import {
  type Action,
  counts,
  currentFinding,
  editInitialText,
  highlightedAction,
  initState,
  offeredActions,
  onSubmitRow,
  reduce,
  type State,
  toDecisions,
  visibleCursors,
} from "../state.ts";

const make = (id: string, severity: Finding["severity"], extra: Partial<Finding> = {}): Finding => ({
  id,
  kind: "finding",
  severity,
  file: `src/${id}.ts`,
  startLine: 1,
  endLine: 1,
  sections: [{ title: "Overview", body: "ov", tone: "info" }],
  plannedComment: `comment ${id}`,
  ...extra,
});

const reviewOf = (scope: Scope): Review => ({
  title: "MR !1",
  scope,
  findings: [
    make("L1", "low"),
    make("C1", "critical"),
    make("M1", "medium"),
    make("H1", "high"),
    make("X1", "medium", {
      kind: "change",
      sections: [
        { title: "Overview", body: "ov", tone: "info" },
        { title: "Fix", body: "first fix", tone: "fix" },
        { title: "Fix 2", body: "second fix", tone: "fix" },
      ],
    }),
  ],
});

const start = (scope: Scope = "mr"): State => initState(reviewOf(scope));
const run = (state: State, ...actions: Action[]): State => actions.reduce(reduce, state);
const idAtCursor = (state: State) => currentFinding(state).id;
const labels = (state: State) => offeredActions(state).map((a) => a.id);

const down = (n = 1): Action[] => Array.from({ length: n }, () => ({ type: "move", delta: 1 }) as const);
const right = (n = 1): Action[] => Array.from({ length: n }, () => ({ type: "cycle", delta: 1 }) as const);

describe("initState", () => {
  it("sorts items by severity, keeping input order inside a severity", () => {
    assert.deepEqual(start().order, ["C1", "H1", "M1", "X1", "L1"]);
  });

  it("starts on the first item with the first action highlighted", () => {
    const state = start();
    assert.equal(idAtCursor(state), "C1");
    assert.equal(state.choice, 0);
    assert.equal(state.mode.kind, "browse");
  });
});

describe("scroll", () => {
  it("is clamped between 0 and the max the renderer reported, and reset when the item changes", () => {
    const state = start();
    assert.equal(reduce(state, { type: "scroll", delta: 5, max: 3 }).scroll, 3);
    assert.equal(reduce(state, { type: "scroll", delta: -5, max: 3 }).scroll, 0);
    assert.equal(reduce({ ...state, scroll: 2 }, { type: "move", delta: 1 }).scroll, 0);
  });
});

describe("fix pre-fill", () => {
  it("is empty when no section has the fix tone", () => {
    assert.equal(editInitialText(run(start("local")), "correction"), "");
  });
});

describe("fix on a change item", () => {
  it("opens the correction editor prefilled with the fix section", () => {
    const base = run(start("mr"), ...down(3));
    const finding = currentFinding(base);
    const withFix = base;
    const state = run(withFix, { type: "shortcut", letter: "m" });
    assert.deepEqual(state.mode, { kind: "edit", target: "correction", pending: "fix_change" });
    assert.equal(editInitialText(state, "correction"), "first fix");
    const saved = run(state, { type: "commitEdit", text: "split it in two" });
    assert.equal(toDecisions(saved).find((d) => d.id === finding.id)?.action, "fix_change");
  });
});

describe("offered actions", () => {
  it("depends on scope and kind", () => {
    assert.deepEqual(labels(start("mr")), ["comment", "fix", "edit_fix", "comment_fix", "ignore", "investigate"]);
    assert.deepEqual(labels(start("local")), ["fix", "todo", "ignore", "edit_fix", "investigate"]);
    assert.deepEqual(labels(run(start("mr"), ...down(3))), [
      "understood",
      "ask",
      "request_change",
      "fix_change",
      "todo",
      "investigate",
    ]);
  });

  it("are none on the Submit row", () => {
    const state = run(start(), { type: "jump", to: "last" });
    assert.ok(onSubmitRow(state));
    assert.deepEqual(offeredActions(state), []);
  });
});

describe("movement", () => {
  it("goes down to the Submit row and stops there", () => {
    const state = run(start(), ...down(9));
    assert.ok(onSubmitRow(state));
    assert.equal(state.cursor, 5);
  });

  it("jump first / last", () => {
    assert.equal(run(start(), { type: "jump", to: "last" }, { type: "jump", to: "first" }).cursor, 0);
    assert.equal(run(start(), { type: "jump", to: "last" }).cursor, 5);
  });

  it("cycle wraps around the offered actions (columns)", () => {
    assert.equal(run(start(), ...right(6)).choice, 0);
    assert.equal(run(start(), { type: "cycle", delta: -1 }).choice, 5);
  });

  it("moving to another item resets the highlight to its chosen action, or the first", () => {
    const state = run(start(), ...right(1), { type: "enter" });
    assert.equal(state.items.C1?.action, "fix");
    const back = run(state, { type: "jump", to: "first" });
    assert.equal(back.choice, 1);
    assert.equal(run(back, { type: "move", delta: 1 }).choice, 0);
  });
});

describe("columns navigation", () => {
  it("Enter confirms the highlighted action and advances to the next undecided item", () => {
    const state = run(start("mr"), ...right(1), { type: "enter" });
    assert.equal(state.items.C1?.action, "fix");
    assert.equal(idAtCursor(state), "H1");
    assert.equal(state.mode.kind, "browse");
  });

  it("lands on the Submit row when everything is decided", () => {
    let state = run(start("mr"), { type: "toggleAuto" });
    for (let i = 0; i < 5; i += 1) {
      state = run(state, { type: "shortcut", letter: currentFinding(state).kind === "change" ? "o" : "x" });
    }
    assert.ok(onSubmitRow(state));
    assert.equal(counts(state).pending, 0);
  });

  it("wraps to an earlier undecided item", () => {
    const state = run(
      start("mr"),
      { type: "toggleAuto" },
      { type: "jump", to: "last" },
      { type: "move", delta: -1 },
      ...right(1),
      { type: "enter" },
    );
    assert.equal(state.items.L1?.action, "fix");
    assert.equal(idAtCursor(state), "C1");
  });
});

describe("Submit row", () => {
  it("Enter on it submits when everything is decided", () => {
    let state = run(start("mr"), { type: "toggleAuto" });
    for (let i = 0; i < 5; i += 1) {
      state = run(state, { type: "shortcut", letter: currentFinding(state).kind === "change" ? "o" : "x" });
    }
    assert.equal(run(state, { type: "enter" }).outcome, "submitted");
  });

  it("is refused while a critical or high item is undecided, and jumps to it", () => {
    const state = run(start(), { type: "jump", to: "last" }, { type: "enter" });
    assert.equal(state.outcome, undefined);
    assert.equal(idAtCursor(state), "C1");
    assert.match(state.notice ?? "", /Decide C1/);
  });

  it("asks for confirmation when only lower severities are undecided", () => {
    const state = run(
      start("mr"),
      ...right(1),
      { type: "enter" },
      ...right(1),
      { type: "enter" },
      { type: "jump", to: "last" },
      { type: "enter" },
    );
    assert.equal(state.mode.kind, "confirmSubmit");
    assert.equal(run(state, { type: "submit" }).outcome, "submitted");
    assert.equal(run(state, { type: "dismiss" }).mode.kind, "browse");
  });

  it("ignores item-only actions", () => {
    const state = run(start(), { type: "jump", to: "last" }, { type: "shortcut", letter: "f" }, { type: "clear" });
    assert.ok(onSubmitRow(state));
    assert.equal(counts(state).decided, 0);
    assert.equal(run(start(), { type: "jump", to: "last" }, { type: "beginNote" }).mode.kind, "browse");
  });
});

describe("shortcuts", () => {
  it("choose an offered action directly", () => {
    const state = run(start("mr"), { type: "shortcut", letter: "f" });
    assert.equal(state.items.C1?.action, "fix");
    assert.equal(idAtCursor(state), "H1");
  });

  it("x ignores; letters of actions not offered here do nothing", () => {
    assert.equal(run(start("mr"), { type: "shortcut", letter: "x" }).items.C1?.action, "ignore");
    const unchanged = run(start("local"), { type: "shortcut", letter: "c" });
    assert.equal(unchanged.items.C1?.action, undefined);
    assert.equal(idAtCursor(unchanged), "C1");
  });

  it("clear removes the chosen action", () => {
    const state = run(start(), { type: "shortcut", letter: "f" }, { type: "jump", to: "first" }, { type: "clear" });
    assert.equal(state.items.C1?.action, undefined);
  });
});

describe("actions that ask for text", () => {
  it("Edit then fix opens the editor first and records nothing until saved", () => {
    const state = run(start("local"), { type: "shortcut", letter: "e" });
    assert.deepEqual(state.mode, { kind: "edit", target: "correction", pending: "edit_fix" });
    assert.equal(state.items.C1?.action, undefined);
    assert.equal(editInitialText(state, "correction"), "");
  });

  it("saving records the action and the correction, then advances", () => {
    const state = run(start("local"), { type: "shortcut", letter: "e" }, { type: "commitEdit", text: "  use a Set  " });
    assert.equal(state.items.C1?.action, "edit_fix");
    assert.equal(state.items.C1?.correction, "use a Set");
    assert.equal(idAtCursor(state), "H1");
    assert.deepEqual(toDecisions(state)[1], {
      id: "C1",
      kind: "finding",
      action: "edit_fix",
      explicit: true,
      comment: null,
      edited: false,
      correction: "use a Set",
      investigation: null,
      note: null,
    });
  });

  it("cancelling the editor records nothing", () => {
    const state = run(start("local"), { type: "shortcut", letter: "e" }, { type: "cancelEdit" });
    assert.equal(state.items.C1?.action, undefined);
    assert.equal(state.mode.kind, "browse");
  });

  it("Investigate records the brief as the investigation, not as a correction", () => {
    const state = run(start("local"), { type: "shortcut", letter: "v" });
    assert.deepEqual(state.mode, { kind: "edit", target: "investigation", pending: "investigate" });
    const saved = reduce(state, { type: "commitEdit", text: " who calls parse() in src/api? " });
    assert.equal(saved.items.C1?.action, "investigate");
    assert.equal(saved.items.C1?.investigation, "who calls parse() in src/api?");
    assert.equal(saved.items.C1?.correction, "");
    assert.deepEqual(toDecisions(saved)[1], {
      id: "C1",
      kind: "finding",
      action: "investigate",
      explicit: true,
      comment: null,
      edited: false,
      correction: null,
      investigation: "who calls parse() in src/api?",
      note: null,
    });
  });

  it("the investigation editor starts from the planned question, then from the saved brief", () => {
    const state = run(start("local"));
    assert.equal(editInitialText(state, "investigation"), state.items.C1?.comment);
    assert.notEqual(state.items.C1?.comment, "");
    const saved = reduce(reduce(state, { type: "shortcut", letter: "v" }), {
      type: "commitEdit",
      text: "look in src/api",
    });
    assert.equal(editInitialText({ ...saved, cursor: 0 }, "investigation"), "look in src/api");
  });

  it("an empty investigation brief is refused", () => {
    const state = run(start("local"), { type: "shortcut", letter: "v" }, { type: "commitEdit", text: " " });
    assert.equal(state.items.C1?.action, undefined);
    assert.match(state.notice ?? "", /what to look for/);
  });

  it("an empty correction is refused", () => {
    const state = run(start("local"), { type: "shortcut", letter: "e" }, { type: "commitEdit", text: "  " });
    assert.equal(state.items.C1?.action, undefined);
    assert.match(state.notice ?? "", /Describe the wanted change/);
  });

  it("Request change on a change item starts from its Question to ask", () => {
    const state = run(start(), { type: "jump", to: "first" }, ...down(3), { type: "shortcut", letter: "r" });
    assert.equal(state.mode.kind, "edit");
    assert.equal(editInitialText(state, "correction"), "comment X1");
  });

  it("Ask a question opens the editor on the drafted comment", () => {
    const state = run(start(), ...down(3), { type: "shortcut", letter: "a" });
    assert.deepEqual(state.mode, { kind: "edit", target: "comment", pending: "ask" });
    assert.equal(editInitialText(state, "comment"), "comment X1");
  });
});

describe("editing the draft comment (e)", () => {
  it("edits the comment of the highlighted action and chooses that action", () => {
    const state = run(start("mr"), { type: "editText" }, { type: "commitEdit", text: "Please fix this" });
    assert.equal(state.items.C1?.comment, "Please fix this");
    assert.equal(state.items.C1?.edited, true);
    assert.equal(state.items.C1?.action, "comment");
  });

  it("saving the unchanged comment is not an edit", () => {
    const state = run(start("mr"), { type: "editText" }, { type: "commitEdit", text: "comment C1" });
    assert.equal(state.items.C1?.edited, false);
  });

  it("an emptied comment is refused and the old one stays", () => {
    const state = run(start("mr"), { type: "editText" }, { type: "commitEdit", text: " " });
    assert.equal(state.items.C1?.comment, "comment C1");
    assert.equal(state.items.C1?.action, undefined);
  });

  it("on an action without text, findings (local and MR) fall back to Edit then fix", () => {
    const state = run(start("local"), { type: "editText" });
    assert.deepEqual(state.mode, { kind: "edit", target: "correction", pending: "edit_fix" });
  });

  it("on a change it explains that there is nothing to edit", () => {
    const state = run(start("mr"), { type: "jump", to: "last" }, { type: "move", delta: -1 }, { type: "editText" });
    assert.equal(state.mode.kind, "browse");
    assert.match(state.notice ?? "", /no text to edit/);
    assert.equal(highlightedAction(state)?.id, "understood");
  });

  it("sanitises and bounds edited text", () => {
    const state = run(start("mr"), { type: "editText" }, { type: "commitEdit", text: "ok\u001b]52;c;eA==\u0007 fine" });
    assert.equal(state.items.C1?.comment, "ok fine");
  });

  it("a note is stored trimmed and does not decide the item", () => {
    const state = run(start("mr"), { type: "beginNote" }, { type: "commitEdit", text: "  ask Bob  " });
    assert.equal(state.items.C1?.note, "ask Bob");
    assert.equal(state.items.C1?.action, undefined);
    assert.equal(idAtCursor(state), "C1");
  });
});

describe("results", () => {
  it("returns decisions in the agent's input order; undecided items come back as ignore, not explicit", () => {
    const state = run(start("mr"), { type: "shortcut", letter: "f" });
    const decisions = toDecisions(state);
    assert.deepEqual(
      decisions.map((d) => d.id),
      ["L1", "C1", "M1", "H1", "X1"],
    );
    assert.deepEqual(
      decisions.map((d) => d.action),
      ["ignore", "fix", "ignore", "ignore", "ignore"],
    );
    assert.deepEqual(
      decisions.map((d) => d.explicit),
      [false, true, false, false, false],
    );
  });

  it("carries the comment only for comment actions and flags edits", () => {
    const state = run(
      start("mr"),
      { type: "editText" },
      { type: "commitEdit", text: "mine" },
      { type: "shortcut", letter: "f" },
    );
    const [first, second] = [toDecisions(state)[1], toDecisions(state)[3]];
    assert.deepEqual([first?.action, first?.comment, first?.edited], ["comment", "mine", true]);
    assert.deepEqual([second?.action, second?.comment], ["fix", null]);
  });

  it("counts decided, pending, edited, noted and per action", () => {
    const state = run(
      start("mr"),
      { type: "shortcut", letter: "f" },
      { type: "shortcut", letter: "f" },
      { type: "beginNote" },
      { type: "commitEdit", text: "n" },
    );
    const tally = counts(state);
    assert.equal(tally.decided, 2);
    assert.equal(tally.pending, 3);
    assert.equal(tally.byAction.fix, 2);
    assert.equal(tally.noted, 1);
  });
});

describe("cancel", () => {
  it("cancels immediately when nothing was touched", () => {
    assert.equal(run(start(), { type: "cancel" }).outcome, "cancelled");
  });

  it("asks to confirm when work would be lost", () => {
    const state = run(start(), { type: "shortcut", letter: "f" }, { type: "cancel" });
    assert.equal(state.mode.kind, "confirmCancel");
    assert.equal(run(state, { type: "cancel" }).outcome, "cancelled");
  });

  it("forceCancel cancels at once, even with decisions and in a confirmation", () => {
    const state = run(start(), { type: "shortcut", letter: "f" }, { type: "cancel" }, { type: "forceCancel" });
    assert.equal(state.outcome, "cancelled");
  });
});

describe("hostile input", () => {
  it("treats an id like __proto__ as plain data", () => {
    const hostile = {
      ...reviewOf("mr"),
      findings: reviewOf("mr").findings.map((f) => (f.id === "C1" ? { ...f, id: "__proto__" } : f)),
    };
    const state = run(initState(hostile), { type: "shortcut", letter: "f" });
    assert.equal(state.items.__proto__?.action, "fix");
    assert.equal(counts(state).decided, 1);
  });
});

describe("attention tiers", () => {
  // L1 low (auto), S1 low in a sensitive zone (decide), R1 info in the red lane (decide), M1 medium (skim), H1 high (decide), L2 info (auto)
  const tiered = (): State =>
    initState({
      title: "t",
      scope: "mr",
      findings: [
        make("L1", "low"),
        make("S1", "low", { zone: "auth" }),
        make("R1", "info", { lane: "red" }),
        make("M1", "medium"),
        make("H1", "high"),
        make("L2", "info"),
      ],
    });
  const ids = (state: State) => state.order;

  it("groups by tier, then severity, then input order", () => {
    assert.deepEqual(ids(tiered()), ["H1", "S1", "R1", "M1", "L1", "L2"]);
  });

  it("folds the auto group by default and skips it when moving", () => {
    const state = tiered();
    assert.equal(state.autoExpanded, false);
    assert.deepEqual(visibleCursors(state), [0, 1, 2, 3, 6]);
    const atSkim = run(state, ...down(3));
    assert.equal(idAtCursor(atSkim), "M1");
    assert.ok(onSubmitRow(run(atSkim, ...down(1))), "the next row after the last visible item is Submit");
    assert.equal(idAtCursor(run(state, { type: "jump", to: "last" }, { type: "move", delta: -1 })), "M1");
  });

  it("z unfolds the group so its items can be reached, and folds it back", () => {
    const open = run(tiered(), { type: "toggleAuto" });
    assert.equal(open.autoExpanded, true);
    assert.equal(idAtCursor(run(open, ...down(4))), "L1");
    assert.equal(idAtCursor(run(open, ...down(5))), "L2");
    assert.equal(run(open, { type: "toggleAuto" }).autoExpanded, false);
  });

  it("folding while the cursor is inside the group moves it to the closest item above", () => {
    const inside = run(tiered(), { type: "toggleAuto" }, ...down(5));
    assert.equal(idAtCursor(inside), "L2");
    const folded = run(inside, { type: "toggleAuto" });
    assert.equal(idAtCursor(folded), "M1");
  });

  it("does not stop on folded items after a decision advances the cursor", () => {
    const fix: Action = { type: "shortcut", letter: "f" };
    const state = run(tiered(), fix, fix, fix, fix);
    assert.ok(onSubmitRow(state), "L1 and L2 are folded: after the four visible items advance goes to Submit");
    assert.equal(counts(state).pending, 2);
  });

  it("opens the auto group when it is all there is", () => {
    const state = initState({ title: "t", scope: "mr", findings: [make("L1", "low"), make("L2", "info")] });
    assert.equal(state.autoExpanded, true);
    assert.equal(idAtCursor(state), "L1");
  });

  it("X ignores every undecided auto item and announces it", () => {
    const state = run(tiered(), { type: "ignoreAuto" });
    assert.equal(state.items.L1?.action, "ignore");
    assert.equal(state.items.L2?.action, "ignore");
    assert.equal(state.notice, "2 auto-ignorable items ignored");
    assert.equal(run(state, { type: "ignoreAuto" }).notice, "No undecided auto-ignorable findings");
  });

  it("X leaves decided auto items as they were", () => {
    const state = run(
      tiered(),
      { type: "toggleAuto" },
      ...down(4),
      { type: "shortcut", letter: "f" },
      { type: "ignoreAuto" },
    );
    assert.equal(state.items.L1?.action, "fix");
    assert.equal(state.items.L2?.action, "ignore");
    assert.equal(state.notice, "1 auto-ignorable item ignored");
  });

  it("X never touches a low item in a sensitive zone or the red lane, nor a high or medium one", () => {
    const state = run(tiered(), { type: "ignoreAuto" });
    for (const id of ["S1", "R1", "H1", "M1"]) {
      assert.equal(state.items[id]?.action, undefined, id);
    }
  });

  it("bulk ignore leaves low-severity changes to decide", () => {
    const state = initState({
      title: "t",
      scope: "mr",
      findings: [make("L1", "low"), make("K1", "low", { kind: "change" })],
    });
    const done = run(state, { type: "ignoreAuto" });
    assert.equal(done.items.L1?.action, "ignore");
    assert.equal(done.items.K1?.action, undefined);
  });

  it("bulk-ignored items come back as explicit ignores", () => {
    const decisions = toDecisions(run(tiered(), { type: "ignoreAuto" }));
    assert.deepEqual(
      decisions.find((d) => d.id === "L1"),
      { ...decisions.find((d) => d.id === "L1"), action: "ignore", explicit: true },
    );
    assert.equal(decisions.find((d) => d.id === "S1")?.explicit, false);
  });

  it("m toggles all sections of an auto item only, per item", () => {
    const open = run(tiered(), { type: "toggleAuto" }, ...down(4), { type: "toggleMore" });
    assert.equal(open.items.L1?.allSections, true);
    assert.equal(open.items.L2?.allSections, false);
    assert.equal(run(open, { type: "toggleMore" }).items.L1?.allSections, false);
    const onDecide = run(tiered(), { type: "toggleMore" });
    assert.equal(onDecide.items.H1?.allSections, false);
    assert.match(onDecide.notice ?? "", /already shown/);
  });
});
