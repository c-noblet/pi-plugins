/**
 * RPC backend: runs a subagent as a `pi --mode rpc` child process.
 *
 * Transport only. The child speaks strict JSONL on stdin/stdout (records end
 * at "\n"; U+2028/U+2029 inside a JSON string are not separators, so we do not
 * use `readline`). We do not use pi's exported `RpcClient`: it spawns
 * `node <cli>` instead of the `pi` binary, pipes the child's stderr into ours
 * (that would corrupt the TUI) and has no way to send `extension_ui_response`.
 *
 * Lifecycle: the child stays alive between turns. A "run" is a batch of
 * `prompt` commands; it is finished when `agent_settled` arrives and no prompt
 * is left in the batch. A pending dialog (`extension_ui_request`) keeps the
 * run open, because the agent blocks inside a tool call until it is answered.
 *
 * Verified by a smoke run against pi 1.8.0 (see .scratch/rpc-subagents-design.md):
 * EOF on stdin ends the child, `ctx.shutdown()` in the child ends it before
 * `agent_settled` (so the child must never call it in this backend), and a
 * `prompt` sent while streaming without `streamingBehavior` is rejected.
 */
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findLatestAssistantError } from "./subagent-done.ts";

/** How long `send()` waits for the response to one command. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Grace period between stdin EOF / SIGTERM / SIGKILL when stopping a child. */
export const STOP_GRACE_MS = 2_000;
const STDERR_TAIL_CHARS = 4_000;
/** A single JSONL line longer than this (characters) is treated as a runaway child. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;
/** How long a finished rpc child stays alive for a cheap follow-up. */
export const DEFAULT_IDLE_TTL_MS = 10 * 60_000;
export const IDLE_TTL_ENV_VAR = "PI_SUBAGENT_RPC_IDLE_TTL_MS";

/** PI_SUBAGENT_RPC_IDLE_TTL_MS overrides the default; a non-negative integer, otherwise ignored. */
export function resolveIdleTtlMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env[IDLE_TTL_ENV_VAR];
  if (raw === undefined || !/^\d+$/.test(raw)) return DEFAULT_IDLE_TTL_MS;
  return Number(raw);
}

// ── Framing ──

/** One decoded JSONL record from the child. `type` is always a string. */
export interface RpcFrame {
  type: string;
  [key: string]: unknown;
}

export function parseFrame(line: string): RpcFrame | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.type !== "string") return null;
  return { ...record, type: record.type };
}

/**
 * Split a byte stream into lines on "\n" only (an optional trailing "\r" is
 * stripped). Multi-byte characters split across chunks are reassembled.
 *
 * Linear time: a partial line is kept as a list of chunks and joined once, when
 * its newline arrives, and only the new chunk is searched for "\n". A line longer
 * than `maxLineChars` calls `onOverflow` once, drops the data, and the splitter
 * ignores everything after that.
 */
export function createJsonlSplitter(
  onLine: (line: string) => void,
  options: { maxLineChars?: number; onOverflow?: (chars: number) => void } = {},
): {
  push(chunk: Buffer | string): void;
  end(): void;
} {
  const decoder = new StringDecoder("utf8");
  const maxLine = options.maxLineChars ?? MAX_LINE_CHARS;
  let parts: string[] = [];
  let partChars = 0;
  let overflowed = false;

  function overflow(chars: number) {
    overflowed = true;
    parts = [];
    partChars = 0;
    options.onOverflow?.(chars);
  }

  function emit(line: string) {
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  }

  function feed(text: string) {
    let start = 0;
    let newline = text.indexOf("\n", start);
    while (newline >= 0) {
      const chars = partChars + (newline - start);
      if (chars > maxLine) return overflow(chars);
      const line = parts.length > 0 ? parts.join("") + text.slice(start, newline) : text.slice(start, newline);
      parts = [];
      partChars = 0;
      emit(line);
      start = newline + 1;
      newline = text.indexOf("\n", start);
    }
    if (start < text.length) {
      parts.push(start === 0 ? text : text.slice(start));
      partChars += text.length - start;
      if (partChars > maxLine) overflow(partChars);
    }
  }

  return {
    push(chunk) {
      if (overflowed) return;
      feed(typeof chunk === "string" ? chunk : decoder.write(chunk));
    },
    end() {
      if (overflowed) return;
      feed(decoder.end());
      if (partChars > 0) emit(parts.join(""));
      parts = [];
      partChars = 0;
    },
  };
}

