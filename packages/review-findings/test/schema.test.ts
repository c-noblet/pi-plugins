import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { MAX_FINDINGS, parseReview, sanitizeText, undoDoubleEncoding } from "../schema.ts";

const finding = {
  id: "F1",
  severity: "high",
  file: "src/a.ts",
  startLine: 10,
  endLine: 12,
  sections: [
    { title: "Overview", body: "```text\nfn\n  call\n```" },
    { title: "Why", body: "because" },
  ],
  plannedComment: "please fix",
};

const review = (overrides: Record<string, unknown> = {}) => ({ title: "MR !12", findings: [finding], ...overrides });

describe("sanitizeText", () => {
  it("strips ANSI/OSC sequences, control characters and carriage returns but keeps newlines", () => {
    const dirty = "ok\x1b[31mred\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07 a\x00b\r\nline2\x7f\u009b";
    assert.equal(sanitizeText(dirty), "okred link ab\nline2");
  });

  it("expands tabs to two spaces", () => {
    assert.equal(sanitizeText("\tx"), "  x");
  });
});

describe("parseReview", () => {
  it("accepts a minimal valid review and defaults optional fields to undefined", () => {
    const result = parseReview(review());
    assert.ok(result.ok);
    assert.equal(result.review.title, "MR !12");
    assert.equal(result.review.findings[0]?.lane, undefined);
    assert.equal(result.review.findings[0]?.zone, undefined);
  });

  it("keeps optional lane, zone and context", () => {
    const result = parseReview(
      review({ context: "head e41d07c", findings: [{ ...finding, lane: "red", zone: "auth" }] }),
    );
    assert.ok(result.ok);
    assert.equal(result.review.context, "head e41d07c");
    assert.deepEqual([result.review.findings[0]?.lane, result.review.findings[0]?.zone], ["red", "auth"]);
  });

  it("rejects non-objects and missing title", () => {
    assert.ok(!parseReview(null).ok);
    assert.ok(!parseReview({ findings: [finding] }).ok);
  });

  it("rejects an empty findings list", () => {
    const result = parseReview(review({ findings: [] }));
    assert.ok(!result.ok);
    assert.match(result.errors.join("\n"), /findings/);
  });

  it("rejects duplicate ids", () => {
    const result = parseReview(review({ findings: [finding, finding] }));
    assert.ok(!result.ok);
    assert.match(result.errors.join("\n"), /duplicate id "F1"/);
  });

  it("rejects an unknown severity and reports the finding id", () => {
    const result = parseReview(review({ findings: [{ ...finding, severity: "blocker" }] }));
    assert.ok(!result.ok);
    assert.match(result.errors.join("\n"), /F1.*severity/);
  });

  it("rejects endLine before startLine and non-positive lines", () => {
    assert.ok(!parseReview(review({ findings: [{ ...finding, startLine: 5, endLine: 4 }] })).ok);
    assert.ok(!parseReview(review({ findings: [{ ...finding, startLine: 0 }] })).ok);
    assert.ok(!parseReview(review({ findings: [{ ...finding, startLine: 1.5 }] })).ok);
  });

  it("rejects empty required strings", () => {
    for (const key of ["id", "file", "plannedComment"]) {
      assert.ok(!parseReview(review({ findings: [{ ...finding, [key]: "  " }] })).ok, key);
    }
  });

  it("sanitizes every agent-supplied string", () => {
    const result = parseReview(
      review({
        title: "MR\x1b[2J",
        findings: [
          { ...finding, sections: [{ title: "T\x1b[2Jx", body: "x\x1b]0;pwn\x07y" }], plannedComment: "a\tb" },
        ],
      }),
    );
    assert.ok(result.ok);
    assert.equal(result.review.title, "MR");
    assert.deepEqual(result.review.findings[0]?.sections, [{ title: "Tx", body: "xy", tone: "info" }]);
    assert.equal(result.review.findings[0]?.plannedComment, "a  b");
  });

  it("requires sections: 1 to 8 of them", () => {
    const { sections: _omitted, ...without } = finding;
    for (const sections of [undefined, [], "text"]) {
      const result = parseReview(review({ findings: [sections === undefined ? without : { ...finding, sections }] }));
      assert.ok(!result.ok && /sections/.test(result.errors.join("\n")), JSON.stringify(sections));
    }
    const nine = Array.from({ length: 9 }, (_, i) => ({ title: `S${i}`, body: "b" }));
    const tooMany = parseReview(review({ findings: [{ ...finding, sections: nine }] }));
    assert.ok(!tooMany.ok);
    assert.match(tooMany.errors.join("\n"), /more than 8/);
    assert.ok(parseReview(review({ findings: [{ ...finding, sections: nine.slice(0, 8) }] })).ok);
  });

  it("validates each section: non-empty title (<= 60) and body, known tone, info by default", () => {
    const bad = (section: unknown) => parseReview(review({ findings: [{ ...finding, sections: [section] }] }));
    assert.ok(!bad({ title: " ", body: "b" }).ok);
    assert.ok(!bad({ title: "t", body: "" }).ok);
    assert.ok(!bad({ title: "t".repeat(61), body: "b" }).ok);
    assert.ok(!bad({ title: "t", body: "b".repeat(8001) }).ok);
    assert.ok(!bad({ title: "t", body: "b", tone: "loud" }).ok);
    assert.ok(!bad("just text").ok);
    const ok = parseReview(
      review({
        findings: [
          {
            ...finding,
            sections: [
              { title: "a\nb", body: "l1\nl2" },
              { title: "Fix", body: "x", tone: "fix" },
            ],
          },
        ],
      }),
    );
    assert.ok(ok.ok);
    assert.deepEqual(ok.review.findings[0]?.sections, [
      { title: "a b", body: "l1\nl2", tone: "info" },
      { title: "Fix", body: "x", tone: "fix" },
    ]);
  });

  it("silently ignores the legacy overview / why / suggestedFix / hunk fields", () => {
    const result = parseReview(
      review({ findings: [{ ...finding, overview: "o", why: "w", suggestedFix: "s", hunk: "h" }] }),
    );
    assert.ok(result.ok);
    const keys = Object.keys(result.review.findings[0] ?? {});
    for (const legacy of ["overview", "why", "suggestedFix", "hunk"]) {
      assert.ok(!keys.includes(legacy), legacy);
    }
  });

  it("collects all errors instead of stopping at the first", () => {
    const result = parseReview(review({ findings: [{ ...finding, severity: "x", file: "" }] }));
    assert.ok(!result.ok);
    assert.ok(result.errors.length >= 2);
  });
});

