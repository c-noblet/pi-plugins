import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { renderScreen, type ScreenInput } from "../render-screen.ts";
import { type Finding, parseReview, type Review } from "../schema.ts";
import { initState, reduce, type Action } from "../state.ts";
import { BG, BUTTON_BG, plain, testPalette } from "./helpers.ts";

const finding = (id: string, severity: Finding["severity"], extra: Partial<Finding> = {}): Finding => ({
  id,
  kind: "finding",
  severity,
  file: "apps/api/src/kyc/upload.ts",
  startLine: 42,
  endLine: 44,
  sections: [
    { title: "Overview", body: "```text\nuploadKyc\n  sanitize(name)\n```", tone: "info" },
    { title: "Why", body: "Original file name reaches storage unsanitised.", tone: "info" },
  ],
  plannedComment: "Please sanitize the file name before it reaches storage.",
  ...extra,
});

const sections = (why: string): Finding["sections"] => [
  { title: "Overview", body: "```text\nuploadKyc\n  sanitize(name)\n```", tone: "info" },
  { title: "Why", body: why, tone: "info" },
];

const review: Review = {
  title: "MR !482 add upload limit",
  context: "head e41d07c",
  scope: "mr",
  findings: [
    finding("L1", "low", { file: "README.md" }),
    finding("H1", "high", {
      zone: "documents",
      lane: "yellow",
      sections: [
        ...sections("Original file name reaches storage unsanitised."),
        { title: "Fix", body: "Call sanitizeFileName() first.", tone: "fix" },
      ],
    }),
    finding("C1", "critical", { file: "apps/api/src/auth/session.ts" }),
  ],
};

const base = (
  width: number,
  height: number,
  actions: Action[] = [],
  editorLines?: string[],
  source: Review = review,
): ScreenInput => ({
  state: actions.reduce(reduce, initState(source)),
  width,
  height,
  palette: testPalette,
  ...(editorLines === undefined ? {} : { editorLines }),
});

const fix: Action = { type: "shortcut", letter: "f" };
const text = (input: ScreenInput) => renderScreen(input).lines.map((line) => plain(line).trimEnd());

describe("renderScreen list", () => {
  it("lists findings by severity with status markers and the selection arrow", () => {
    const out = text(base(120, 30, [fix, { type: "toggleAuto" }]));
    const rows = out.filter((row) => /\b(C1|H1|L1)\b/.test(row.split("│")[0] ?? ""));
    assert.match(rows[0] ?? "", /^ {2}● CRIT\s+C1/);
    assert.match(rows[1] ?? "", /^› ○ HIGH\s+H1/);
    assert.match(rows[2] ?? "", /^ {2}○ LOW\s+L1/);
  });

  it("shows the edited and note flags", () => {
    const out = text(
      base(120, 30, [
        { type: "editText" },
        { type: "commitEdit", text: "Reworded." },
        { type: "beginNote" },
        { type: "commitEdit", text: "check with Bob" },
      ]),
    ).join("\n");
    assert.match(out, /C1.*✎/);
    assert.match(out, /H1.*✉/);
  });

  it("highlights the selected row with the selection background", () => {
    const lines = renderScreen(base(120, 30)).lines;
    assert.ok(lines.some((line) => line.includes(BG.selected) && plain(line).includes("C1")));
  });
});

