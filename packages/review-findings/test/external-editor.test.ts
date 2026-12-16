import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { editorCommand, splitCommand } from "../external-editor.ts";

describe("editorCommand", () => {
  it("prefers VISUAL over EDITOR", () => {
    assert.equal(editorCommand({ VISUAL: "code -w", EDITOR: "nano" }), "code -w");
  });

  it("falls back to EDITOR, then to vi", () => {
    assert.equal(editorCommand({ EDITOR: "nano" }), "nano");
    assert.equal(editorCommand({}), "vi");
  });

  it("ignores blank values", () => {
    assert.equal(editorCommand({ VISUAL: "  ", EDITOR: "" }), "vi");
  });
});

describe("splitCommand", () => {
  it("splits on whitespace", () => {
    assert.deepEqual(splitCommand("code  --wait"), ["code", "--wait"]);
  });

  it("keeps quoted arguments together, empty quotes included", () => {
    assert.deepEqual(splitCommand('emacsclient -a "" -c'), ["emacsclient", "-a", "", "-c"]);
    assert.deepEqual(splitCommand("subl --profile 'my profile' -w"), ["subl", "--profile", "my profile", "-w"]);
  });
});
