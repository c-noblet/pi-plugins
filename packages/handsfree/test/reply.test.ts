import { test } from "node:test";
import assert from "node:assert/strict";
import { lastAssistantText, stripSpokenFromMessage } from "../reply.ts";

test("joins text parts of the last assistant message, skipping tool calls/thinking", () => {
	const msgs = [
		{ role: "user", content: "q" },
		{ role: "assistant", content: [{ type: "text", text: "old" }] },
		{ role: "user", content: "q2" },
		{ role: "assistant", content: [{ type: "thinking", thinking: "..." }, { type: "text", text: "Hello" }, { type: "toolCall" }, { type: "text", text: "world" }] },
	];
	assert.equal(lastAssistantText(msgs), "Hello\nworld");
});
test("string content, none, and empty", () => {
	assert.equal(lastAssistantText([{ role: "assistant", content: " hi " }]), "hi");
	assert.equal(lastAssistantText([{ role: "user", content: "x" }]), undefined);
	assert.equal(lastAssistantText([]), undefined);
	assert.equal(lastAssistantText([{ role: "assistant", content: [{ type: "toolCall" }] }]), undefined);
});

test("stripSpokenFromMessage removes the block from text parts and returns the line", () => {
	const m = { role: "assistant", content: [{ type: "text", text: "Body.\n<spoken>Hi there.</spoken>" }, { type: "toolCall" }] };
	const r = stripSpokenFromMessage(m);
	assert.equal(r.line, "Hi there.");
	assert.equal(r.changed, true);
	assert.deepEqual(r.message.content, [{ type: "text", text: "Body." }, { type: "toolCall" }]);
	assert.equal((m.content[0] as { text: string }).text, "Body.\n<spoken>Hi there.</spoken>", "input not mutated");
});

test("stripSpokenFromMessage: string content, untouched messages, other roles", () => {
	assert.deepEqual(stripSpokenFromMessage({ role: "assistant", content: "A <spoken>B</spoken>" }).message.content, "A");
	const plain = { role: "assistant", content: [{ type: "text", text: "nothing" }] };
	const r = stripSpokenFromMessage(plain);
	assert.equal(r.message, plain);
	assert.equal(r.changed, false);
	const user = { role: "user", content: "<spoken>x</spoken>" };
	assert.equal(stripSpokenFromMessage(user).message, user);
});