describe("renderScreen detail", () => {
  it("shows id, severity, zone, lane, location, every agent section and the planned comment", () => {
    const out = text(base(140, 40, [{ type: "move", delta: 1 }])).join("\n");
    for (const expected of [
      "H1",
      "HIGH",
      "zone documents",
      "lane yellow",
      "apps/api/src/kyc/upload.ts:42-44",
      "Overview",
      "sanitize(name)",
      "Why",
      "Original file name reaches storage unsanitised.",
      "Fix",
      "Call sanitizeFileName() first.",
      "Planned comment",
      "Please sanitize the file name",
    ]) {
      assert.ok(out.includes(expected), `missing: ${expected}`);
    }
  });

  it("tags an edited comment and shows the note", () => {
    const out = text(
      base(140, 40, [
        { type: "editText" },
        { type: "commitEdit", text: "Reworded." },
        { type: "jump", to: "first" },
        { type: "beginNote" },
        { type: "commitEdit", text: "check with Bob" },
        { type: "jump", to: "first" },
      ]),
    ).join("\n");
    assert.match(out, /Planned comment \(edited\)/);
    assert.match(out, /Reworded\./);
    assert.match(out, /Note/);
    assert.match(out, /check with Bob/);
  });

  it("scrolls long content and reports the range", () => {
    const longBody = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n\n");
    const long: Review = {
      title: "t",
      scope: "mr",
      findings: [finding("C1", "critical", { sections: [{ title: "Why", body: longBody, tone: "info" }] })],
    };
    const input = (scroll: number): ScreenInput => ({
      ...base(120, 20),
      state: { ...initState(long), scroll },
    });
    const top = renderScreen(input(0));
    assert.ok(top.maxScroll > 0);
    assert.ok(top.pageSize > 0);
    assert.ok(plain(top.lines.join("\n")).includes("line 0"));
    assert.ok(!plain(top.lines.join("\n")).includes("line 39"));
    const bottom = renderScreen(input(top.maxScroll));
    assert.ok(plain(bottom.lines.join("\n")).includes("line 39"));
    assert.ok(plain(bottom.lines.join("\n")).includes("▲"), "range label shows there is more above");
    // The user's own texts sit under the agent's sections in the same scroll.
    assert.ok(plain(bottom.lines.join("\n")).includes("Planned comment"));
  });

  it("pins the editor lines under the detail while editing", () => {
    const out = text(base(120, 30, [{ type: "editText" }], ["EDITOR-LINE-1", "EDITOR-LINE-2"]));
    const last = out.findLastIndex((row) => row.includes("EDITOR-LINE-2"));
    const first = out.findIndex((row) => row.includes("EDITOR-LINE-1"));
    assert.ok(first > 0 && last === first + 1);
    assert.ok(out.join("\n").includes("Enter save"));
  });
});

