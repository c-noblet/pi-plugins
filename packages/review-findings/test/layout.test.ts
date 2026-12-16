import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chooseLayout } from "../layout.ts";

describe("chooseLayout", () => {
  it("puts list and detail side by side on wide terminals", () => {
    const layout = chooseLayout(140);
    assert.equal(layout.kind, "split");
    assert.equal(layout.listWidth + 1 + layout.detailWidth, 140);
    assert.ok(layout.listWidth >= 26 && layout.listWidth <= 40);
  });

  it("stacks the list above the detail below 100 columns", () => {
    const layout = chooseLayout(99);
    assert.equal(layout.kind, "stacked");
    assert.equal(layout.listWidth, 99);
    assert.equal(layout.detailWidth, 99);
  });

  it("keeps the split at exactly 100 columns", () => {
    assert.equal(chooseLayout(100).kind, "split");
  });

  it("never returns a non-positive width", () => {
    for (const width of [1, 5, 20, 50, 99, 100, 101, 300]) {
      const layout = chooseLayout(width);
      assert.ok(layout.listWidth >= 1 && layout.detailWidth >= 1, `width ${width}`);
    }
  });
});
