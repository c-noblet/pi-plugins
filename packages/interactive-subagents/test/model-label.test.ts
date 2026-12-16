import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mergeModelInfo, modelLine, withModel, parseModelSpec } from "../pi-extension/subagents/model-label.ts";

describe("model label", () => {
  it("parses provider/model:thinking and a separate thinking level", () => {
    assert.deepEqual(parseModelSpec("claude-bridge/claude-sonnet-5-5:medium"), { model: "claude-sonnet-5-5", provider: "claude-bridge", thinking: "medium" });
    assert.deepEqual(parseModelSpec("haiku", "low"), { model: "haiku", thinking: "low" });
    assert.deepEqual(parseModelSpec(undefined, "high"), { thinking: "high" });
    assert.deepEqual(parseModelSpec(undefined), {});
  });
  it("row block: (provider) id · thinking · status, thinking omitted when off or unknown", () => {
    const info = { model: "claude-opus-5-5", provider: "claude-bridge", thinking: "medium" };
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    assert.equal(plain(withModel(info, " active · bash 2s ", 99)), " (claude-bridge) claude-opus-5-5 · medium · active · bash 2s ");
    assert.equal(plain(withModel({ ...info, thinking: "off" }, " active ", 99)), " (claude-bridge) claude-opus-5-5 · active ");
    assert.equal(plain(withModel({ model: "gpt-5" }, " active ", 99)), " gpt-5 · active ");
    assert.equal(withModel({ thinking: "low" }, " active ", 99), " active ");
    assert.equal(withModel(undefined, " active ", 99), " active ");
    assert.match(withModel(info, " active ", 99), /^\x1b\[2m .*·\x1b\[22m active $/, "the model part is dim");
  });
  it("row block: provider goes first, then thinking, then the model", () => {
    const info = { model: "claude-opus-5-5", provider: "claude-bridge", thinking: "medium" };
    const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
    const status = " active ";
    const at = (room: number) => plain(withModel(info, status, room));
    assert.equal(at(51), " (claude-bridge) claude-opus-5-5 · medium · active ");
    assert.equal(at(50), " claude-opus-5-5 · medium · active ");
    assert.equal(at(35), " claude-opus-5-5 · medium · active ");
    assert.equal(at(34), " claude-opus-5-5 · active ");
    assert.equal(at(26), " claude-opus-5-5 · active ");
    assert.equal(at(25), " active ");
  });
  it("peek line: full, then without thinking, provider, and nothing", () => {
    const info = { model: "claude-sonnet-5-5", provider: "claude-bridge", thinking: "medium" };
    assert.equal(modelLine(info, 100), "modèle: claude-sonnet-5-5 (claude-bridge), réflexion: medium");
    assert.equal(modelLine(info, 45), "modèle: claude-sonnet-5-5 (claude-bridge)");
    assert.equal(modelLine(info, 30), "modèle: claude-sonnet-5-5");
    assert.equal(modelLine(info, 10), undefined);
    assert.equal(modelLine({ model: "m", thinking: "off" }, 50), "modèle: m");
    assert.equal(modelLine({}, 50), undefined);
  });
  it("reported values win over requested ones", () => {
    assert.deepEqual(mergeModelInfo({ model: "a", thinking: "low" }, { model: "b", provider: "p" }), { model: "b", provider: "p", thinking: "low" });
  });
});
