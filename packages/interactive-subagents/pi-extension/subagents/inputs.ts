/**
 * Questions that rpc subagents are blocked on.
 *
 * A child's proxied `ask_user_question` call (or a third-party dialog) becomes an `extension_ui_request`
 * dialog. The text and options are kept exactly as the child sent them: the
 * human or the orchestrator answers from this record, never from a summary.
 * Nothing here opens a dialog by itself.
 */
import { parseProxyRequest, summarizeProxy, type ProxyRequest } from "./proxy.ts";
import type { DialogAnswer, DialogMethod, DialogRequest } from "./rpc.ts";

export interface PendingInput {
  /** Dialog id the child is waiting on (used in the response). */
  id: string;
  /** Id of the running subagent whose child asked. */
  runId: string;
  name: string;
  method: DialogMethod;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  /** Set when the child called `ask_user_question` / `review_findings` (see proxy.ts). */
  proxy?: ProxyRequest;
  askedAt: number;
}

/** Payload of the `subagent:needs_input` event (consumed by parked-questions.ts). */
export interface NeedsInputEvent {
  id: string;
  name: string;
  /** The full question text, unmodified. */
  question: string;
  options?: string[];
  kind: DialogMethod;
  askedAt: number;
}

export interface InputQueue {
  add(input: PendingInput): void;
  remove(dialogId: string): PendingInput | undefined;
  /** Oldest first. */
  list(): PendingInput[];
  forName(name: string): PendingInput[];
  /** Drop every input of one run (it settled or its process died). */
  clearRun(runId: string): PendingInput[];
}

export function createInputQueue(): InputQueue {
  const inputs = new Map<string, PendingInput>();

  function list(): PendingInput[] {
    return [...inputs.values()].sort((a, b) => a.askedAt - b.askedAt);
  }

  return {
    add(input) {
      inputs.set(input.id, input);
    },
    remove(dialogId) {
      const input = inputs.get(dialogId);
      inputs.delete(dialogId);
      return input;
    },
    list,
    forName: (name) => list().filter((input) => input.name === name),
    clearRun(runId) {
      const cleared = list().filter((input) => input.runId === runId);
      for (const input of cleared) inputs.delete(input.id);
      return cleared;
    },
  };
}

export function toPendingInput(dialog: DialogRequest, owner: { runId: string; name: string }, askedAt: number): PendingInput {
  const proxy = parseProxyRequest(dialog);
  return { ...dialog, ...(proxy ? { proxy } : {}), runId: owner.runId, name: owner.name, askedAt };
}

/** The question as the child wrote it: the title, plus the confirm message when there is one. */
export function questionText(input: Pick<PendingInput, "title" | "message" | "proxy">): string {
  if (input.proxy) {
    const chain = input.title.split("\n").filter((line) => /^\[.+\]$/.test(line));
    return [...chain, summarizeProxy(input.proxy)].join("\n");
  }
  return input.message ? `${input.title}\n\n${input.message}` : input.title;
}

export function toNeedsInputEvent(input: PendingInput): NeedsInputEvent {
  return {
    id: input.id,
    name: input.name,
    question: questionText(input),
    ...(input.options ? { options: input.options } : {}),
    kind: input.method,
    askedAt: input.askedAt,
  };
}

/** One-line form for lists and the widget: whitespace collapsed, cut at `max` characters. */
export function oneLine(text: string, max: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max - 1)}…`;
}

/** Plain-text rendering of a pending input for the `/parked` list and tool results. */
export function describeInput(input: PendingInput): string {
  const lines = [`${input.name} (${input.method}): ${questionText(input)}`];
  if (input.options && input.options.length > 0) {
    lines.push(...input.options.map((option, index) => `  ${index + 1}. ${option}`));
  }
  return lines.join("\n");
}

/** Dialog titles and messages that read as a permission or safety decision. */
const DECISION_WORDS = /\b(allow|permit|permission|authori[sz]e|approve|approval|deny|grant|dangerous|destructive|overwrite|delete|trust)\b/i;

/**
 * Why the orchestrator model may not answer this input, or null when it may.
 * Only plain questions (select, input, editor) are the model's to answer.
 * Proxied tool calls, yes/no confirmations and anything worded as a permission
 * decision belong to the human, whatever the tool description says.
 */
export function humanOnlyReason(input: PendingInput): string | null {
  if (input.proxy) {
    return `"${input.name}" called ${input.proxy.tool}, which needs the developer's interactive UI. Ask the user to answer it with /answer ${input.name}.`;
  }
  if (input.method === "confirm") {
    return `"${input.name}" asked a yes/no confirmation. That decision belongs to the user: ask them to answer it with /answer ${input.name}.`;
  }
  if (DECISION_WORDS.test(`${input.title}\n${input.message ?? ""}`)) {
    return `"${input.name}" asked for a permission or safety decision. That belongs to the user: ask them to answer it with /answer ${input.name}.`;
  }
  return null;
}

export type AnswerParse = { ok: true; answer: DialogAnswer } | { ok: false; error: string };


/**
 * Turn the orchestrator's answer text into a dialog response. A select needs
 * one of the offered options verbatim (the child compares them); a confirm
 * takes yes/no; input and editor take any text.
 */
export function answerFromText(input: PendingInput, text: string): AnswerParse {
  const humanOnly = humanOnlyReason(input);
  if (humanOnly) return { ok: false, error: humanOnly };
  if (input.method === "select") {
    const options = input.options ?? [];
    if (options.includes(text)) return { ok: true, answer: { value: text } };
    return {
      ok: false,
      error: `"${input.name}" asked a multiple-choice question. Answer with exactly one of: ${options
        .map((option) => JSON.stringify(option))
        .join(", ")}.`,
    };
  }

  return { ok: true, answer: { value: text } };
}
