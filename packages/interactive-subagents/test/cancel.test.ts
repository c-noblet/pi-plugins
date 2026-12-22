/**
 * subagent_message({ cancel: true }) and { supersedes }: stop a running child
 * cleanly, and replace a message that is still held. A message the child
 * already has is never reported as unqueued.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { harness, waitFor } from "./harness.ts";
import { createMessageQueue, MAX_QUEUED_PER_SUBAGENT } from "../pi-extension/subagents/message-queue.ts";

describe("message queue: supersede", () => {
  it("drops a held message and keeps the others", () => {
    const queue = createMessageQueue();
    const a = queue.enqueue("x", "one") as string;
    const b = queue.enqueue("x", "two") as string;
    assert.deepEqual(queue.supersede("x", a), { outcome: "dropped" });
    assert.deepEqual(queue.peek("x").map((m) => m.id), [b]);
  });

  it("a delivered message cannot be taken back", () => {
    const queue = createMessageQueue();
    const id = queue.recordDelivered("x", "already sent");
    assert.deepEqual(queue.supersede("x", id), { outcome: "cancellation_requested", text: "already sent" });
    const held = queue.enqueue("x", "held then flushed") as string;
    queue.release("x", [held]);
    assert.equal(queue.supersede("x", held).outcome, "cancellation_requested");
  });

  it("an unknown id, or the id of another subagent, is unknown", () => {
    const queue = createMessageQueue();
    const id = queue.recordDelivered("x", "t");
    assert.equal(queue.supersede("x", "m999").outcome, "unknown");
    assert.equal(queue.supersede("y", id).outcome, "unknown");
  });

  it("lookup reports the outcome without changing anything", () => {
    const queue = createMessageQueue();
    const held = queue.enqueue("x", "held") as string;
    assert.deepEqual(queue.lookup("x", held), { outcome: "dropped" });
    assert.equal(queue.peek("x").length, 1, "still held");
    assert.equal(queue.lookup("x", "m999").outcome, "unknown");
  });

  it("discard throws the held messages away", () => {
    const queue = createMessageQueue();
    const id = queue.enqueue("x", "t") as string;
    assert.equal(queue.discard("x"), 1);
    assert.equal(queue.supersede("x", id).outcome, "unknown");
  });
});

const entries = (log: string): any[] =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const prompts = (log: string) => entries(log).filter((e) => e.command?.type === "prompt").map((e) => e.command.message as string);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("cancel and supersedes on the rpc backend", () => {
  const h = harness(false);
  before(() => h.start());
  after(() => h.stop());
  const results = (name: string) => h.sent.filter((m) => m.message.customType === "subagent_result" && m.message.details.name === name);

  it("cancels a running child: process stopped, result is cancelled, session kept", async () => {
    await h.spawn("victim", "SLOW work");
    await waitFor(() => prompts(h.childLog).some((p) => /SLOW work/.test(p)), "prompt");
    const pid = entries(h.childLog).find((e) => e.env?.PI_SUBAGENT_NAME === "victim").pid as number;

    const reply = await h.run("subagent_message", { name: "victim", cancel: true });
    assert.equal(reply.details.status, "cancelling");

    const result = await waitFor(() => results("victim")[0], "cancelled result");
    assert.equal(result.message.details.outcome, "cancelled");
    assert.match(result.message.content, /cancelled/);
    assert.doesNotMatch(result.message.content, /done: SLOW work/);
    await waitFor(() => !alive(pid), "child process gone");
    assert.equal(h.api().runningSubagents.size, 0, "no longer counted as running");
    assert.equal(results("victim").length, 1, "exactly one result");
  });

  it("a later message resumes the cancelled session", async () => {
    const reply = await h.run("subagent_message", { name: "victim", message: "start over" });
    assert.equal(reply.details.status, "started");
    await waitFor(() => results("victim").length >= 2, "resumed result");
    assert.equal(results("victim")[1]?.message.details.outcome, "completed");
    assert.match(results("victim")[1]?.message.content, /done: start over/);
  });

  it("cancelling an idle child changes nothing and drops its held messages", async () => {
    await h.run("subagent_message", { name: "victim", message: "later", noWake: true });
    const reply = await h.run("subagent_message", { name: "victim", cancel: true });
    assert.equal(reply.details.status, "idle");
    assert.equal(reply.details.droppedHeld, 1);
    assert.deepEqual(h.api().heldMessages.peek("victim"), []);
  });

  it("refuses cancel together with a message, and an unknown name", async () => {
    const both = await h.run("subagent_message", { name: "victim", cancel: true, message: "x" });
    assert.match(both.content[0].text, /cannot be combined/);
    const none = await h.run("subagent_message", { name: "ghost", cancel: true });
    assert.match(none.content[0].text, /No subagent named "ghost"/);
    const empty = await h.run("subagent_message", { name: "victim" });
    assert.match(empty.content[0].text, /Provide `message`/);
  });

  it("supersedes drops a held message: only the replacement is delivered", async () => {
    await h.spawn("editor-1", "first job");
    await waitFor(() => results("editor-1")[0], "first result");
    const a = await h.run("subagent_message", { name: "editor-1", message: "plan A", noWake: true });
    const b = await h.run("subagent_message", { name: "editor-1", message: "plan B", noWake: true, supersedes: a.details.messageId });
    assert.deepEqual(b.details.supersedes, { id: a.details.messageId, outcome: "dropped" });
    assert.match(b.content[0].text, /dropped and will not be delivered/);

    await h.run("subagent_message", { name: "editor-1", message: "go" });
    await waitFor(() => results("editor-1").length >= 2, "second result");
    const last = prompts(h.childLog).at(-1) ?? "";
    assert.match(last, /plan B/);
    assert.doesNotMatch(last, /plan A/);
  });

  it("supersedes a message already delivered to a running child: cancellation_requested, never unqueued", async () => {
    await h.spawn("editor-2", "SLOW work");
    await waitFor(() => prompts(h.childLog).some((p) => /SLOW work/.test(p)), "prompt");
    const first = await h.run("subagent_message", { name: "editor-2", message: "use postgres" });
    assert.equal(first.details.status, "queued");
    const second = await h.run("subagent_message", { name: "editor-2", message: "use sqlite", supersedes: first.details.messageId });

    assert.deepEqual(second.details.supersedes, { id: first.details.messageId, outcome: "cancellation_requested" });
    assert.match(second.content[0].text, /cancellation_requested/);
    assert.match(second.content[0].text, /cannot be taken back/);

    await waitFor(() => results("editor-2")[0], "result");
    const content = results("editor-2")[0]?.message.content as string;
    assert.match(content, /use postgres/, "the first message was not withdrawn");
    assert.match(content, /replaces my earlier message "use postgres"/);
    assert.match(content, /use sqlite/);
  });

  it("a refused send keeps the message it was meant to replace", async () => {
    await h.spawn("editor-3", "first job");
    await waitFor(() => results("editor-3")[0], "first result");
    const ids: string[] = [];
    for (let i = 0; i < MAX_QUEUED_PER_SUBAGENT; i++) {
      const held = await h.run("subagent_message", { name: "editor-3", message: `note ${i}`, noWake: true });
      ids.push(held.details.messageId);
    }
    const refused = await h.run("subagent_message", { name: "editor-3", message: "replacement", noWake: true, supersedes: ids[0] });
    assert.ok(refused.details.error, "the send was refused");
    assert.equal(refused.details.supersedes, undefined, "nothing was superseded");
    assert.equal(h.api().heldMessages.peek("editor-3").length, MAX_QUEUED_PER_SUBAGENT);
    assert.ok(h.api().heldMessages.peek("editor-3").some((m: { id: string }) => m.id === ids[0]), "the old message is still held");
  });

  it("cancel before the abort controller exists does not claim to be cancelling", async () => {
    const fake = { id: "fake-run", name: "ghost-run", task: "t", startTime: Date.now(), sessionFile: "/x", interactive: false, rpc: {} };
    h.api().runningSubagents.set("fake-run", fake);
    try {
      const reply = await h.run("subagent_message", { name: "ghost-run", cancel: true });
      assert.notEqual(reply.details.status, "cancelling");
      assert.ok(reply.details.error, "reported as an error");
      assert.match(reply.content[0].text, /still starting|try again/i);
    } finally {
      h.api().runningSubagents.delete("fake-run");
    }
  });

  it("a message sent to a child that is being cancelled is refused with a visible notice", async () => {
    await h.spawn("doomed", "SLOW work");
    await waitFor(() => prompts(h.childLog).some((p) => /SLOW work/.test(p)), "prompt");
    const cancel = await h.run("subagent_message", { name: "doomed", cancel: true });
    assert.equal(cancel.details.status, "cancelling");
    const late = await h.run("subagent_message", { name: "doomed", message: "too late" });
    assert.ok(late.details.error, "not reported as queued");
    assert.match(late.content[0].text, /being cancelled/);
    assert.ok(!prompts(h.childLog).some((p) => /too late/.test(p)), "nothing reached the child");
    await waitFor(() => results("doomed")[0], "cancelled result");
  });

  it("an unknown id to supersede is reported and the message still goes out", async () => {
    const reply = await h.run("subagent_message", { name: "editor-1", message: "ping", supersedes: "m9999" });
    assert.equal(reply.details.supersedes.outcome, "unknown");
    assert.equal(reply.details.status, "started");
    await waitFor(() => results("editor-1").length >= 3, "result");
  });
});
