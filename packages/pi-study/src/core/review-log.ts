import type { Rating, ReviewEvent } from "./mastery.js";

const RATINGS: readonly Rating[] = ["again", "hard", "good", "easy"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRating(value: unknown): value is Rating {
  return RATINGS.some((rating) => rating === value);
}

function parseEvent(line: string, lineNumber: number): ReviewEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new Error(`Review log line ${lineNumber} is not valid JSON`);
  }

  if (
    !isRecord(raw) ||
    typeof raw.id !== "string" ||
    typeof raw.notionId !== "string" ||
    typeof raw.timestamp !== "string" ||
    Number.isNaN(Date.parse(raw.timestamp)) ||
    !isRating(raw.rating) ||
    typeof raw.hintCount !== "number" ||
    (raw.contested !== undefined && typeof raw.contested !== "boolean") ||
    typeof raw.deviceId !== "string" ||
    (raw.misconception !== undefined && typeof raw.misconception !== "string")
  ) {
    throw new Error(`Review log line ${lineNumber} is not a review event`);
  }

  return {
    id: raw.id,
    notionId: raw.notionId,
    timestamp: raw.timestamp,
    rating: raw.rating,
    hintCount: raw.hintCount,
    ...(raw.contested === undefined ? {} : { contested: raw.contested }),
    deviceId: raw.deviceId,
    ...(raw.misconception === undefined ? {} : { misconception: raw.misconception }),
  };
}

/** Parses an append-only log: one JSON event per line, blank lines ignored. */
export function parseLog(text: string): ReviewEvent[] {
  const events: ReviewEvent[] = [];
  text.split("\n").forEach((line, index) => {
    if (line.trim() === "") {
      return;
    }
    events.push(parseEvent(line, index + 1));
  });

  return events;
}

/** Writes one event per line so git's union merge works on the file. */
export function serializeLog(events: readonly ReviewEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("");
}

/** Union of two histories by event id, ordered by timestamp (id breaks ties). */
export function mergeHistories(a: readonly ReviewEvent[], b: readonly ReviewEvent[]): ReviewEvent[] {
  const byId = new Map<string, ReviewEvent>();
  for (const event of [...a, ...b]) {
    // A legacy contested copy of an event wins over the original it revised.
    if (!byId.has(event.id) || event.contested) {
      byId.set(event.id, event);
    }
  }

  return [...byId.values()].sort(
    (x, y) => Date.parse(x.timestamp) - Date.parse(y.timestamp) || x.id.localeCompare(y.id),
  );
}
