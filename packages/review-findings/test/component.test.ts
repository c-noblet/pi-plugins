import type { TUI, TuiMouseEvent } from "@earendil-works/pi-tui";

import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { ReviewComponent } from "../component.ts";
import { type Finding, parseReview } from "../schema.ts";
import { plain } from "./helpers.ts";

initTheme("dark");

const theme = {
  appearance: "dark",
  getColorMode: () => "truecolor",
  getFgAnsi: () => "\x1b[38;2;1;2;3m",
  bold: (text: string) => text,
  fg: (_c: string, text: string) => text,
  bg: (_c: string, text: string) => text,
} as unknown as Theme;
const tui = { terminal: { rows: 40, columns: 120 }, requestRender: () => undefined } as unknown as TUI;

const longBody = Array.from({ length: 80 }, (_, i) => `line ${i + 1}`).join("\n\n");
const finding: Finding = {
  id: "F1",
  kind: "finding",
  severity: "high",
  file: "src/a.ts",
  startLine: 21,
  endLine: 21,
  sections: [
    { title: "Overview", body: "```text\nfn\n  call\n```", tone: "info" },
    { title: "Why", body: longBody, tone: "info" },
  ],
  plannedComment: "Fix it.",
};

function make(item: Finding = finding) {
  const parsed = parseReview({ title: "t", findings: [item] });
  assert.ok(parsed.ok);
  return new ReviewComponent(tui, theme, parsed.review, "/work/repo", () => undefined);
}

const wheel = (x: number, y: number, wheelDelta: number): TuiMouseEvent =>
  ({
    type: "wheel",
    button: "none",
    x,
    y,
    screenX: x,
    screenY: y,
    width: 120,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
    clickCount: 0,
  }) as unknown as TuiMouseEvent;

describe("ReviewComponent", () => {
  it("links the path with file://<abs>:<line> and shows the first section on top", () => {
    const lines = make().render(120);
    assert.ok(
      lines.some((line) => line.includes("\u001b]8;;file:///work/repo/src/a.ts:21\u001b\\")),
      "OSC 8 link",
    );
    const text = lines.map(plain).join("\n");
    assert.ok(text.includes("Overview"));
    assert.ok(!text.includes("line 80"), "the end of the sections is out of view until scrolled");
  });

  it("scrolls the sections with the wheel over them and back", () => {
    const component = make();
    const probe = component
      .render(120)
      .map(plain)
      .findIndex((row) => row.includes("Overview"));
    assert.ok(probe >= 0);
    const result = component.handleMouse(wheel(60, probe, 1));
    assert.equal(result?.handled, true);
    const down = component.render(120).map(plain).join("\n");
    assert.ok(!down.includes("Overview"), "three rows down: the first title scrolled away");
    component.handleMouse(wheel(60, probe, -1));
    assert.ok(component.render(120).map(plain).join("\n").includes("Overview"));
  });

  it("ignores the wheel outside the sections and other mouse events", () => {
    const component = make();
    component.render(120);
    assert.equal(component.handleMouse(wheel(2, 2, -1)), undefined);
    assert.equal(component.handleMouse({ ...wheel(60, 10, 0), type: "move" }), undefined);
  });

  it("PgDn scrolls down a page, PgUp comes back", () => {
    const component = make();
    component.render(120);
    component.handleInput("\x1b[6~");
    assert.ok(!component.render(120).map(plain).join("\n").includes("Overview"));
    component.handleInput("\x1b[5~");
    assert.ok(component.render(120).map(plain).join("\n").includes("Overview"));
  });

  it("a file outside the cwd is not linked", () => {
    const lines = make({ ...finding, file: "../../etc/passwd" }).render(120);
    assert.ok(!lines.join("").includes("\u001b]8;;file://"));
  });
});
