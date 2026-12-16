import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fileLinkUrl, osc8, resolveInside } from "../file-context.ts";

describe("resolveInside", () => {
  it("resolves relative paths against the root", () => {
    assert.equal(resolveInside("/work/repo", "src/a.ts"), "/work/repo/src/a.ts");
  });
  it("refuses paths that leave the root", () => {
    assert.equal(resolveInside("/work/repo", "../secret"), undefined);
    assert.equal(resolveInside("/work/repo", "/etc/passwd"), undefined);
    assert.equal(resolveInside("/work/repo", "src/../../x"), undefined);
    assert.equal(resolveInside("/work/repo", "."), undefined);
  });
  it("accepts an absolute path inside the root", () => {
    assert.equal(resolveInside("/work/repo", "/work/repo/a.ts"), "/work/repo/a.ts");
  });
});

describe("fileLinkUrl", () => {
  it("is file://<absolute path>:<line>, the form pi emits for markdown file links", () => {
    assert.equal(fileLinkUrl("/home/me/proj/src/a.ts", 42), "file:///home/me/proj/src/a.ts:42");
  });
  it("percent-encodes the path so nothing can end the OSC 8 sequence early", () => {
    const url = fileLinkUrl("/p/a b\u001b\\c\u0007d.ts", 3);
    assert.ok(!/[\u0000-\u001f]/.test(url), JSON.stringify(url));
    assert.ok(url.endsWith(":3"));
    assert.ok(url.includes("a%20b"));
  });
  it("clamps the line to at least 1", () => {
    assert.ok(fileLinkUrl("/a", 0).endsWith(":1"));
  });
});

describe("osc8", () => {
  it("wraps the text in an OSC 8 open/close pair", () => {
    assert.equal(osc8("x", "file:///a:1"), "\u001b]8;;file:///a:1\u001b\\x\u001b]8;;\u001b\\");
  });
});
