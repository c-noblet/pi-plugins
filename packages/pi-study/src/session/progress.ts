import type { StateRepo } from "../state/state-repo.js";

import { formatProgress } from "../core/progress-view.js";
import { progressOf } from "../core/session.js";

/** One progress screen per Subject, as text. Empty when there is no Subject yet. */
export async function progressScreens(repo: StateRepo, now: Date): Promise<string[]> {
  const subjects = await repo.loadSubjects();

  return Promise.all(
    subjects.map(async (subject) =>
      formatProgress(subject.id, await repo.loadGoal(subject.id), progressOf(subject, now)),
    ),
  );
}