describe("undoDoubleEncoding", () => {
  it("decodes a findings array sent as a JSON string", () => {
    const out = undoDoubleEncoding({ title: "t", findings: JSON.stringify([finding]) });
    assert.deepEqual(out, { title: "t", findings: [finding] });
  });

  it("leaves proper arrays, other strings and non-objects alone", () => {
    assert.deepEqual(undoDoubleEncoding({ findings: [finding] }), { findings: [finding] });
    assert.deepEqual(undoDoubleEncoding({ findings: "not json" }), { findings: "not json" });
    assert.deepEqual(undoDoubleEncoding({ findings: '{"a":1}' }), { findings: '{"a":1}' });
    assert.equal(undoDoubleEncoding("x"), "x");
    assert.equal(undoDoubleEncoding(null), null);
  });
});

describe("hostile text in short fields", () => {
  const parse = (override: Record<string, unknown>) =>
    parseReview({ title: "t", findings: [{ ...finding, ...override }] });

  it("flattens line breaks in single-row fields and keeps them in prose", () => {
    const result = parseReview({
      title: "a\nb\r\nc",
      context: "x\ny",
      findings: [{ ...finding, id: "F\n1", file: "src/a\n.ts", sections: [{ title: "T", body: "l1\nl2" }] }],
    });
    assert.ok(result.ok);
    assert.equal(result.review.title, "a b c");
    assert.equal(result.review.context, "x y");
    assert.equal(result.review.findings[0]?.id, "F 1");
    assert.equal(result.review.findings[0]?.file, "src/a .ts");
    assert.equal(result.review.findings[0]?.sections[0]?.body, "l1\nl2");
  });

  it("strips bidi and zero-width formatting characters", () => {
    assert.equal(sanitizeText("src/‮gnp.​ts"), "src/gnp.ts");
  });

  it("rejects over-long optional fields", () => {
    const result = parse({ zone: "z".repeat(9000), file: "f".repeat(9000) });
    assert.ok(!result.ok);
    assert.equal(result.errors.length, 2);
  });
});

describe("scope and kind", () => {
  it("defaults to an MR review of findings", () => {
    const result = parseReview(review());
    assert.ok(result.ok);
    assert.equal(result.review.scope, "mr");
    assert.equal(result.review.findings[0]?.kind, "finding");
  });

  it("keeps scope and kind", () => {
    const result = parseReview(
      review({ scope: "local", findings: [{ ...finding, kind: "change", plannedComment: "q?" }] }),
    );
    assert.ok(result.ok);
    assert.deepEqual([result.review.scope, result.review.findings[0]?.kind], ["local", "change"]);
  });

  it("rejects unknown scope and kind", () => {
    for (const override of [{ scope: "remote" }, { findings: [{ ...finding, kind: "idea" }] }]) {
      assert.ok(!parseReview(review(override)).ok, JSON.stringify(override));
    }
  });

  it("a local finding needs no planned comment, an MR finding or a change does", () => {
    const { plannedComment: _drop, ...bare } = finding;
    const local = parseReview(review({ scope: "local", findings: [bare] }));
    assert.ok(local.ok);
    assert.equal(local.review.findings[0]?.plannedComment, "");
    assert.ok(!parseReview(review({ scope: "mr", findings: [bare] })).ok);
    assert.ok(!parseReview(review({ scope: "local", findings: [{ ...bare, kind: "change" }] })).ok);
  });
});

describe("findings limit", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...finding, id: `F${i}` }));

  it("accepts exactly MAX_FINDINGS items and rejects one more, naming the limit", () => {
    assert.ok(parseReview(review({ findings: many(MAX_FINDINGS) })).ok);
    const over = parseReview(review({ findings: many(MAX_FINDINGS + 1) }));
    assert.ok(!over.ok);
    assert.match(over.errors.join("\n"), new RegExp(`at most ${MAX_FINDINGS} findings`));
  });

  it("keeps 40 items valid (the ticket's floor)", () => {
    assert.ok(MAX_FINDINGS >= 40);
    assert.ok(parseReview(review({ findings: many(40) })).ok);
  });
});