// ── Dialog requests ──

export type DialogMethod = "select" | "confirm" | "input" | "editor";

/** A dialog the child is blocked on, copied verbatim from the JSON frame. */
export interface DialogRequest {
  id: string;
  method: DialogMethod;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

export type DialogAnswer = { value: string } | { confirmed: boolean } | { cancelled: true };

const DIALOG_METHODS: readonly string[] = ["select", "confirm", "input", "editor"];

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Returns null for fire-and-forget methods (notify, setStatus, ...) and malformed frames. */
export function parseDialogRequest(frame: RpcFrame): DialogRequest | null {
  if (frame.type !== "extension_ui_request") return null;
  const { id, method, title } = frame;
  if (typeof id !== "string" || typeof method !== "string" || !DIALOG_METHODS.includes(method)) return null;

  const options = Array.isArray(frame.options)
    ? frame.options.filter((option): option is string => typeof option === "string")
    : undefined;

  return {
    id,
    method: method as DialogMethod,
    title: typeof title === "string" ? title : "",
    ...(optionalString(frame.message) !== undefined ? { message: optionalString(frame.message) } : {}),
    ...(options ? { options } : {}),
    ...(optionalString(frame.placeholder) !== undefined ? { placeholder: optionalString(frame.placeholder) } : {}),
    ...(optionalString(frame.prefill) !== undefined ? { prefill: optionalString(frame.prefill) } : {}),
  };
}

/** The warning/error text of a `notify` request, or null for anything else. */
export function parseWarningNotice(frame: RpcFrame): string | null {
  if (frame.type !== "extension_ui_request" || frame.method !== "notify") return null;
  if (frame.notifyType !== "warning" && frame.notifyType !== "error") return null;
  return optionalString(frame.message) ?? null;
}

// ── Prompt ordering ──

/**
 * The messages a fresh child receives, in order:
 *   artifact delivery: the task is the initial message (the `@file`), skills follow
 *   direct delivery:   skills first, the task last
 * RPC mode rejects `@file` arguments, so the task text is sent as a prompt.
 */
export function buildRpcPrompts(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  task: string;
}): string[] {
  const skills = (params.effectiveSkills ?? "")
    .split(",")
    .map((skill) => skill.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);
  return params.taskDelivery === "artifact" ? [params.task, ...skills] : [...skills, params.task];
}

// ── Child process ──

export type RpcRunOutcome =
  | { kind: "settled"; errorMessage?: string }
  | { kind: "failed"; message: string };

/**
 * Status key a child publishes (fire-and-forget `setStatus`) at every
 * `agent_end`: how many subagents of its own are still running. The run is not
 * over while that is above zero, because their results will start another turn.
 */
export const CHILDREN_STATUS_KEY = "subagent-children";
/** Status key of a `report_progress` update (see progress.ts). */
export const PROGRESS_STATUS_KEY = "subagent-progress";

/** How a watched run ended. */
export interface PollResult {
  reason: "done" | "error" | "crashed";
  exitCode: number;
  /** Set when reason is "error" (auto-retry exhausted, provider overload, ...) or "crashed". */
  errorMessage?: string;
}

