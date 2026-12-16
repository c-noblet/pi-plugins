import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Finding } from "../schema.ts";

import { budgetLine, estimateMinutes, isSensitiveZone, SENSITIVE_ZONE_KEYWORDS, tierOf } from "../tiers.ts";

const of = (severity: Finding["severity"], extra: Partial<Pick<Finding, "lane" | "zone">> = {}) =>
  tierOf({ severity, ...extra });

describe("tierOf", () => {
  it("critical and high are always to decide", () => {
    assert.equal(of("critical"), "decide");
    assert.equal(of("high"), "decide");
  });

  it("medium is to skim, low and info are auto", () => {
    assert.equal(of("medium"), "skim");
    assert.equal(of("low"), "auto");
    assert.equal(of("info"), "auto");
  });

  it("the red lane forces decide whatever the severity", () => {
    assert.equal(of("info", { lane: "red" }), "decide");
    assert.equal(of("medium", { lane: "red" }), "decide");
    assert.equal(of("low", { lane: "yellow" }), "auto");
    assert.equal(of("low", { lane: "green" }), "auto");
  });

  it("a sensitive zone forces decide whatever the severity", () => {
    assert.equal(of("low", { zone: "auth" }), "decide");
    assert.equal(of("info", { zone: "Payments" }), "decide");
    assert.equal(of("medium", { zone: "kyc" }), "decide");
    assert.equal(of("low", { zone: "documents" }), "auto");
  });
});

describe("isSensitiveZone", () => {
  it("matches every keyword, case-insensitively", () => {
    for (const keyword of SENSITIVE_ZONE_KEYWORDS) {
      assert.ok(isSensitiveZone(keyword), keyword);
      assert.ok(isSensitiveZone(keyword.toUpperCase()), keyword.toUpperCase());
    }
  });

  it("matches the start of a word, separators included", () => {
    assert.ok(isSensitiveZone("authentication"));
    assert.ok(isSensitiveZone("billing-service"));
    assert.ok(isSensitiveZone("core/permissions"));
    assert.ok(isSensitiveZone("data-loss"));
    assert.ok(isSensitiveZone("data_loss"));
  });

  it("does not match inside a word, nor an absent zone", () => {
    assert.ok(!isSensitiveZone("oracle"));
    assert.ok(!isSensitiveZone("documents"));
    assert.ok(!isSensitiveZone(undefined));
    assert.ok(!isSensitiveZone(""));
  });
});

describe("budget", () => {
  it("estimates 2 min per decide, 0.5 per skim, 0 per auto, rounded up", () => {
    assert.equal(estimateMinutes({ decide: 3, skim: 4, auto: 2 }), 8);
    assert.equal(estimateMinutes({ decide: 0, skim: 1, auto: 9 }), 1);
    assert.equal(estimateMinutes({ decide: 0, skim: 0, auto: 5 }), 0);
  });

  it("formats the line and hides the estimate at 0", () => {
    assert.equal(budgetLine({ decide: 3, skim: 4, auto: 2 }), "3 to decide · 4 to skim · 2 auto · ~8 min left");
    assert.equal(budgetLine({ decide: 0, skim: 0, auto: 2 }), "0 to decide · 0 to skim · 2 auto");
  });
});
