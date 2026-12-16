import type { StateRepo } from "../state/state-repo.js";

import { isExpanded, type Notion, type Stage } from "../core/session.js";
import { editPath, type PathEdit } from "./path-edit.js";

function showNotion(notion: Notion, index: number): string {
  const requires =
    notion.requires !== undefined && notion.requires.length > 0 ? ` (requires ${notion.requires.join(", ")})` : "";

  return `    ${index + 1}. ${notion.id} [${notion.kind}] ${notion.title}${requires}`;
}

function showStage(stage: Stage): string[] {
  const heading = `  ${stage.id} "${stage.title}": ${stage.objective}${isExpanded(stage) ? "" : " (not expanded yet)"}`;

  return [heading, ...stage.notions.map(showNotion)];
}

/** Use case behind /study-path: list the Paths, apply one edit to a Subject's Path and save it. */
export class PathEditing {
  constructor(private readonly repo: StateRepo) {}

  /** One block per Subject: its id, then each Stage with its Notions in order. Empty text when there is no Subject. */
  async show(): Promise<string> {
    const subjects = await this.repo.loadSubjects();

    return subjects.map((s) => [`${s.id}:`, ...s.stages.flatMap(showStage)].join("\n")).join("\n");
  }

  /** Applies the edit and commits the new Path. Returns a one-line outcome for the tutor. */
  async edit(subjectId: string, edit: PathEdit): Promise<string> {
    const subject = (await this.repo.loadSubjects()).find((s) => s.id === subjectId);
    if (subject === undefined) {
      return `Unknown Subject: ${subjectId}`;
    }

    const edited = editPath(subject.stages, edit);
    if (!edited.ok) {
      return edited.problem;
    }
    await this.repo.savePath(subject.id, edited.stages, edited.summary);

    return `Saved: ${edited.summary}.`;
  }
}
