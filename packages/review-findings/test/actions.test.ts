import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ACTION_IDS, ACTIONS, actionForKey, actionsFor, isActionId } from "../actions.ts";

describe("actionsFor", () => {
  it("offers Fix / Keep as todo / Ignore / Edit then fix for a local finding", () => {
    assert.deepEqual(
      actionsFor("local", "finding").map((a) => a.label),
      ["Fix", "Keep as todo", "Ignore", "Edit then fix", "Investigate"],
    );
  });

  it("offers Comment on MR / Fix / Edit then fix / Comment + fix / Ignore for an MR finding", () => {
    assert.deepEqual(
      actionsFor("mr", "finding").map((a) => a.label),
      ["Comment on MR", "Fix", "Edit then fix", "Comment + fix", "Ignore", "Investigate"],
    );
  });

  it("offers Understood / Ask a question / Request change / Keep as todo for a change, in both scopes", () => {
    const expected = ["Understood", "Ask a question", "Request change", "Fix change", "Keep as todo", "Investigate"];
    assert.deepEqual(
      actionsFor("mr", "change").map((a) => a.label),
      expected,
    );
    assert.deepEqual(
      actionsFor("local", "change").map((a) => a.label),
      expected,
    );
  });
});

describe("action table", () => {
  it("keys are unique single letters and ids match their entry", () => {
    const keys = ACTION_IDS.map((id) => ACTIONS[id].key);
    assert.equal(new Set(keys).size, keys.length);
    for (const id of ACTION_IDS) {
      assert.equal(ACTIONS[id].id, id);
      assert.match(ACTIONS[id].key, /^[a-z]$/);
    }
  });

  it("every action that prompts carries a text role", () => {
    for (const id of ACTION_IDS) {
      if (ACTIONS[id].prompt !== undefined) {
        assert.notEqual(ACTIONS[id].role, undefined, id);
      }
    }
  });

  it("isActionId narrows", () => {
    assert.ok(isActionId("fix"));
    assert.ok(!isActionId("keep"));
    assert.ok(!isActionId(3));
  });
});

describe("actionForKey", () => {
  it("finds the action in the offered list only", () => {
    const local = actionsFor("local", "finding");
    assert.equal(actionForKey("f", local)?.id, "fix");
    assert.equal(actionForKey("c", local), undefined);
  });

  it("x means ignore", () => {
    assert.equal(actionForKey("x", actionsFor("mr", "finding"))?.id, "ignore");
    assert.equal(actionForKey("x", actionsFor("mr", "change")), undefined);
  });
});
