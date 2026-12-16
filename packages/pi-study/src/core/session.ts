import { dueDateOf, masteryOf, misconceptionOf, type Mastery, type ReviewEvent } from "./mastery.js";

/** What a Notion is, which decides its Questions: concept (explain, predict, compare), method (solve), fact (recall). */
export const NOTION_KINDS = ["concept", "method", "fact"] as const;

export type NotionKind = (typeof NOTION_KINDS)[number];

export function isNotionKind(value: unknown): value is NotionKind {
  return NOTION_KINDS.some((kind) => kind === value);
}

/** A title sits on one line of path.md: no control character, newlines included. */
export function isSingleLine(title: string): boolean {
  return !/[\p{Cc}\u2028\u2029]/u.test(title);
}

export interface Notion {
  readonly id: string;
  readonly title: string;
  readonly kind: NotionKind;
  /** Ids of the Notions this one builds on, where a repair can go back to. */
  readonly requires?: readonly string[];
}

/** A titled group of Notions. It has none while it is not yet expanded. */
export interface Stage {
  readonly id: string;
  readonly title: string;
  /** One sentence: what the learner can do once the Stage is done. */
  readonly objective: string;
  readonly notions: readonly Notion[];
}

export function isExpanded(stage: Stage): boolean {
  return stage.notions.length > 0;
}

/** The teaching order: the Notions of each Stage, Stage after Stage. */
export function notionsOf(stages: readonly Stage[]): Notion[] {
  return stages.flatMap((stage) => stage.notions);
}

export interface Subject {
  readonly id: string;
  /** The Path: Stages in teaching order. */
  readonly stages: readonly Stage[];
  /** Review history per Notion id; a missing or empty entry means not taught yet. */
  readonly histories: Readonly<Record<string, readonly ReviewEvent[]>>;
}

export interface DueReview {
  readonly subjectId: string;
  readonly notion: Notion;
  /** The Stage holding the Notion, so a Session can vary Stages. */
  readonly stageId: string;
  readonly dueAt: Date;
  /** The Notion's latest Misconception, so the Review can aim at it. */
  readonly misconception?: string;
}

export interface StageProgress {
  readonly stage: Stage;
  readonly mastery: ReadonlyArray<{ notion: Notion; mastery: Mastery }>;
}

export interface Progress {
  readonly stages: readonly StageProgress[];
  readonly dueCount: number;
  /** Notions taught so far, out of the Notions of the expanded Stages. */
  readonly position: { taught: number; total: number };
  readonly complete: boolean;
}

function historyOf(subject: Subject, notion: Notion): readonly ReviewEvent[] {
  return subject.histories[notion.id] ?? [];
}

function dueIn(subject: Subject, now: Date): DueReview[] {
  const reviews: DueReview[] = [];
  for (const { stage, notion } of subject.stages.flatMap((s) => s.notions.map((n) => ({ stage: s, notion: n })))) {
    const dueAt = dueDateOf(historyOf(subject, notion));
    if (dueAt !== undefined && dueAt.getTime() <= now.getTime()) {
      const misconception = misconceptionOf(historyOf(subject, notion));
      reviews.push({
        subjectId: subject.id,
        notion,
        stageId: stage.id,
        dueAt,
        ...(misconception === undefined ? {} : { misconception }),
      });
    }
  }

  return reviews.sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
}

/**
 * Due Reviews from every Subject, taken one Subject at a time in turn:
 *   math: m1 m2, net: n1  ->  m1 n1 m2
 * Inside a Subject the longest-overdue Review comes first.
 */
export function dueReviews(subjects: readonly Subject[], now: Date): DueReview[] {
  const queues = subjects.map((subject) => dueIn(subject, now));
  const rounds = Math.max(0, ...queues.map((queue) => queue.length));
  const interleaved: DueReview[] = [];
  for (let round = 0; round < rounds; round++) {
    for (const queue of queues) {
      const review = queue[round];
      if (review !== undefined) {
        interleaved.push(review);
      }
    }
  }

  return interleaved;
}

/** The first Notion on the Path that has no review history yet. */
export function nextNotion(subject: Subject): Notion | undefined {
  return notionsOf(subject.stages).find((notion) => historyOf(subject, notion).length === 0);
}

/**
 * The Stage to expand before teaching on: the next Notion sits in the last expanded Stage
 * and an unexpanded Stage follows.
 *   s1 [done] s2 [next Notion here] s3 (empty)  ->  s3
 */
export function stageToExpand(subject: Subject): Stage | undefined {
  const notion = nextNotion(subject);
  const home = subject.stages.findIndex((stage) => stage.notions.some((candidate) => candidate.id === notion?.id));
  if (home < 0 || subject.stages.slice(home + 1).some(isExpanded)) {
    return undefined;
  }

  return subject.stages.slice(home + 1).find((stage) => !isExpanded(stage));
}

/** Id of the Subject holding the most recent review event, or undefined when nothing was ever answered. */
export function lastUsedSubjectId(subjects: readonly Subject[]): string | undefined {
  let latest: { id: string; at: string } | undefined;
  for (const subject of subjects) {
    for (const events of Object.values(subject.histories)) {
      for (const event of events) {
        if (latest === undefined || event.timestamp > latest.at) {
          latest = { id: subject.id, at: event.timestamp };
        }
      }
    }
  }

  return latest?.id;
}

/** The last Subject used when it still exists, otherwise the first one. */
export function chooseSubject(subjects: readonly Subject[], lastUsedId: string | undefined): Subject | undefined {
  return subjects.find((subject) => subject.id === lastUsedId) ?? subjects[0];
}

/** Complete when every Stage is expanded and every Notion is solid. */
export function isComplete(subject: Subject): boolean {
  return (
    subject.stages.length > 0 &&
    subject.stages.every(isExpanded) &&
    notionsOf(subject.stages).every((notion) => masteryOf(historyOf(subject, notion)) === "solid")
  );
}

export function progressOf(subject: Subject, now: Date): Progress {
  const notions = notionsOf(subject.stages);

  return {
    stages: subject.stages.map((stage) => ({
      stage,
      mastery: stage.notions.map((notion) => ({ notion, mastery: masteryOf(historyOf(subject, notion)) })),
    })),
    dueCount: dueIn(subject, now).length,
    position: {
      taught: notions.filter((notion) => historyOf(subject, notion).length > 0).length,
      total: notions.length,
    },
    complete: isComplete(subject),
  };
}
