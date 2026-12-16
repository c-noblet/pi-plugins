import { type Card, createEmptyCard, fsrs, Rating as FsrsRating, type Grade } from "ts-fsrs";

export type Rating = "again" | "hard" | "good" | "easy";

export type Judgement = "wrong" | "dont-know" | "incomplete" | "correct" | "precise";

export type Mastery = "to learn" | "fragile" | "solid";

export interface ReviewEvent {
  readonly id: string;
  readonly notionId: string;
  /** ISO 8601. */
  readonly timestamp: string;
  /** The final rating. */
  readonly rating: Rating;
  readonly hintCount: number;
  /** Legacy: old logs carry a contested flag. Contesting is gone; the stored rating stays final. */
  readonly contested?: boolean;
  readonly deviceId: string;
  /** One line naming the wrong idea the learner held, when a repair was needed. */
  readonly misconception?: string;
}

/** Collapses a Misconception to one trimmed line; undefined when nothing is left. */
export function cleanMisconception(raw: string | undefined): string | undefined {
  const line = raw?.replace(/\s+/g, " ").trim();

  return line === undefined || line === "" ? undefined : line;
}

/** The latest non-empty Misconception of a Notion's history. An event without one never clears it. */
export function misconceptionOf(history: readonly ReviewEvent[]): string | undefined {
  const ordered = [...history].sort(
    (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp) || a.id.localeCompare(b.id),
  );

  return ordered.reverse().find((event) => cleanMisconception(event.misconception) !== undefined)?.misconception;
}

/** Stability (in days) from which a Notion counts as solid. Tunable. */
export const SOLID_STABILITY_DAYS = 7;

const GRADES: Record<Rating, Grade> = {
  again: FsrsRating.Again,
  hard: FsrsRating.Hard,
  good: FsrsRating.Good,
  easy: FsrsRating.Easy,
};

const scheduler = fsrs();

function baseRating(judgement: Judgement): Rating {
  switch (judgement) {
    case "wrong":
    case "dont-know":
      return "again";
    case "incomplete":
      return "hard";
    case "correct":
      return "good";
    case "precise":
      return "easy";
    default: {
      const unreachable: never = judgement;
      return unreachable;
    }
  }
}

/** Maps the tutor's judgement of an answer to a Rating. Any Hint caps it at Hard. */
export function ratingFor(answer: { judgement: Judgement; hintCount: number }): Rating {
  const rating = baseRating(answer.judgement);
  if (answer.hintCount > 0 && (rating === "good" || rating === "easy")) {
    return "hard";
  }

  return rating;
}

function replay(history: readonly ReviewEvent[]): { last: ReviewEvent; card: Card } | undefined {
  const ordered = [...history].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  const first = ordered[0];
  const last = ordered.at(-1);
  if (first === undefined || last === undefined) {
    return undefined;
  }

  let card = createEmptyCard(new Date(first.timestamp));
  for (const item of ordered) {
    card = scheduler.next(card, new Date(item.timestamp), GRADES[item.rating]).card;
  }

  return { last, card };
}

/** Derives Mastery by replaying the history in time order; nothing is stored. */
export function masteryOf(history: readonly ReviewEvent[]): Mastery {
  const replayed = replay(history);
  if (replayed === undefined || replayed.last.rating === "again") {
    return "to learn";
  }

  return replayed.card.stability >= SOLID_STABILITY_DAYS ? "solid" : "fragile";
}

/** When the next Review is scheduled, or undefined for a Notion never taught. */
export function dueDateOf(history: readonly ReviewEvent[]): Date | undefined {
  return replay(history)?.card.due;
}
