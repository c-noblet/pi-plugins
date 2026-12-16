import type { Judgement, Rating } from "./mastery.js";

/** Clean answers in a row that end the loop of a Notion. Fixed by the learner. */
export const CLEAN_STREAK_TO_MOVE_ON = 3;

/** Graded Questions a Notion's loop may use before it is given up as fragile. Fixed by the learner. */
export const MAX_LOOP_QUESTIONS = 6;

/** One graded answer inside the loop, reduced to what the arithmetic needs. */
export interface LoopAnswer {
  readonly judgement: Judgement;
  readonly hintCount: number;
}

/** Clean: judged correct or precise, with no Hint on that Question. */
export function isClean(answer: LoopAnswer): boolean {
  return (answer.judgement === "correct" || answer.judgement === "precise") && answer.hintCount === 0;
}

export type LoopStatus =
  | { readonly state: "running"; readonly streak: number; readonly asked: number }
  | { readonly state: "ended"; readonly rating: Rating; readonly fragile: boolean; readonly asked: number };

/**
 * Where the loop of a Notion stands after these graded answers (ambiguous Questions are never in the list).
 *
 *   c c c            -> ended, Good  (clean from the start)
 *   x c c c          -> ended, Hard  (streak reached after a non-clean answer)
 *   6 answers, no
 *   run of 3 clean   -> ended, Again, fragile
 */
export function loopStatus(answers: readonly LoopAnswer[]): LoopStatus {
  let streak = 0;
  let missed = false;

  for (const [index, answer] of answers.entries()) {
    if (!isClean(answer)) {
      streak = 0;
      missed = true;
      continue;
    }
    streak += 1;
    if (streak === CLEAN_STREAK_TO_MOVE_ON) {
      return { state: "ended", rating: missed ? "hard" : "good", fragile: false, asked: index + 1 };
    }
  }

  if (answers.length >= MAX_LOOP_QUESTIONS) {
    return { state: "ended", rating: "again", fragile: true, asked: MAX_LOOP_QUESTIONS };
  }

  return { state: "running", streak, asked: answers.length };
}
