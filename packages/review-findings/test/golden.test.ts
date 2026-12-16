import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { renderScreen } from "../render-screen.ts";
import { parseReview, type Review } from "../schema.ts";
import { initState } from "../state.ts";
import { plain, testPalette } from "./helpers.ts";

/** Plain-text goldens. Regenerate with `UPDATE_GOLDEN=1 npm test` and review the diff. */
const GOLDEN_DIR = join(dirname(fileURLToPath(import.meta.url)), "golden");
const WIDTHS = [50, 80, 120] as const;
const HEIGHT = 30;

const diffBlock = (lines: string[]) => `\`\`\`diff\n${lines.join("\n")}\n\`\`\``;
const long = `${"verylongidentifier_".repeat(12)}end`;

const cases: Record<string, string> = {
  modification: diffBlock(["@@ -10,3 +10,3 @@", " keep()", "-oldCall(a)", "+newCall(a, b)", " tail()"]),
  "pure-addition": diffBlock(["@@ -0,0 +1,3 @@", "+const a = 1;", "+const b = 2;", "+export { a, b };"]),
  "pure-deletion": diffBlock(["@@ -4,3 +3,0 @@", "-removeMe();", "-andMe();", "-andMeToo();"]),
  "long-line": diffBlock(["@@ -1 +1 @@", `-short`, `+${long}`]),
  "tall-hunk": diffBlock(["@@ -1,60 +1,60 @@", ...Array.from({ length: 60 }, (_, i) => `+added line ${i + 1}`)]),
};

const reviewFor = (name: string, body: string): Review => {
  const parsed = parseReview({
    title: `Golden ${name}`,
    findings: [
      {
        id: "G1",
        severity: "high",
        file: "src/a.ts",
        startLine: 10,
        endLine: 12,
        sections: [
          { title: "Overview", body: `**Ce qui change** : ${name}\n${body}` },
          { title: "Risk", body: "Can break callers.", tone: "risk" },
        ],
        plannedComment: "Please check.",
      },
    ],
  });
  assert.ok(parsed.ok);
  return parsed.review;
};

describe("renderScreen goldens", () => {
  for (const [name, body] of Object.entries(cases)) {
    for (const width of WIDTHS) {
      it(`${name} at ${width} columns`, () => {
        const { lines } = renderScreen({
          state: initState(reviewFor(name, body)),
          width,
          height: HEIGHT,
          palette: testPalette,
        });
        assert.ok(Math.max(...lines.map(visibleWidth)) <= width, "a row is wider than the terminal");
        assert.ok(lines.length <= HEIGHT);
        const actual = `${lines.map((line) => plain(line).trimEnd()).join("\n")}\n`;
        const file = join(GOLDEN_DIR, `${name}-${width}.txt`);
        if (process.env.UPDATE_GOLDEN === "1" || !existsSync(file)) {
          mkdirSync(GOLDEN_DIR, { recursive: true });
          writeFileSync(file, actual);
        }
        assert.equal(actual, readFileSync(file, "utf8"));
      });
    }
  }
});
