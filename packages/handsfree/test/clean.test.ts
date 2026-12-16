import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanReply } from "../core/speech/clean.ts";

const cases: { name: string; input: string; prose: string; codeLines?: number }[] = [
	{ name: "plain prose kept", input: "I fixed the bug. It was a typo.", prose: "I fixed the bug. It was a typo." },
	{
		name: "fenced code removed and counted",
		input: "Here is the fix:\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\nDone.",
		prose: "Here is the fix:\n\nDone.",
		codeLines: 2,
	},
	{ name: "tilde fence + unclosed fence", input: "Try:\n~~~\nx\ny\nz", prose: "Try:", codeLines: 3 },
	{ name: "inline code removed", input: "Run `npm test` now.", prose: "Run now." },
	{ name: "table removed", input: "Results:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAll good.", prose: "Results:\n\nAll good." },
	{
		name: "unfenced diff removed",
		input: "Changed:\n\ndiff --git a/x.ts b/x.ts\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n context\n\nThat is it.",
		prose: "Changed:\n\nThat is it.",
		codeLines: 0,
	},
	{ name: "urls removed", input: "See https://example.com/a?b=1 or www.foo.org for more.", prose: "See or for more." },
	{ name: "file paths removed", input: "Edited ~/.pi/agent/x.ts and ./src/main.ts, plus /etc/hosts and README.md.", prose: "Edited and , plus and ." },
	{ name: "windows path", input: "Open C:\\Users\\me\\a.txt now.", prose: "Open now." },
	{ name: "shell prompt lines are tool output", input: "I ran:\n\n$ ls -la\ntotal 4\n\nIt worked.", prose: "I ran:\n\nIt worked.", codeLines: 0 },
	{ name: "indented code block", input: "Example:\n\n    foo(bar)\n    baz()\n\nEnd.", prose: "Example:\n\nEnd.", codeLines: 2 },
	{ name: "emoji stripped", input: "Great job ✅🎉 team 👍🏽!", prose: "Great job team !" },
	{
		name: "markdown markup stripped",
		input: "# Title\n\n**Bold** and *italic* and ~~gone~~ and [a link](https://x.y) ![img](a.png)\n\n> quoted\n\n- item one\n- item two.\n1. first",
		prose: "Title.\n\nBold and italic and gone and a link\n\nquoted\n\nitem one.\n\nitem two.\n\nfirst.",
	},
	{ name: "html and rules", input: "Hi <b>there</b>\n\n---\n\nbye", prose: "Hi there\n\nbye" },
	{ name: "japanese prose kept", input: "修正しました。`foo` を確認してください。", prose: "修正しました。 を確認してください。" },
	{ name: "empty after clean", input: "```\ncode\n```\n\n| a |\n|---|\n\nhttps://x.y", prose: "", codeLines: 1 },
	{ name: "blank", input: "  \n ", prose: "" },
];

for (const c of cases) {
	test(`cleanReply: ${c.name}`, () => {
		const r = cleanReply(c.input);
		assert.equal(r.prose, c.prose);
		if (c.codeLines !== undefined) assert.equal(r.codeLines, c.codeLines);
	});
}

test("cleanReply keeps and/or and a/b style prose", () => {
	assert.equal(cleanReply("Use this and/or that, 50/50 odds.").prose, "Use this and/or that, 50/50 odds.");
});
