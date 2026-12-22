#!/usr/bin/env node
/**
 * Stand-in for `pi --mode rpc`, for tests that must not need a model.
 *
 * Speaks the same JSONL protocol on stdin/stdout. Behaviour per prompt text:
 *   contains "ASK"   emits a `select` dialog (title/options from FAKE_ASK_* env),
 *                    waits for the extension_ui_response, then answers with it
 *   contains "ASK2"  emits two dialogs back to back (queue ordering)

 *   contains "PROXY"  emits an editor dialog carrying a proxied ask_user_question call (FAKE_PROXY_PARAMS; "REVIEW" = review_findings; "PROXY2" = twice)
 *   contains "PROGRESS"  reports a progress note (status frame) before answering
 *   contains "SLOW"  keeps the run open for 1.5 s (steer / streaming tests)
 *   contains "FAIL"  ends the turn with stopReason "error"
 *   anything else    answers "done: <prompt>"
 * A `steer` received during a run is appended to the final answer.
 * EOF on stdin ends the process, like the real thing.
 *
 * FAKE_RPC_LOG (jsonl path) receives {argv, env} at start and every command.
 */
import { appendFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { StringDecoder } from "node:string_decoder";

const log = process.env.FAKE_RPC_LOG;
const sessionFile = process.env.PI_SUBAGENT_SESSION;

function record(entry) {
  if (log) appendFileSync(log, `${JSON.stringify(entry)}\n`);
}

function emit(frame) {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
}

function appendAssistant(text, extra = {}) {
  if (!sessionFile) return;
  if (!existsSync(sessionFile)) {
    mkdirSync(dirname(sessionFile), { recursive: true });
    writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "fake-session", version: 3 })}\n`);
  }
  const entry = {
    type: "message",
    id: `a-${Date.now()}`,
    parentId: null,
    message: { role: "assistant", content: text ? [{ type: "text", text }] : [], ...extra },
  };
  appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
}

record({
  pid: process.pid,
  argv: process.argv.slice(2),
  env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("PI_"))),
  cwd: process.cwd(),
});

if (sessionFile && !existsSync(sessionFile)) {
  mkdirSync(dirname(sessionFile), { recursive: true });
  writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: "fake-session", version: 3 })}\n`);
}

let streaming = false;
let steered = [];
const waitingDialogs = new Map();
let dialogCounter = 0;

/** A proxied tool call: an editor dialog whose prefill carries the envelope (see proxy.ts). */
function askProxy(tool, params) {
  const id = `ui-${process.pid}-${++dialogCounter}`;
  emit({ type: "extension_ui_request", id, method: "editor", title: `${tool} (asked by a subagent)`, prefill: JSON.stringify({ piProxyTool: 1, tool, params }) });
  return new Promise((resolve) => waitingDialogs.set(id, resolve));
}

function ask(title, options) {
  const id = `ui-${process.pid}-${++dialogCounter}`;
  emit({ type: "extension_ui_request", id, method: "select", title, options });
  return new Promise((resolve) => waitingDialogs.set(id, resolve));
}

async function runPrompt(message) {
  streaming = true;
  emit({ type: "agent_start" });

  if (message.includes("PROGRESS")) {
    emit({ type: "extension_ui_request", id: `p-${++dialogCounter}`, method: "setStatus", statusKey: "subagent-progress", statusText: JSON.stringify({ n: dialogCounter, message: "halfway there" }) });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  if (message.includes("SLOW")) await new Promise((resolve) => setTimeout(resolve, 1500));

  let answer = `done: ${message}`;
  let errorMessage;
  if (message.includes("PROXY")) {
    const params = JSON.parse(process.env.FAKE_PROXY_PARAMS ?? '{"questions":[]}');
    const tool = message.includes("REVIEW") ? "review_findings" : "ask_user_question";
    const first = await askProxy(tool, params);
    answer = first.cancelled ? "proxy: (declined)" : `proxy: ${first.value}`;
    if (message.includes("PROXY2")) {
      const second = await askProxy(tool, params);
      answer += ` / ${second.cancelled ? "(declined)" : second.value}`;
    }
  } else if (message.includes("ASK")) {
    const options = JSON.parse(process.env.FAKE_ASK_OPTIONS ?? '["red","green","blue"]');
    const title = process.env.FAKE_ASK_TITLE ?? "Pick one";
    const first = await ask(title, options);
    answer = `answer: ${first.cancelled ? "(cancelled)" : first.value}`;
    if (message.includes("ASK2")) {
      const second = await ask(`${title} (second)`, options);
      answer += ` / ${second.cancelled ? "(cancelled)" : second.value}`;
    }
  }
  if (message.includes("FAIL")) errorMessage = "overloaded";

  if (steered.length > 0) answer += ` | steered: ${steered.join(", ")}`;
  steered = [];

  const final = errorMessage
    ? { role: "assistant", stopReason: "error", errorMessage, content: [] }
    : { role: "assistant", content: [{ type: "text", text: answer }] };
  appendAssistant(errorMessage ? "" : answer, errorMessage ? { stopReason: "error", errorMessage } : {});

  streaming = false;
  const busy = message.includes("BUSY");
  if (busy) emit({ type: "extension_ui_request", id: "st1", method: "setStatus", statusKey: "subagent-children", statusText: "1" });
  emit({ type: "agent_end", messages: [{ role: "system", content: "x".repeat(50_000) }, final] });
  emit({ type: "agent_settled", aborted: false });
  if (!busy) return;
  // BUSY: a second turn follows (its own child reported back) and only that one ends the run.
  await new Promise((resolve) => setTimeout(resolve, 400));
  emit({ type: "agent_start" });
  emit({ type: "extension_ui_request", id: "st2", method: "setStatus", statusKey: "subagent-children", statusText: "0" });
  emit({ type: "agent_end", messages: [final] });
  emit({ type: "agent_settled", aborted: false });
}

function handle(command) {
  record({ command });
  const respond = (extra = {}) =>
    emit({ id: command.id, type: "response", command: command.type, success: true, ...extra });

  switch (command.type) {
    case "prompt":
      if (streaming && !command.streamingBehavior) {
        emit({
          id: command.id,
          type: "response",
          command: "prompt",
          success: false,
          error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
        });
        return;
      }
      respond({ data: { disposition: streaming ? "queued" : "started" } });
      if (!streaming) void runPrompt(command.message);
      return;
    case "steer":
      steered.push(command.message);
      respond({ data: { disposition: "queued" } });
      return;
    case "extension_ui_response": {
      const resolve = waitingDialogs.get(command.id);
      waitingDialogs.delete(command.id);
      resolve?.(command);
      return;
    }
    default:
      respond();
  }
}

const decoder = new StringDecoder("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.trim()) handle(JSON.parse(line));
    newline = buffer.indexOf("\n");
  }
});
// FAKE_IGNORE_EOF: a child stuck in a long tool call, which does not notice stdin closing.
if (process.env.FAKE_IGNORE_EOF) setInterval(() => undefined, 1000);
process.stdin.on("end", () => {
  if (!process.env.FAKE_IGNORE_EOF) process.exit(0);
});
// FAKE_BIG_LINE=<chars>: one runaway stdout line without a newline.
if (process.env.FAKE_BIG_LINE) {
  const chunk = "x".repeat(65_536);
  let left = Number(process.env.FAKE_BIG_LINE);
  const timer = setInterval(() => {
    if (left <= 0) return clearInterval(timer);
    process.stdout.write(chunk.slice(0, Math.min(chunk.length, left)));
    left -= chunk.length;
  }, 0);
}
