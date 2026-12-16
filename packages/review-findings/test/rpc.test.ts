import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { reconcileTools, toolAvailable } from "../reconcile.ts";
import { type DialogUi, walkReview } from "../rpc.ts";
import { parseReview, type Review } from "../schema.ts";
import { toDecisions } from "../state.ts";

const item = (id: string, severity: string, extra: Record<string, unknown> = {}) => ({
  id,
  severity,
  file: "a.ts",
  startLine: 1,
  endLine: 2,
  sections: [{ title: "Overview", body: `body of ${id}` }],
  plannedComment: `draft ${id}`,
  ...extra,
});
const review = (): Review => {
  const parsed = parseReview({ title: "MR", findings: [item("H1", "high"), item("L1", "low")] });
  assert.ok(parsed.ok);
  return parsed.review;
};

function fakeUi(selects: (string | undefined)[], inputs: (string | undefined)[] = []) {
  const calls: { kind: string; title: string; options?: string[] }[] = [];
  const ui: DialogUi = {
    async select(title, options) {
      calls.push({ kind: "select", title, options });
      return selects.shift();
    },
    async input(title) {
      calls.push({ kind: "input", title });
      return inputs.shift();
    },
  };
  return { ui, calls };
}

describe("walkReview (RPC fallback)", () => {
  it("walks items with select and input, folds sections into the title, and submits", async () => {
    const { ui, calls } = fakeUi(["Comment on MR", "Ignore"], ["edited comment"]);
    const state = await walkReview(ui, review());
    assert.equal(state.outcome, "submitted");
    assert.equal(calls[0]?.kind, "select");
    assert.match(calls[0]?.title ?? "", /HIGH H1 a\.ts:1-2[\s\S]*body of H1/);
    assert.deepEqual(calls[0]?.options?.slice(-2), ["Skip (decide later)", "Cancel the review"]);
    assert.equal(calls[1]?.kind, "input");
    const decisions = toDecisions(state);
    assert.deepEqual(
      decisions.map((d) => [d.id, d.action, d.comment, d.edited]),
      [
        ["H1", "comment", "edited comment", true],
        ["L1", "ignore", null, false],
      ],
    );
  });

  it("cancels when the first select is dismissed or Cancel is picked", async () => {
    assert.equal((await walkReview(fakeUi([undefined]).ui, review())).outcome, "cancelled");
    assert.equal((await walkReview(fakeUi(["Cancel the review"]).ui, review())).outcome, "cancelled");
  });

  it("refuses to submit while a high item is skipped", async () => {
    const state = await walkReview(fakeUi(["Skip (decide later)", "Ignore"]).ui, review());
    assert.notEqual(state.outcome, "submitted");
  });

  it("stops at once when the signal is already aborted", async () => {
    const { ui, calls } = fakeUi(["Ignore"]);
    const state = await walkReview(ui, review(), AbortSignal.abort());
    assert.equal(state.outcome, "cancelled");
    assert.equal(calls.length, 0);
  });
});

describe("reconcileTools (before_agent_start)", () => {
  const active = ["read", "review_findings", "bash"];
  it("keeps the tool with a UI and no PI_REVIEW_HEADLESS", () => {
    assert.ok(toolAvailable({ hasUI: true, env: {} }));
    assert.equal(reconcileTools(active, { hasUI: true, env: {} }), undefined);
    assert.equal(reconcileTools(active, { hasUI: true, env: { PI_REVIEW_HEADLESS: "0" } }), undefined);
  });
  it("strips the tool without a UI", () => {
    assert.deepEqual(reconcileTools(active, { hasUI: false, env: {} }), ["read", "bash"]);
  });
  it("strips the tool when PI_REVIEW_HEADLESS=1 even with a UI", () => {
    assert.deepEqual(reconcileTools(active, { hasUI: true, env: { PI_REVIEW_HEADLESS: "1" } }), ["read", "bash"]);
  });
  it("does nothing when the tool is already absent", () => {
    assert.equal(reconcileTools(["read"], { hasUI: false, env: {} }), undefined);
  });
});
