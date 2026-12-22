/**
 * subagent_message({ noWake: true }): the message is held, no run starts, and
 * it is delivered in front of the next message that does start one.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { harness, waitFor } from "./harness.ts";
import { createMessageQueue, withQueuedMessages, MAX_QUEUED_PER_SUBAGENT, MAX_QUEUED_CHARS_PER_SUBAGENT, MAX_HELD_SUBAGENTS } from "../pi-extension/subagents/message-queue.ts";

describe("message queue", () => {
  it("holds messages per name, oldest first, until cleared", () => {
    const queue = createMessageQueue();
    const a = queue.enqueue("x", "one");
    const b = queue.enqueue("x", "two");
    queue.enqueue("y", "other");
    assert.notEqual(a, b);
    assert.deepEqual(queue.peek("x").map((m) => m.text), ["one", "two"]);
    assert.equal(queue.release("x", [a as string, b as string]), 2);
    assert.deepEqual(queue.peek("x"), []);
    assert.equal(queue.peek("y").length, 1);
  });

  it("release removes only the messages that were delivered", () => {
    const queue = createMessageQueue();
    const a = queue.enqueue("x", "one") as string;
    const sentSnapshot = queue.peek("x").map((m) => m.id);
    const late = queue.enqueue("x", "arrived mid-delivery") as string;
    assert.equal(queue.release("x", sentSnapshot), 1);
    assert.deepEqual(queue.peek("x").map((m) => m.id), [late]);
    assert.equal(queue.supersede("x", a).outcome, "cancellation_requested");
  });

  it("refuses a message past the cap", () => {
    const queue = createMessageQueue();
    for (let i = 0; i < MAX_QUEUED_PER_SUBAGENT; i++) assert.ok(queue.enqueue("x", `m${i}`));
    assert.equal(queue.enqueue("x", "one too many"), undefined);
  });

  it("refuses a message that would push one subagent past the size cap", () => {
    const queue = createMessageQueue();
    assert.ok(queue.enqueue("x", "a".repeat(MAX_QUEUED_CHARS_PER_SUBAGENT - 10)));
    assert.equal(queue.enqueue("x", "b".repeat(100)), undefined);
    assert.ok(queue.enqueue("y", "small"), "another subagent is unaffected");
  });

  it("refuses a new name past the cap on names, and clear empties everything", () => {
    const queue = createMessageQueue();
    for (let i = 0; i < MAX_HELD_SUBAGENTS; i++) {
      assert.ok(queue.enqueue(`n${i}`, "t"));
    }
    assert.equal(queue.enqueue("one-more", "t"), undefined);
    assert.ok(queue.enqueue("n0", "second for a known name"));
    queue.clear();
    assert.deepEqual(queue.peek("n0"), []);
    assert.ok(queue.enqueue("one-more", "t"));
  });

  it("puts held messages in front of the new one, and leaves a lone message untouched", () => {
    assert.equal(withQueuedMessages([], "hi"), "hi");
    const text = withQueuedMessages([{ id: "m1", text: "first" }, { id: "m2", text: "second" }], "now");
    assert.match(text, /^\[held message 1 of 2\] first\n\n\[held message 2 of 2\] second\n\nnow$/);
  });
});

const prompts = (log: string) =>
  existsSync(log)
    ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.command?.type === "prompt").map((e) => e.command.message as string)
    : [];

describe("noWake on the rpc backend", () => {
  const h = harness(false);
  before(() => h.start());
  after(() => h.stop());

  it("holds a message for a finished child with a live process: no prompt is sent", async () => {
    await h.spawn("idle-one", "first job");
    await waitFor(() => h.resultFor("idle-one"), "first result");
    const before = prompts(h.childLog).length;

    const reply = await h.run("subagent_message", { name: "idle-one", message: "later: check B", noWake: true });
    assert.equal(reply.details.status, "held");
    assert.match(reply.details.messageId, /^m\d+$/);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(prompts(h.childLog).length, before, "no prompt reached the child");
    assert.equal(h.sent.filter((m) => m.message.customType === "subagent_result").length, 1, "no new run, no new result");
  });

  it("delivers the held message in front of the next plain message", async () => {
    const reply = await h.run("subagent_message", { name: "idle-one", message: "second job" });
    assert.equal(reply.details.status, "started");
    assert.equal(reply.details.deliveredHeld, 1);
    await waitFor(() => h.sent.filter((m) => m.message.customType === "subagent_result").length >= 2, "second result");
    const last = prompts(h.childLog).at(-1) ?? "";
    assert.match(last, /\[held message 1 of 1\] later: check B\n\nsecond job$/);
    assert.deepEqual(h.api().heldMessages.peek("idle-one"), [], "queue emptied");
  });

  it("a cold child (process gone) is not started either; the message waits for the cold resume", async () => {
    h.setEnv("PI_SUBAGENT_RPC_IDLE_TTL_MS", "100");
    await h.spawn("cold-one", "job");
    await waitFor(() => h.resultFor("cold-one"), "result");
    await new Promise((resolve) => setTimeout(resolve, 600));
    h.setEnv("PI_SUBAGENT_RPC_IDLE_TTL_MS", undefined);
    const starts = () => readFileSync(h.childLog, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.env?.PI_SUBAGENT_NAME === "cold-one").length;
    assert.equal(starts(), 1);

    const reply = await h.run("subagent_message", { name: "cold-one", message: "for later", noWake: true });
    assert.equal(reply.details.status, "held");
    assert.equal(starts(), 1, "no process was started");

    const resumed = await h.run("subagent_message", { name: "cold-one", message: "wake up" });
    assert.equal(resumed.details.status, "started");
    await waitFor(() => starts() === 2, "second process start");
    await waitFor(() => h.sent.filter((m) => m.message.customType === "subagent_result" && m.message.details.name === "cold-one").length >= 2, "resumed result");
    assert.match(prompts(h.childLog).at(-1) ?? "", /\[held message 1 of 1\] for later\n\nwake up$/);
  });

  it("a running child receives a noWake message like any other (it is awake already)", async () => {
    await h.spawn("busy-one", "SLOW work");
    await waitFor(() => prompts(h.childLog).some((p) => /SLOW work/.test(p)), "prompt");
    const reply = await h.run("subagent_message", { name: "busy-one", message: "nudge", noWake: true });
    assert.equal(reply.details.status, "queued");
    await waitFor(() => h.resultFor("busy-one"), "result");
    assert.match(h.resultFor("busy-one")?.message.content, /steered: nudge/);
  });

  it("an unknown name is refused like a plain message", async () => {
    const reply = await h.run("subagent_message", { name: "nobody", message: "x", noWake: true });
    assert.match(reply.content[0].text, /No subagent named "nobody"/);
  });
});
