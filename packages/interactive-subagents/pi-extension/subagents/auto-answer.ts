/**
 * Auto-answer: in the top-level coordinator TUI, a pending child question
 * opens its dialog by itself, one at a time, in arrival order.
 *
 * Opt-out (back to /answer only): PI_SUBAGENT_AUTO_ANSWER=0 or
 * `"autoAnswer": false` in config.json. The env var wins.
 *
 * A dialog that is cancelled (Esc) is remembered as skipped: the question
 * stays pending (badge, /answer) but is never reopened automatically.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PendingInput } from "./inputs.ts";

export const AUTO_ANSWER_ENV_VAR = "PI_SUBAGENT_AUTO_ANSWER";
const FALSE_VALUES = new Set(["0", "false", "no", "off"]);
const DEFAULT_CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), "../..", "config.json");

function readConfigFlag(configPath: string): unknown {
  if (!existsSync(configPath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (parsed === null || typeof parsed !== "object") return undefined;
    return (parsed as Record<string, unknown>).autoAnswer;
  } catch {
    return undefined;
  }
}

/** On by default; off when the env var or the config key says so. */
export function resolveAutoAnswer(
  opts: { env?: Record<string, string | undefined>; configPath?: string } = {},
): boolean {
  const fromEnv = (opts.env ?? process.env)[AUTO_ANSWER_ENV_VAR];
  if (fromEnv !== undefined && fromEnv !== "") return !FALSE_VALUES.has(fromEnv.trim().toLowerCase());
  return readConfigFlag(opts.configPath ?? DEFAULT_CONFIG_PATH) !== false;
}

export interface AutoAnswerDeps<A> {
  /** Pending inputs, oldest first. */
  list(): PendingInput[];
  /** True when this process may open dialogs (top-level TUI, feature on). */
  enabled(): boolean;
  /** Show the dialog. `null` means the human cancelled. Must honour `signal` where it can. */
  ask(input: PendingInput, signal: AbortSignal): Promise<A | null>;
  /** Deliver the answer to the child. */
  submit(input: PendingInput, answer: A): void;
}

export interface AutoAnswer {
  /** Open the next dialog if none is open. Call whenever the queue may have grown. */
  pump(): void;
  /** A pending input was removed (answered elsewhere, run ended): close its dialog if open. */
  removed(id: string): void;
  /** Id of the input whose dialog is open, if any. */
  activeId(): string | undefined;
}

/** Resolve to `null` as soon as `signal` aborts, even when `work` ignores it (e.g. an editor dialog). */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T | null> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve, reject) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function createAutoAnswer<A>(deps: AutoAnswerDeps<A>): AutoAnswer {
  const skipped = new Set<string>();
  let active: { id: string; abort: AbortController } | undefined;

  async function run(input: PendingInput) {
    const abort = new AbortController();
    active = { id: input.id, abort };
    let answer: A | null = null;
    try {
      answer = await raceAbort(deps.ask(input, abort.signal), abort.signal);
    } catch {
      answer = null;
    }
    const stillPending = deps.list().some((candidate) => candidate.id === input.id);
    active = undefined;
    if (!abort.signal.aborted && stillPending) {
      if (answer === null) skipped.add(input.id);
      else deps.submit(input, answer);
    }
    skipped.forEach((id) => {
      if (!deps.list().some((candidate) => candidate.id === id)) skipped.delete(id);
    });
    pump();
  }

  function pump() {
    if (active || !deps.enabled()) return;
    const next = deps.list().find((input) => !skipped.has(input.id));
    if (next) void run(next);
  }

  return {
    pump,
    removed(id) {
      if (active?.id === id) active.abort.abort();
    },
    activeId: () => active?.id,
  };
}