/** Map a run outcome onto the result the watcher reports. */
export function rpcOutcomeToPollResult(outcome: RpcRunOutcome): PollResult {
  if (outcome.kind === "failed") {
    return { reason: "crashed", exitCode: 1, errorMessage: outcome.message };
  }
  if (outcome.errorMessage) {
    return { reason: "error", exitCode: 1, errorMessage: outcome.errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

export interface RpcExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

export interface RpcChild {
  readonly pid: number | undefined;
  /** True between `agent_start` and `agent_settled`. */
  isStreaming(): boolean;
  /** True while a `runPrompts` batch has not finished. */
  isRunning(): boolean;
  /** False once the process has exited. */
  isAlive(): boolean;
  /** True while the child reports subagents of its own still running. */
  hasBusyChildren(): boolean;
  /** Send one command and wait for its response frame. */
  send(command: Record<string, unknown>): Promise<RpcFrame>;
  /** Send the batch one prompt at a time; resolves when the last one settles. */
  runPrompts(messages: string[]): Promise<RpcRunOutcome>;
  answerDialog(id: string, answer: DialogAnswer): void;
  /** Ask the agent to stop, close stdin, escalate to SIGTERM then SIGKILL. */
  stop(): Promise<void>;
  readonly exited: Promise<RpcExit>;
}

export interface RpcSpawnOptions {
  /** Full argv after the command, including `--mode rpc`. */
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  /** Child stderr is appended here instead of reaching our terminal. */
  logFile: string;
  /** Raw frames, for status mapping. The large `agent_end` payload is not logged. */
  onFrame?: (frame: RpcFrame) => void;
  onDialog?: (request: DialogRequest) => void;
  command?: string;
  /** Longest accepted stdout line, in characters. Default 16 MB. */
  maxLineChars?: number;
}

interface PendingRequest {
  resolve: (frame: RpcFrame) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveRun {
  queue: string[];
  errorMessage?: string;
  resolve: (outcome: RpcRunOutcome) => void;
}

export function spawnRpcChild(options: RpcSpawnOptions): RpcChild {
  mkdirSync(dirname(options.logFile), { recursive: true });

  const proc = spawn(options.command ?? "pi", options.args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["pipe", "pipe", "pipe"],
    // Own process group so stop() can take down tool subprocesses too.
    detached: true,
  });

  const pending = new Map<string, PendingRequest>();
  let nextRequestId = 1;
  let streaming = false;
  let busyChildren = false;
  let active: ActiveRun | null = null;
  let stderrTail = "";
  let spawnError: string | null = null;
  let exitedFlag = false;

  function log(text: string) {
    try {
      appendFileSync(options.logFile, text.endsWith("\n") ? text : `${text}\n`);
    } catch {
      // The log is a convenience; a write failure must not break the run.
    }
  }

  function writeCommand(command: Record<string, unknown>): boolean {
    if (exitedFlag || !proc.stdin.writable) return false;
    proc.stdin.write(`${JSON.stringify(command)}\n`, (error) => {
      if (error) log(`[stdin write failed] ${String(command.type)}: ${error.message}`);
    });
    return true;
  }

  function send(command: Record<string, unknown>): Promise<RpcFrame> {
    const id = `rpc-${nextRequestId++}`;
    return new Promise<RpcFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC command "${String(command.type)}" timed out after ${REQUEST_TIMEOUT_MS} ms`));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, { resolve, reject, timer });
      if (!writeCommand({ ...command, id })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("RPC child is not running"));
      }
    });
  }

  function finishRun(outcome: RpcRunOutcome) {
    const run = active;
    active = null;
    run?.resolve(outcome);
  }

  /** Send the next prompt of the active batch, or finish the run when it is empty. */
  function advanceRun() {
    const run = active;
    if (!run) return;
    const next = run.queue.shift();
    if (next === undefined) {
      finishRun({ kind: "settled", ...(run.errorMessage ? { errorMessage: run.errorMessage } : {}) });
      return;
    }
    send({ type: "prompt", message: next }).then(
      (response) => {
        if (response.success === false) {
          finishRun({ kind: "failed", message: `prompt rejected: ${String(response.error ?? "unknown error")}` });
          return;
        }
        // "handled" means an input handler consumed it: no run started, so no agent_settled will follow.
        const data = response.data;
        const disposition =
          data !== null && typeof data === "object" ? (data as Record<string, unknown>).disposition : undefined;
        if (disposition === "handled") advanceRun();
      },
      (error: Error) => finishRun({ kind: "failed", message: error.message }),
    );
  }

  function handleFrame(frame: RpcFrame) {
    if (frame.type === "response") {
      const id = frame.id;
      const request = typeof id === "string" ? pending.get(id) : undefined;
      if (typeof id === "string" && request) {
        pending.delete(id);
        clearTimeout(request.timer);
        request.resolve(frame);
      }
      return;
    }

    if (frame.type === "agent_start") streaming = true;
    if (frame.type === "agent_end" && active) {
      const messages = Array.isArray(frame.messages) ? frame.messages : undefined;
      active.errorMessage = findLatestAssistantError(messages)?.errorMessage;
    }
    if (frame.type === "extension_ui_request" && frame.method === "setStatus" && frame.statusKey === CHILDREN_STATUS_KEY) {
      busyChildren = Number(frame.statusText) > 0;
    }
    if (frame.type === "agent_settled") {
      streaming = false;
      // A child waiting for its own children is not done: their results start another turn.
      if (!(busyChildren && active && active.queue.length === 0)) advanceRun();
    }

    if (frame.type === "extension_ui_request") {
      const dialog = parseDialogRequest(frame);
      if (dialog) options.onDialog?.(dialog);
      const warning = parseWarningNotice(frame);
      if (warning) log(`[extension ${String(frame.notifyType)}] ${warning}`);
    }

    options.onFrame?.(frame);
  }

  const stdout = createJsonlSplitter(
    (line) => {
      const frame = parseFrame(line);
      if (frame) handleFrame(frame);
    },
    {
      maxLineChars: options.maxLineChars,
      onOverflow(chars) {
        const message = `Subagent output line exceeded ${options.maxLineChars ?? MAX_LINE_CHARS} characters (${chars}+): child killed.`;
        log(`[rpc error] ${message}`);
        finishRun({ kind: "failed", message });
        void stop();
      },
    },
  );
  proc.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  proc.stdout.on("end", () => stdout.end());

  proc.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString("utf8");
    stderrTail = (stderrTail + text).slice(-STDERR_TAIL_CHARS);
    log(text);
  });

  // Writing to a closed pipe must not crash the parent.
  proc.stdin.on("error", (error) => log(`[stdin error] ${error.message}`));

  const exited = new Promise<RpcExit>((resolveExit) => {
    proc.on("error", (error) => {
      spawnError = error.message;
      log(`[spawn error] ${error.message}`);
    });
    proc.on("close", (code, signal) => {
      exitedFlag = true;
      const exit: RpcExit = { code, signal, stderrTail: spawnError ? `${spawnError}\n${stderrTail}`.trim() : stderrTail };
      for (const [id, request] of pending) {
        clearTimeout(request.timer);
        request.reject(new Error("RPC child exited"));
        pending.delete(id);
      }
      const detail = exit.stderrTail ? `\n${exit.stderrTail}` : "";
      finishRun({
        kind: "failed",
        message: `Subagent process exited before finishing (code ${code ?? "none"}, signal ${signal ?? "none"}).${detail}`,
      });
      resolveExit(exit);
    });
  });

  function signalGroup(signal: NodeJS.Signals) {
    if (proc.pid === undefined) return;
    try {
      process.kill(-proc.pid, signal);
    } catch {
      // Already gone.
    }
  }

  async function stop() {
    if (exitedFlag) return;
    writeCommand({ type: "abort" });
    proc.stdin.end();

    const grace = (ms: number) => new Promise<boolean>((resolveGrace) => {
      const timer = setTimeout(() => resolveGrace(false), ms);
      timer.unref();
      void exited.then(() => {
        clearTimeout(timer);
        resolveGrace(true);
      });
    });

    if (await grace(STOP_GRACE_MS)) return;
    signalGroup("SIGTERM");
    if (await grace(STOP_GRACE_MS)) return;
    signalGroup("SIGKILL");
    await exited;
  }

  return {
    pid: proc.pid,
    isStreaming: () => streaming,
    isRunning: () => active !== null,
    isAlive: () => !exitedFlag,
    hasBusyChildren: () => busyChildren,
    send,
    runPrompts(messages) {
      return new Promise<RpcRunOutcome>((resolveRun) => {
        if (exitedFlag) {
          resolveRun({ kind: "failed", message: "Subagent process is not running." });
          return;
        }
        active = { queue: [...messages], resolve: resolveRun };
        advanceRun();
      });
    },
    answerDialog(id, answer) {
      if (!writeCommand({ type: "extension_ui_response", id, ...answer })) {
        log(`[answer dropped] dialog ${id}: the child is not writable (exited or stdin closed)`);
      }
    },
    stop,
    exited,
  };
}

/**
 * Wait for a run outcome while ticking every `interval` ms (the caller uses
 * the tick to re-read the child's activity file for the widget). Rejects when
 * `signal` aborts, like `pollForExit` does.
 */
export async function waitForRpcRun(
  outcome: Promise<RpcRunOutcome>,
  signal: AbortSignal,
  options: { interval: number; onTick?: () => void },
): Promise<RpcRunOutcome> {
  const box: { value?: RpcRunOutcome } = {};
  let wake: () => void = () => undefined;
  void outcome.then((value) => {
    box.value = value;
    wake();
  });

  while (box.value === undefined) {
    if (signal.aborted) throw new Error("Aborted while waiting for subagent to finish");

    await new Promise<void>((resolveSleep) => {
      const timer = setTimeout(wakeUp, options.interval);
      function wakeUp() {
        clearTimeout(timer);
        signal.removeEventListener("abort", wakeUp);
        wake = () => undefined;
        resolveSleep();
      }
      wake = wakeUp;
      signal.addEventListener("abort", wakeUp, { once: true });
    });

    if (box.value === undefined && !signal.aborted) options.onTick?.();
  }
  return box.value;
}

// ── Stray-process bookkeeping ──
// One small file per child in a per-user directory shared by every pi session,
// so a crash of any coordinator is cleaned up by the next one to start. A record
// is only acted on when (a) its coordinator process is gone and (b) the child pid
// still has the start time and a `pi --mode rpc` command line recorded for it
// (a reused pid fails the start-time check). Both checks read /proc, so the sweep
// is Linux only and does nothing elsewhere.

interface PidRecord {
  pid: number;
  /** Clock-tick start time of the child from /proc/<pid>/stat, or null when unreadable. */
  startTime: number | null;
  /** The coordinator that spawned it. */
  parentPid: number;
  parentStartTime: number | null;
  sessionFile: string;
}

/** Directory of pid records: `PI_SUBAGENT_PID_DIR`, else `~/.pi/agent/subagent-pids`, mode 700. */
export function rpcPidDir(): string {
  return process.env.PI_SUBAGENT_PID_DIR || join(homedir(), ".pi", "agent", "subagent-pids");
}

function recordPath(dir: string, pid: number): string {
  return join(dir, `${pid}.json`);
}

/** Field 22 of /proc/<pid>/stat (process start time), or null when the process or /proc is not available. */
export function processStartTime(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) may contain spaces and parentheses: split after the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const value = Number(fields[19]);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

/** Record a freshly spawned child (and the coordinator that owns it). */
export function recordRpcPid(dir: string, pid: number, sessionFile: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const record: PidRecord = {
    pid,
    startTime: processStartTime(pid),
    parentPid: process.pid,
    parentStartTime: processStartTime(process.pid),
    sessionFile,
  };
  writeFileSync(recordPath(dir, pid), JSON.stringify(record), { mode: 0o600 });
}

export function forgetRpcPid(dir: string, pid: number) {
  try {
    unlinkSync(recordPath(dir, pid));
  } catch {
    // already gone
  }
}

function parseRecord(file: string): PidRecord | null {
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as Partial<PidRecord> | null;
    if (value === null || typeof value !== "object") return null;
    const { pid, startTime, parentPid, parentStartTime, sessionFile } = value;
    if (typeof pid !== "number" || typeof parentPid !== "number" || typeof sessionFile !== "string") return null;
    return { pid, startTime: startTime ?? null, parentPid, parentStartTime: parentStartTime ?? null, sessionFile };
  } catch {
    return null;
  }
}

function isAlive(pid: number, startTime: number | null): boolean {
  const current = processStartTime(pid);
  return current !== null && (startTime === null || current === startTime);
}

/** True when the pid still is the recorded process and runs `pi --mode rpc`. */
function isRecordedRpcChild(record: PidRecord): boolean {
  if (record.startTime === null || processStartTime(record.pid) !== record.startTime) return false;
  try {
    const cmdline = readFileSync(`/proc/${record.pid}/cmdline`, "utf8").split("\0");
    const mode = cmdline.indexOf("--mode");
    return mode >= 0 && cmdline[mode + 1] === "rpc";
  } catch {
    return false;
  }
}

/**
 * Kill children whose coordinator died (crash, kill -9), whichever session they
 * belonged to. Records of live coordinators are left alone; stale records are
 * deleted. Returns the pids that were killed.
 */
export function sweepStrayRpcChildren(dir: string = rpcPidDir()): number[] {
  const killed: number[] = [];
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return killed;
  }
  for (const name of names) {
    const file = join(dir, name);
    const record = parseRecord(file);
    if (!record) {
      try { unlinkSync(file); } catch { /* ignore */ }
      continue;
    }
    if (record.parentPid !== process.pid && isAlive(record.parentPid, record.parentStartTime)) continue;
    if (record.parentPid === process.pid) continue;
    if (isRecordedRpcChild(record)) {
      try {
        process.kill(-record.pid, "SIGTERM");
        killed.push(record.pid);
      } catch {
        try {
          process.kill(record.pid, "SIGTERM");
          killed.push(record.pid);
        } catch {
          // gone between the check and the kill
        }
      }
    }
    try { unlinkSync(file); } catch { /* ignore */ }
  }
  return killed;
}

/** Restrict a directory that holds task text and prompts to the current user. */
export function restrictDir(dir: string) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch {
    // best effort: a failure here must not stop a spawn
  }
}
