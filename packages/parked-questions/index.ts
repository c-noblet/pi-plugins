import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { spawn } from "node:child_process";
/**
 * Parked-question UX for subagents.
 *
 * Modeled on rpiv-pi's lane dock (https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-pi):
 * when a detached stage needs an answer, it "parks" the question on its lane
 * with a visible badge instead of silently stalling or hijacking the session.
 *
 * Sub-agents (`pi --mode rpc` children of `interactive-subagents`) stay alive while
 * they wait on a question, and it is easy to lose track of an open question once
 * you scroll past it, especially with several sub-agents in flight.
 *
 * This extension adds a standing badge for every subagent whose question is
 * still unanswered:
 *   - A persistent footer status entry: "⚠ 2 parked question(s) — worker, scout-2"
 *   - A desktop notification via `notify-send` (no-op if unavailable) when a
 *     question is first parked, distinct from a plain completion toast
 *   - `/parked` lists every currently-parked question with its full text
 *
 * Each blocking question is announced on the shared event bus
 * (`subagent:needs_input`, then `subagent:input_resolved` when it is answered
 * or the child is gone). Those entries carry the full question and options, and
 * are answered with `/answer [name]` or the `subagent_answer` tool.
 *
 * A parked entry clears when `subagent:input_resolved` arrives for its question.
 */
import { accessSync, constants } from "node:fs";
import { basename, join } from "node:path";

interface ParkedQuestion {
  name: string;
  question: string;
  parkedAt: number;
  /** The pending dialog id. */
  dialogId: string;
  options?: string[];
}

interface NeedsInputEvent {
  id: string;
  name: string;
  question: string;
  options?: string[];
  askedAt: number;
}

function parseNeedsInput(data: unknown): NeedsInputEvent | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const { id, name, question, options, askedAt } = data as Record<string, unknown>;
  if (typeof id !== "string" || typeof name !== "string" || typeof question !== "string") {
    return null;
  }
  return {
    id,
    name,
    question,
    askedAt: typeof askedAt === "number" ? askedAt : Date.now(),
    ...(Array.isArray(options) ? { options: options.filter((o): o is string => typeof o === "string") } : {}),
  };
}

function parseResolvedId(data: unknown): string | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const { id } = data as Record<string, unknown>;
  return typeof id === "string" ? id : null;
}

function hasNotifySend(): boolean {
  const dirs = (process.env.PATH ?? "").split(":");
  for (const dir of dirs) {
    try {
      accessSync(join(dir, "notify-send"), constants.X_OK);
      return true;
    } catch {
      // not in this dir
    }
  }
  return false;
}

function notify(title: string, body: string): void {
  try {
    const child = spawn("notify-send", ["--app-name=pi", "--icon=dialog-question", title, body], {
      stdio: "ignore",
      detached: true,
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // best-effort only
  }
}

function projectName(ctx: ExtensionContext): string {
  return basename(ctx.cwd);
}

function truncate(s: string, max = 300): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

export default function (pi: ExtensionAPI) {
  const canNotify = hasNotifySend();

  /**
   * Currently-unanswered subagent questions. Closed-session questions are keyed
   * by subagent name; live rpc questions by `rpc:<dialog id>` (one subagent can
   * have several queued).
   */
  const parked = new Map<string, ParkedQuestion>();
  let latestCtx: ExtensionContext | undefined;

  function badgeText(): string | undefined {
    if (parked.size === 0) {
      return undefined;
    }
    const names = [...new Set(Array.from(parked.values()).map((p) => p.name))];
    const label = parked.size === 1 ? "question" : "questions";
    return `⚠ ${parked.size} parked ${label} — ${names.join(", ")}`;
  }

  function refreshStatus(ctx: ExtensionContext): void {
    ctx.ui.setStatus("parked-questions", badgeText());
  }

  pi.on("session_start", async (_event, ctx) => {
    latestCtx = ctx;
    parked.clear();
    refreshStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    parked.clear();
  });

  // Subagents announce a blocking question on the event bus. The
  // full text and options are kept as sent; nothing here opens a dialog.
  pi.events.on("subagent:needs_input", (data) => {
    const event = parseNeedsInput(data);
    if (!event || !latestCtx) {
      return;
    }
    const key = `rpc:${event.id}`;
    const alreadyParked = parked.has(key);
    parked.set(key, {
      name: event.name,
      question: event.question,
      parkedAt: event.askedAt,
      dialogId: event.id,
      ...(event.options ? { options: event.options } : {}),
    });
    refreshStatus(latestCtx);
    if (!alreadyParked && canNotify) {
      notify(
        `pi: sub-agent needs input — ${projectName(latestCtx)}`,
        `"${event.name}" asks: ${truncate(event.question)}`,
      );
    }
  });

  pi.events.on("subagent:input_resolved", (data) => {
    const id = parseResolvedId(data);
    if (id === null || !latestCtx) {
      return;
    }
    if (parked.delete(`rpc:${id}`)) {
      refreshStatus(latestCtx);
    }
  });

  pi.registerCommand("parked", {
    description: "List subagents with an unanswered parked question",
    handler: async (_args, ctx) => {
      if (parked.size === 0) {
        ctx.ui.notify("No parked questions.", "info");
        return;
      }
      const entries = Array.from(parked.values()).sort((a, b) => a.parkedAt - b.parkedAt);
      const lines = entries.flatMap((p) => [
        `• ${p.name}: ${p.question}`,
        ...(p.options ?? []).map((option, index) => `    ${index + 1}. ${option}`),
      ]);
      ctx.ui.notify(
        `${parked.size} parked question(s):\n${lines.join("\n")}\n\nAnswer with /answer [name] (or the subagent_answer tool).`,
        "info",
      );
    },
  });
}
