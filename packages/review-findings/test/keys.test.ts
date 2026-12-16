import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { type KeyContext, routeKey } from "../keys.ts";

const browse: KeyContext = { mode: "browse", pageSize: 10, maxScroll: 30 };

describe("routeKey in browse mode", () => {
  const cases: [string, string, unknown][] = [
    ["down arrow", "\x1b[B", { type: "move", delta: 1 }],
    ["j", "j", { type: "move", delta: 1 }],
    ["up arrow", "\x1b[A", { type: "move", delta: -1 }],
    ["k", "k", { type: "move", delta: -1 }],
    ["home", "\x1b[H", { type: "jump", to: "first" }],
    ["g", "g", { type: "jump", to: "first" }],
    ["G", "G", { type: "jump", to: "last" }],
    ["right arrow cycles forward", "\x1b[C", { type: "cycle", delta: 1 }],
    ["left arrow cycles back", "\x1b[D", { type: "cycle", delta: -1 }],
    ["l cycles forward", "l", { type: "cycle", delta: 1 }],
    ["h cycles back", "h", { type: "cycle", delta: -1 }],
    ["enter confirms", "\r", { type: "enter" }],
    ["f is an action shortcut", "f", { type: "shortcut", letter: "f" }],
    ["x is an action shortcut", "x", { type: "shortcut", letter: "x" }],
    ["u clears", "u", { type: "clear" }],
    ["e edits the text", "e", { type: "editText" }],
    ["n adds a note", "n", { type: "beginNote" }],
    ["s submits", "s", { type: "submit" }],
    ["escape cancels", "\x1b", { type: "cancel" }],
    ["page down scrolls", "\x1b[6~", { type: "scroll", delta: 10, max: 30 }],
    ["ctrl+d scrolls half a page", "\x04", { type: "scroll", delta: 5, max: 30 }],
    ["page up scrolls back", "\x1b[5~", { type: "scroll", delta: -10, max: 30 }],
    ["ctrl+u scrolls back half a page", "\x15", { type: "scroll", delta: -5, max: 30 }],
    ["kitty-encoded f", "\x1b[102u", { type: "shortcut", letter: "f" }],
  ];
  for (const [name, data, expected] of cases) {
    it(name, () => {
      assert.deepEqual(routeKey(data, browse), expected);
    });
  }

  it("d is no longer bound to a view toggle: it falls through to an action shortcut", () => {
    assert.deepEqual(routeKey("d", browse), { type: "shortcut", letter: "d" });
  });

  it("ignores unbound keys", () => {
    assert.equal(routeKey("\x07", browse), undefined);
    assert.equal(routeKey("\x1b[2~", browse), undefined);
  });
});

describe("routeKey in confirmation modes", () => {
  it("confirmSubmit: s or enter confirms, anything else goes back", () => {
    const ctx: KeyContext = { ...browse, mode: "confirmSubmit" };
    assert.deepEqual(routeKey("s", ctx), { type: "submit" });
    assert.deepEqual(routeKey("\r", ctx), { type: "submit" });
    assert.deepEqual(routeKey("y", ctx), { type: "dismiss" });
    assert.deepEqual(routeKey("\x1b", ctx), { type: "dismiss" });
  });

  it("confirmCancel: escape again confirms, anything else goes back", () => {
    const ctx: KeyContext = { ...browse, mode: "confirmCancel" };
    assert.deepEqual(routeKey("\x1b", ctx), { type: "cancel" });
    assert.deepEqual(routeKey("s", ctx), { type: "dismiss" });
  });
});

describe("attention keys", () => {
  it("z folds the auto group, X ignores every auto item, m shows more sections", () => {
    assert.deepEqual(routeKey("z", browse), { type: "toggleAuto" });
    assert.deepEqual(routeKey("X", browse), { type: "ignoreAuto" });
    assert.deepEqual(routeKey("m", browse), { type: "toggleMore" });
  });

  it("x stays the ignore shortcut of one item (it is not the fold key)", () => {
    assert.deepEqual(routeKey("x", browse), { type: "shortcut", letter: "x" });
  });
});
