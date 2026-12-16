import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { demoReview, parseDemoArgs } from "../demo.ts";
import { parseReview } from "../schema.ts";
import { tierOf } from "../tiers.ts";

describe("demoReview", () => {
  for (const scope of ["mr", "local"] as const) {
    it(`${scope}: is valid and has both findings and risky changes`, () => {
      const parsed = parseReview(demoReview(scope));
      assert.ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
      const kinds = new Set(parsed.review.findings.map((f) => f.kind));
      assert.deepEqual([...kinds].sort(), ["change", "finding"]);
      assert.equal(parsed.review.scope, scope);
    });
  }

  it("every item opens with an Overview in the fixed template and follows its use-case section set", () => {
    const parsed = parseReview(demoReview("mr"));
    assert.ok(parsed.ok);
    for (const item of parsed.review.findings) {
      const [first] = item.sections;
      assert.equal(first?.title, "Overview", item.id);
      assert.match(first?.body ?? "", /\*\*Ce qui change\*\* :/, item.id);
      const titles = item.sections.map((section) => section.title);
      assert.deepEqual(
        titles,
        item.kind === "change"
          ? ["Overview", "Risk", "What to check", "Blast radius"]
          : ["Overview", "Risk", "Why", "Impact", "Fix"],
        item.id,
      );
      assert.equal(
        item.sections.some((section) => section.tone === "fix"),
        item.kind === "finding",
        item.id,
      );
    }
  });

  it("shows every attention tier, with a low-severity item that is still to decide", () => {
    const parsed = parseReview(demoReview("mr"));
    assert.ok(parsed.ok);
    const tiers = new Set(parsed.review.findings.map(tierOf));
    assert.deepEqual([...tiers].sort(), ["auto", "decide", "skim"]);
    const exception = parsed.review.findings.find(
      (f) => (f.severity === "low" || f.severity === "info") && tierOf(f) === "decide",
    );
    assert.ok(exception, "a low/info item kept in the decide tier by its zone or lane");
  });

  it("local findings carry no drafted comment, so the local set makes sense", () => {
    const parsed = parseReview(demoReview("local"));
    assert.ok(parsed.ok);
    const bare = parsed.review.findings.filter((f) => f.kind === "finding" && f.plannedComment === "");
    assert.ok(bare.length >= 3);
  });
});

describe("parseDemoArgs", () => {
  const cases: [string, unknown][] = [
    ["", { mode: "agent", scope: "mr" }],
    ["agent local", { mode: "agent", scope: "local" }],
    ["  AGENT   MR ", { mode: "agent", scope: "mr" }],
    ["ui local", { mode: "ui", scope: "local" }],
    ["ui", { mode: "ui", scope: "mr" }],
    ["local", { mode: "ui", scope: "local" }],
  ];
  for (const [args, expected] of cases) {
    it(JSON.stringify(args), () => assert.deepEqual(parseDemoArgs(args), expected));
  }

  it("rejects unknown words with the usage", () => {
    const result = parseDemoArgs("tabs");
    assert.equal(result.mode, "invalid");
    assert.match(result.mode === "invalid" ? result.message : "", /Usage/);
  });
});
