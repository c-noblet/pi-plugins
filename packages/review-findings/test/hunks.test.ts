import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { computeHunks, isAnchored, isSafeRef, parseHunks, unanchoredIds } from "../hunks.ts";
import { parseReview } from "../schema.ts";
import { initState, reduce, toDecisions } from "../state.ts";

let dir = "";
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);

before(() => {
  dir = mkdtempSync(join(tmpdir(), "rf-hunks-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  git("config", "commit.gpgsign", "false");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/a.ts"), `${numbered(40).join("\n")}\n`);
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("tag", "base");
  const edited = numbered(40);
  edited[4] = "line 5 changed";
  edited.splice(30, 0, "added after 30");
  writeFileSync(join(dir, "src/a.ts"), `${edited.join("\n")}\n`);
  git("commit", "-qam", "head");
  git("tag", "head");
});

after(() => rmSync(dir, { recursive: true, force: true }));

describe("computeHunks", () => {
  it("returns the two hunks of the diff with their new-side ranges", () => {
    const hunks = computeHunks(dir, "base", "head", "src/a.ts");
    assert.ok(hunks !== undefined);
    assert.equal(hunks.length, 2);
    assert.equal(hunks[0]?.newStart, 2);
    assert.ok(hunks[0]?.lines.includes("+line 5 changed"));
    assert.ok(hunks[1]?.lines.includes("+added after 30"));
  });

  it("returns no hunk for an untouched file and undefined for a bad ref", () => {
    assert.deepEqual(computeHunks(dir, "base", "head", "nope.ts"), []);
    assert.equal(computeHunks(dir, "base", "missing-ref", "src/a.ts"), undefined);
    assert.equal(computeHunks(dir, "--output=/tmp/x", "head", "src/a.ts"), undefined);
  });

  it("rejects option-like and range refs", () => {
    assert.ok(isSafeRef("origin/main") && isSafeRef("e41d07c") && isSafeRef("HEAD~2"));
    assert.ok(!isSafeRef("-x") && !isSafeRef("a..b") && !isSafeRef("a b") && !isSafeRef(""));
  });
});

describe("anchoring", () => {
  it("anchors a range touching a hunk and not one outside every hunk", () => {
    const hunks = computeHunks(dir, "base", "head", "src/a.ts") ?? [];
    assert.ok(isAnchored(hunks, 5, 5));
    assert.ok(isAnchored(hunks, 28, 40));
    assert.ok(!isAnchored(hunks, 15, 18));
  });

  it("anchors on a pure deletion line", () => {
    const hunks = parseHunks("@@ -3,2 +3,0 @@\n-a\n-b\n");
    assert.ok(isAnchored(hunks, 3, 3));
    assert.ok(!isAnchored(hunks, 10, 10));
  });

  it("lists a no-anchor finding and never carries its comment into the decision", () => {
    const f = (id: string, file: string, startLine: number) => ({
      id,
      severity: "medium",
      file,
      startLine,
      endLine: startLine,
      sections: [{ title: "Overview", body: "x" }],
      plannedComment: "post me",
    });
    const parsed = parseReview({
      title: "MR",
      findings: [f("A", "src/a.ts", 5), f("B", "src/a.ts", 16), f("C", "other.ts", 1)],
    });
    assert.ok(parsed.ok);
    const unanchored = unanchoredIds(dir, "base", "head", parsed.review.findings);
    assert.deepEqual(unanchored, ["B", "C"]);

    let state = initState({ ...parsed.review, unanchored });
    for (const id of state.order) {
      state = reduce({ ...state, cursor: state.order.indexOf(id), choice: 0 }, { type: "shortcut", letter: "c" });
      state = reduce(state, { type: "commitEdit", text: "post me" });
    }
    const decisions = toDecisions(state);
    assert.deepEqual(
      decisions.map((d) => [d.id, d.noAnchor, d.comment]),
      [
        ["A", undefined, "post me"],
        ["B", true, null],
        ["C", true, null],
      ],
    );
  });
});
