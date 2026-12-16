import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Scope } from "../actions.ts";
import type { Finding, Review } from "../schema.ts";

import { cancelledResult, errorResult, noUiResult, submittedResult } from "../result.ts";
import { type Action, initState, reduce } from "../state.ts";

const finding = (id: string, severity: "high" | "low", kind: Finding["kind"] = "finding"): Finding => ({
  id,
  kind,
  severity,
  file: "a.ts",
  startLine: 1,
  endLine: 1,
  sections: [{ title: "Overview", body: "ov", tone: "info" }],
  plannedComment: `c ${id}`,
});
const reviewOf = (scope: Scope): Review => ({
  title: "MR !9",
  scope,
  findings: [finding("A", "high"), finding("B", "low"), finding("C", "low", "change")],
});
const run = (scope: Scope, ...actions: Action[]) => actions.reduce(reduce, initState(reviewOf(scope)));

describe("submittedResult", () => {
  const state = run(
    "mr",
    { type: "toggleAuto" },
    { type: "editText" },
    { type: "commitEdit", text: "reworded" },
    { type: "jump", to: "last" },
    { type: "move", delta: -1 },
    { type: "shortcut", letter: "r" },
    { type: "commitEdit", text: "split the migration" },
    { type: "jump", to: "first" },
    { type: "beginNote" },
    { type: "commitEdit", text: "ask Bob" },
  );

  it("summarises the chosen actions and carries structured decisions in details", () => {
    const result = submittedResult(state);
    assert.equal(result.details.status, "submitted");
    assert.deepEqual(
      result.details.decisions.map((d) => [d.id, d.kind, d.action, d.explicit]),
      [
        ["A", "finding", "comment", true],
        ["B", "finding", "ignore", false],
        ["C", "change", "request_change", true],
      ],
    );
    const text = result.content[0]?.text ?? "";
    assert.match(text, /MR review of "MR !9"/);
    assert.match(text, /1 Comment on MR, 1 Request change/);
    assert.match(text, /1 never decided, treated as ignore/);
    assert.match(text, /1 comment edited/);
    assert.match(text, /1 note/);
  });

  it("embeds the decisions, with action id and texts, as JSON the agent can parse", () => {
    const text = submittedResult(state).content[0]?.text ?? "";
    const parsed: unknown = JSON.parse(text.slice(text.indexOf("[{")));
    assert.ok(Array.isArray(parsed));
    assert.deepEqual(parsed[0], {
      id: "A",
      kind: "finding",
      action: "comment",
      explicit: true,
      comment: "reworded",
      edited: true,
      correction: null,
      investigation: null,
      note: "ask Bob",
    });
    assert.deepEqual(parsed[2], {
      id: "C",
      kind: "change",
      action: "request_change",
      explicit: true,
      comment: null,
      edited: false,
      correction: "split the migration",
      investigation: null,
      note: null,
    });
  });

  it("explains only the actions that were used", () => {
    const text = submittedResult(state).content[0]?.text ?? "";
    assert.match(text, /- comment: post `comment`/);
    assert.match(text, /- request_change: make the change/);
    assert.doesNotMatch(text, /- todo:/);
  });

  it("labels a local review as such", () => {
    assert.match(
      submittedResult(run("local", { type: "shortcut", letter: "f" })).content[0]?.text ?? "",
      /local review/,
    );
  });
});

describe("other outcomes", () => {
  it("cancelled: no decisions, an explicit do-not-post instruction", () => {
    const result = cancelledResult();
    assert.equal(result.details.status, "cancelled");
    assert.deepEqual(result.details.decisions, []);
    assert.match(result.content[0]?.text ?? "", /cancelled/);
    assert.match(result.content[0]?.text ?? "", /Do not post/);
  });

  it("no UI: tells the agent to fall back to the question tool one item at a time", () => {
    const result = noUiResult();
    assert.equal(result.isError, true);
    assert.equal(result.details.status, "error");
    assert.match(result.content[0]?.text ?? "", /ask_user_question/);
    assert.match(result.content[0]?.text ?? "", /one item at a time/);
  });

  it("invalid arguments: lists every error so the agent can fix them", () => {
    const result = errorResult(["finding F1: bad", 'duplicate id "F2"']);
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /finding F1: bad/);
    assert.match(result.content[0]?.text ?? "", /duplicate id/);
  });
});