describe("renderScreen layout and size", () => {
  it("never exceeds the width or the height budget, split or stacked", () => {
    for (const width of [30, 40, 60, 80, 99, 100, 120, 200]) {
      for (const height of [18, 24, 40]) {
        const { lines } = renderScreen(base(width, height, [{ type: "move", delta: 1 }]));
        assert.ok(lines.length <= height, `${width}x${height}: ${lines.length} rows`);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${width}x${height}: ${JSON.stringify(plain(line))}`);
        }
      }
    }
  });

  it("puts list and detail side by side when wide and stacks them when narrow", () => {
    const wide = text(base(140, 30));
    assert.ok(
      wide.some((row) => /CRIT\s+C1.*│ .*C1/.test(row) || /│ apps\/api\/src\/auth\/session\.ts:42-44/.test(row)),
      "list and detail share a row",
    );
    const narrow = text(base(80, 40));
    const listRow = narrow.findIndex((row) => /^› ○ CRIT\s+C1/.test(row));
    const detailRow = narrow.findIndex((row) => row.includes("apps/api/src/auth/session.ts:42-44"));
    assert.ok(listRow >= 0 && detailRow > listRow);
  });

  it("shows the title and context", () => {
    const out = text(base(120, 30)).join("\n");
    assert.ok(out.includes("MR !482 add upload limit") && out.includes("head e41d07c"));
  });
});

describe("renderScreen sections", () => {
  const input = (item: Finding, actions: Action[] = []): ScreenInput =>
    base(120, 40, actions, undefined, { ...review, findings: [item] });

  it("renders the agent sections first, in order, each with a bold title and a barred body", () => {
    const item = finding("S1", "high", {
      sections: [
        { title: "Overview", body: "first body", tone: "info" },
        { title: "Impact", body: "second body", tone: "risk" },
        { title: "Fix", body: "third body", tone: "fix" },
      ],
    });
    const rows = renderScreen(input(item)).lines;
    const out = rows.map(plain);
    const at = (needle: string) => out.findIndex((row) => row.includes(needle));
    assert.ok(at("Overview") >= 0 && at("Overview") < at("Impact") && at("Impact") < at("Fix"));
    assert.ok(at("Planned comment") > at("Fix"), "the Owner's texts come after the agent's sections");
    assert.ok(
      rows.some((row) => row.includes("\x1b[1mOverview")),
      "title in bold",
    );
    assert.ok(
      out.some((row) => row.includes("│ first body")),
      "body behind a bar",
    );
  });

  it("colours the bar by tone: info dim, risk warning, fix success", () => {
    const item = finding("S1", "high", {
      sections: [
        { title: "A", body: "info body", tone: "info" },
        { title: "B", body: "risk body", tone: "risk" },
        { title: "C", body: "fix body", tone: "fix" },
      ],
    });
    const rows = renderScreen(input(item)).lines;
    const barOf = (body: string) =>
      [...(rows.find((row) => row.includes(body))?.matchAll(/(\x1b\[\d+m)│\x1b\[0m /g) ?? [])].at(-1)?.[1];
    assert.equal(barOf("info body"), "\x1b[2m");
    assert.equal(barOf("risk body"), "\x1b[33m");
    assert.equal(barOf("fix body"), "\x1b[32m");
  });

  it("puts the Owner's texts last in a fixed order: comment, correction, investigation, note", () => {
    const item = finding("S1", "high", { kind: "change" });
    const out = plain(
      renderScreen(
        base(
          120,
          60,
          [
            { type: "shortcut", letter: "r" },
            { type: "commitEdit", text: "CORR" },
            { type: "jump", to: "first" },
            { type: "beginNote" },
            { type: "commitEdit", text: "NOTE" },
            { type: "jump", to: "first" },
          ],
          undefined,
          { ...review, findings: [item] },
        ),
      ).lines.join("\n"),
    );
    const order = ["Overview", "Question to ask", "Wanted correction", "Note"].map((title) => out.indexOf(title));
    assert.ok(
      order.every((i) => i >= 0),
      JSON.stringify(order),
    );
    assert.deepEqual(
      order,
      [...order].sort((x, y) => x - y),
    );
  });

  it("shows no diff, overview toggle or d key hint", () => {
    const out = plain(renderScreen(input(finding("S1", "high"))).lines.join("\n"));
    assert.doesNotMatch(out, /d diff|d overview|diff\/overview/);
  });
});

describe("renderScreen footer", () => {
  it("shows counts and the key hints", () => {
    const out = text(base(160, 30, [fix, { type: "shortcut", letter: "x" }])).join("\n");
    assert.match(out, /✓2 ○1/);
    for (const hint of ["←→ action", "Enter confirm", "↑↓ item", "e edit text", "n note", "s submit", "Esc cancel"]) {
      assert.ok(out.includes(hint), hint);
    }
  });

  it("shows the notice when submit is refused", () => {
    const out = text(base(140, 30, [{ type: "jump", to: "last" }, { type: "submit" }])).join("\n");
    assert.match(out, /Decide C1/);
  });

  it("asks for confirmation before submitting undecided findings", () => {
    const out = text(base(140, 30, [fix, fix, { type: "submit" }])).join("\n");
    assert.match(out, /1 undecided item will be ignored/);
  });

  it("asks for confirmation before discarding work", () => {
    const out = text(base(140, 30, [fix, { type: "cancel" }])).join("\n");
    assert.match(out, /Discard/);
  });
});

describe("renderScreen with a parsed review", () => {
  it("renders what parseReview produced", () => {
    const parsed = parseReview(review);
    assert.ok(parsed.ok);
    const lines = renderScreen({ ...base(100, 30), state: initState(parsed.review) }).lines;
    assert.ok(lines.length > 5);
  });
});

describe("renderScreen robustness", () => {
  it("never exceeds the height, even with a tall pinned editor", () => {
    const editor = Array.from({ length: 40 }, (_, i) => `editor line ${i}`);
    const screen = renderScreen(base(100, 20, [{ type: "editText" }], editor));
    assert.ok(screen.lines.length <= 20, `got ${screen.lines.length} rows`);
    assert.ok(screen.pageSize >= 3);
  });

  it("shortens wide-character paths by columns", () => {
    const wide: Review = {
      ...review,
      findings: [finding("W1", "high", { file: "日本語/ディレクトリ/とても/長い/ファイル名.ts" })],
    };
    const input: ScreenInput = { ...base(60, 20), state: initState(wide) };
    for (const row of renderScreen(input).lines) {
      assert.ok(visibleWidth(row) <= 60);
    }
  });
});

describe("renderScreen actions", () => {
  it("columns: shows the item's actions as chips with the highlighted and chosen ones marked", () => {
    const out = text(base(140, 40)).join("\n");
    for (const label of ["Comment on MR", "Fix", "Comment + fix", "Ignore"]) {
      assert.ok(out.includes(label), label);
    }
    const lines = renderScreen(base(140, 40)).lines;
    assert.ok(
      lines.some((line) => line.includes(`${BUTTON_BG.focus}  Comment on MR  `)),
      "the highlighted action is a focused pill",
    );
    assert.ok(
      lines.some((line) => line.includes(`${BUTTON_BG.idle}  Fix  `)),
      "the others are idle pills",
    );
    assert.ok(
      lines.some((line) => line.includes(`${BUTTON_BG.danger}  Ignore  `)),
      "Ignore is visually distinct",
    );
    const chosen = text(
      base(140, 40, [
        { type: "jump", to: "first" },
        { type: "cycle", delta: 1 },
        { type: "enter" },
        { type: "jump", to: "first" },
      ]),
    ).join("\n");
    assert.match(chosen, /✓ Fix/);
  });

  it("local scope offers its own action set", () => {
    const local: Review = { ...review, scope: "local" };
    const out = text(base(140, 40, [], undefined, local)).join("\n");
    for (const label of ["Fix", "Keep as todo", "Ignore", "Edit then fix"]) {
      assert.ok(out.includes(label), label);
    }
    assert.ok(!out.includes("Comment on MR"));
  });

  it("risky changes: Δ tag, their own wording and actions", () => {
    const change: Review = { ...review, findings: [finding("R1", "high", { kind: "change" })] };
    const out = text(base(140, 40, [], undefined, change)).join("\n");
    assert.match(out, /Δ/);
    assert.match(out, /RISKY CHANGE/);
    for (const label of ["Understood", "Ask a question", "Request change", "Keep as todo"]) {
      assert.ok(out.includes(label), label);
    }
    assert.match(out, /Question to ask/);
  });

  it("shows the wanted correction after Request change", () => {
    const change: Review = { ...review, findings: [finding("R1", "high", { kind: "change" })] };
    const out = text(
      base(
        140,
        40,
        [
          { type: "shortcut", letter: "r" },
          { type: "commitEdit", text: "drop in a later release" },
          { type: "jump", to: "first" },
        ],
        undefined,
        change,
      ),
    ).join("\n");
    assert.match(out, /Wanted correction/);
    assert.match(out, /drop in a later release/);
  });

  it("the Submit batch row closes the list and shows a summary", () => {
    const out = text(base(140, 40, [fix, { type: "jump", to: "last" }]));
    assert.ok(out.some((row) => /^› ▶ Submit batch 1\/3/.test(row)));
    const joined = out.join("\n");
    assert.match(joined, /1 of 3 items have an action, 2 will be ignored/);
    assert.match(joined, /Fix: 1/);
    assert.match(joined, /Undecided: H1, L1/);
  });

  it("fits every scope and mode in small terminals", () => {
    const mixed: Review = { ...review, findings: [...review.findings, finding("R1", "medium", { kind: "change" })] };
    {
      for (const scope of ["mr", "local"] as const) {
        for (const width of [40, 60, 80, 120]) {
          for (const actions of [[], [{ type: "enter" }], [{ type: "jump", to: "last" }]] as Action[][]) {
            const { lines } = renderScreen(base(width, 20, actions, undefined, { ...mixed, scope }));
            assert.ok(lines.length <= 20, `${scope} ${width}: ${lines.length} rows`);
            for (const line of lines) {
              assert.ok(visibleWidth(line) <= width, `${scope} ${width}: ${JSON.stringify(plain(line))}`);
            }
          }
        }
      }
    }
  });
});

describe("renderScreen v3 layout", () => {
  const body = Array.from({ length: 6 }, (_, i) => `line ${i}`).join("\n\n");
  const one: Review = {
    title: "t",
    scope: "mr",
    findings: [
      finding("C1", "critical", {
        sections: [
          { title: "Overview", body, tone: "info" },
          { title: "Why", body: "why body", tone: "info" },
        ],
      }),
    ],
  };
  const screen = (extra: Partial<ScreenInput> = {}) => renderScreen({ ...base(120, 36, [], undefined, one), ...extra });

  it("puts the action row below the sections", () => {
    const rows = screen().lines.map(plain);
    const overview = rows.findIndex((row) => row.includes("line 5"));
    const why = rows.findIndex((row) => row.includes("Why"));
    const chips = rows.findIndex((row) => row.includes("Comment on MR"));
    assert.ok(overview > 0 && why > overview && chips > why, `overview ${overview}, why ${why}, chips ${chips}`);
  });

  it("puts the budget line under the title and keeps text off the separator", () => {
    const rows = screen().lines.map(plain);
    assert.match(rows[1] ?? "", /to decide/, "budget row under the header");
    assert.ok(
      rows.some((row) => /│ Why/.test(row)),
      "one column of padding after the separator",
    );
  });

  it("wraps the path in an OSC 8 hyperlink when a link target is given, with the same visible text", () => {
    const plainRows = screen().lines;
    assert.ok(!plainRows.join("").includes("\u001b]8;;"));
    const linked = screen({ linkOf: (f) => `file:///repo/${f.file}:${f.startLine}` }).lines;
    const row = linked.find((line) => line.includes("\u001b]8;;file:///repo/"));
    assert.ok(row, "a row carries the link");
    assert.ok(row.includes("\u001b]8;;\u001b\\"), "the link is closed on the same row");
    assert.ok(plain(row).includes("upload.ts:42-44"), plain(row));
  });

  it("reports where the wheel scrolls the sections", () => {
    const { scrollBox, pageSize } = screen();
    assert.ok(scrollBox.height > 0 && scrollBox.width > 0);
    assert.equal(scrollBox.height, pageSize);
  });
});

describe("renderScreen attention tiers", () => {
  const fourSections: Finding["sections"] = [
    { title: "Overview", body: "ov body", tone: "info" },
    { title: "Risk", body: "risk body", tone: "risk" },
    { title: "Why", body: "why body", tone: "info" },
    { title: "Fix", body: "fix body", tone: "fix" },
  ];
  const tiered: Review = {
    title: "t",
    scope: "mr",
    findings: [
      finding("L1", "low", { sections: fourSections }),
      finding("S1", "low", { zone: "auth", sections: fourSections }),
      finding("M1", "medium"),
      finding("H1", "high"),
      finding("L2", "info"),
    ],
  };
  const render = (width: number, actions: Action[] = []) => text(base(width, 34, actions, undefined, tiered));
  const listOf = (rows: string[]) => rows.map((row) => row.split("│")[0] ?? "");
  const toggle: Action = { type: "toggleAuto" };

  it("groups the list under tier headings, the auto group folded with its count and key", () => {
    const list = listOf(render(120)).join("\n");
    assert.match(list, /To decide \(2\)/);
    assert.match(list, /To skim \(1\)/);
    assert.match(list, /▸ Auto-ignorable \(2\) · z expand/);
    assert.ok(
      list.indexOf("To decide") < list.indexOf("H1") &&
        list.indexOf("H1") < list.indexOf("S1") &&
        list.indexOf("S1") < list.indexOf("To skim"),
    );
    assert.doesNotMatch(list, /\bL1\b|\bL2\b/, "folded items are not listed");
  });

  it("lists the auto items under an open heading once unfolded", () => {
    const list = listOf(render(120, [toggle])).join("\n");
    assert.match(list, /▾ Auto-ignorable \(2\)/);
    assert.match(list, /\bL1\b/);
    assert.match(list, /\bL2\b/);
  });

  it("keeps the stacked layout within the budget with headings", () => {
    for (const row of render(70, [toggle])) {
      assert.ok(visibleWidth(row) <= 70, row);
    }
    assert.match(render(70).join("\n"), /To decide \(2\)/);
  });

  it("shows the budget line under the title, counting only undecided items", () => {
    assert.match(render(120)[1] ?? "", /^2 to decide · 1 to skim · 2 auto · ~5 min left$/);
    const decided = render(120, [fix]);
    assert.match(decided[1] ?? "", /^1 to decide · 1 to skim · 2 auto · ~3 min left$/);
  });

  it("hides the estimate when nothing is left to decide or skim", () => {
    const ignored = text(
      base(120, 34, [{ type: "ignoreAuto" }], undefined, {
        ...tiered,
        findings: [finding("L1", "low"), finding("L2", "info")],
      }),
    );
    assert.match(ignored[1] ?? "", /^0 to decide · 0 to skim · 0 auto$/);
  });

  it("warns on the Submit screen about undecided to-decide items, by id", () => {
    const out = render(120, [{ type: "jump", to: "last" }]).join("\n");
    assert.match(out, /2 undecided to-decide items: H1, S1/);
    const one = render(120, [fix, { type: "jump", to: "last" }]).join("\n");
    assert.match(one, /1 undecided to-decide item: S1/);
    const none = render(120, [fix, fix, { type: "jump", to: "last" }]).join("\n");
    assert.doesNotMatch(none, /undecided to-decide/);
  });

  it("an auto item shows its first two sections and a dim line for the rest", () => {
    const out = render(120, [toggle, { type: "move", delta: 3 }]).join("\n");
    assert.match(out, /Overview/);
    assert.match(out, /Risk/);
    assert.doesNotMatch(out, /\bWhy\b/);
    assert.match(out, /\+2 more sections · m show all/);
  });

  it("m reveals every section of that auto item", () => {
    const out = render(120, [toggle, { type: "move", delta: 3 }, { type: "toggleMore" }]).join("\n");
    assert.match(out, /\bWhy\b/);
    assert.match(out, /\bFix\b/);
    assert.doesNotMatch(out, /\+\d+ more section/);
  });

  it("decide and skim items always show every section", () => {
    const out = render(120, [{ type: "move", delta: 1 }]).join("\n");
    assert.match(out, /S1/);
    for (const title of ["Overview", "Risk", "Why", "Fix"]) {
      assert.match(out, new RegExp(`\\b${title}\\b`));
    }
    assert.doesNotMatch(out, /\+\d+ more section/);
  });
});
