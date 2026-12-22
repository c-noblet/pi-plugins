/**
 * Messages held back for a subagent that is not running (`noWake: true`).
 *
 * The queue lives in this process, per subagent name. Nothing is written to
 * the child or its session file, so nothing wakes it. The held messages are
 * delivered in front of the next message that does start or continue a run
 * (a plain `subagent_message` to an idle process or a cold resume).
 *
 * Limits: the queue is lost when this pi session ends, and it is capped per
 * subagent so a loop cannot grow it without bound.
 */

/** Most messages held for one subagent. */
export const MAX_QUEUED_PER_SUBAGENT = 20;

export interface QueuedMessage {
  id: string;
  text: string;
}

export interface MessageQueue {
  /** Hold a message. Returns its id, or undefined when the subagent's queue is full. */
  enqueue(name: string, text: string): string | undefined;
  /** The held messages for `name`, oldest first, without removing them. */
  peek(name: string): QueuedMessage[];
  /** Forget the held messages for `name` (after they were delivered, or the run was cancelled). Returns how many. */
  clear(name: string): number;
}

export function createMessageQueue(): MessageQueue {
  const held = new Map<string, QueuedMessage[]>();
  let counter = 0;

  return {
    enqueue(name, text) {
      const list = held.get(name) ?? [];
      if (list.length >= MAX_QUEUED_PER_SUBAGENT) return undefined;
      counter += 1;
      const id = `m${counter}`;
      held.set(name, [...list, { id, text }]);
      return id;
    },
    peek: (name) => held.get(name) ?? [],
    clear(name) {
      const count = held.get(name)?.length ?? 0;
      held.delete(name);
      return count;
    },
  };
}

/** The text a subagent receives: held messages first (numbered, oldest first), then the new one. */
export function withQueuedMessages(queued: QueuedMessage[], message: string): string {
  if (queued.length === 0) return message;
  const held = queued.map((entry, index) => `[held message ${index + 1} of ${queued.length}] ${entry.text}`);
  return `${held.join("\n\n")}\n\n${message}`;
}
