/**
 * Messages held back for a subagent that is not running (`noWake: true`).
 *
 * The queue lives in this process, per subagent name. Nothing is written to
 * the child or its session file, so nothing wakes it. The held messages are
 * delivered in front of the next message that does start or continue a run
 * (a plain `subagent_message` to an idle process or a cold resume).
 *
 * Limits: the queue is lost when this pi session ends (it is cleared at
 * shutdown), and it is capped per subagent (count and size) and in the number
 * of subagents so a loop cannot grow it without bound.
 */

/** Most messages held for one subagent. */
export const MAX_QUEUED_PER_SUBAGENT = 20;

/** Most characters held for one subagent, all its messages together. */
export const MAX_QUEUED_CHARS_PER_SUBAGENT = 256 * 1024;

/** Most subagent names with held messages at once. */
export const MAX_HELD_SUBAGENTS = 100;

export interface QueuedMessage {
  id: string;
  text: string;
}

/**
 * What `supersedes` did to the earlier message:
 * - `dropped`: it was still held, so it is gone and will never be delivered.
 * - `cancellation_requested`: it had already been delivered to the child; it cannot be taken back.
 *   The caller says so and sends the new message as a correction.
 * - `unknown`: no such message for this subagent.
 */
export type SupersedeOutcome = "dropped" | "cancellation_requested" | "unknown";

export interface MessageQueue {
  /** Hold a message. Returns its id, or undefined when a limit (messages, characters, subagents) is reached. */
  enqueue(name: string, text: string): string | undefined;
  /** Note a message that went straight to the child. Returns its id. */
  recordDelivered(name: string, text: string): string;
  /** Forget every held message (the pi session ends). */
  clear(): void;
  /** The held messages for `name`, oldest first, without removing them. */
  peek(name: string): QueuedMessage[];
  /** These held messages (by id) were delivered: they leave the queue and count as delivered. Others stay. Returns how many. */
  release(name: string, ids: string[]): number;
  /** Throw away the held messages for `name` (its run was cancelled). Returns how many. */
  discard(name: string): number;
  /** What `supersede` would do for `id`, without doing it. */
  lookup(name: string, id: string): { outcome: SupersedeOutcome; text?: string };
  /** Drop message `id` if it is still held; otherwise say why not. `text` is the earlier message, when known. */
  supersede(name: string, id: string): { outcome: SupersedeOutcome; text?: string };
}

/** Delivered messages remembered for `supersedes`; the oldest are forgotten past this. */
const MAX_REMEMBERED = 200;

export function createMessageQueue(): MessageQueue {
  const held = new Map<string, QueuedMessage[]>();
  const delivered = new Map<string, { name: string; text: string }>();
  let counter = 0;

  function remember(id: string, name: string, text: string) {
    delivered.set(id, { name, text });
    if (delivered.size > MAX_REMEMBERED) {
      const oldest = delivered.keys().next().value;
      if (oldest !== undefined) {
        delivered.delete(oldest);
      }
    }
  }

  return {
    enqueue(name, text) {
      const list = held.get(name) ?? [];
      if (list.length >= MAX_QUEUED_PER_SUBAGENT) {
        return undefined;
      }
      if (list.length === 0 && held.size >= MAX_HELD_SUBAGENTS) {
        return undefined;
      }
      const size = list.reduce((total, entry) => total + entry.text.length, text.length);
      if (size > MAX_QUEUED_CHARS_PER_SUBAGENT) {
        return undefined;
      }
      counter += 1;
      const id = `m${counter}`;
      held.set(name, [...list, { id, text }]);
      return id;
    },
    recordDelivered(name, text) {
      counter += 1;
      const id = `m${counter}`;
      remember(id, name, text);
      return id;
    },
    clear() {
      held.clear();
      delivered.clear();
    },
    peek: (name) => held.get(name) ?? [],
    release(name, ids) {
      const list = held.get(name) ?? [];
      const sent = list.filter((entry) => ids.includes(entry.id));
      const rest = list.filter((entry) => !ids.includes(entry.id));
      for (const entry of sent) {
        remember(entry.id, name, entry.text);
      }
      if (rest.length > 0) {
        held.set(name, rest);
      } else {
        held.delete(name);
      }
      return sent.length;
    },
    discard(name) {
      const count = held.get(name)?.length ?? 0;
      held.delete(name);
      return count;
    },
    lookup(name, id) {
      if ((held.get(name) ?? []).some((entry) => entry.id === id)) {
        return { outcome: "dropped" };
      }
      const earlier = delivered.get(id);
      if (earlier && earlier.name === name) {
        return { outcome: "cancellation_requested", text: earlier.text };
      }
      return { outcome: "unknown" };
    },
    supersede(name, id) {
      const result = this.lookup(name, id);
      if (result.outcome === "dropped") {
        const rest = (held.get(name) ?? []).filter((entry) => entry.id !== id);
        if (rest.length > 0) {
          held.set(name, rest);
        } else {
          held.delete(name);
        }
      }
      return result;
    },
  };
}

/** The text a subagent receives: held messages first (numbered, oldest first), then the new one. */
export function withQueuedMessages(queued: QueuedMessage[], message: string): string {
  if (queued.length === 0) {
    return message;
  }
  const held = queued.map((entry, index) => `[held message ${index + 1} of ${queued.length}] ${entry.text}`);
  return `${held.join("\n\n")}\n\n${message}`;
}
