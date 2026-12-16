import type { Mastery } from "./mastery.js";

import { isExpanded, type Progress } from "./session.js";

const MARKS: Record<Mastery, string> = { "to learn": "·", fragile: "~", solid: "✓" };

/** The Ability line of goal.md, or the whole text when it has none. */
function abilityOf(goal: string): string {
  const line = goal.split("\n").find((l) => l.startsWith("Ability:"));

  return line === undefined ? goal.trim() : line.slice("Ability:".length).trim();
}

/** One text screen for a Subject: Goal, position on the Path, Due count, then Mastery per Notion under each Stage. */
export function formatProgress(subjectId: string, goal: string, progress: Progress): string {
  const { position, dueCount, complete } = progress;
  const header = `${subjectId}${complete ? " (complete)" : ""}`;
  const lines = [
    header,
    `Goal: ${abilityOf(goal)}`,
    `Path: ${position.taught}/${position.total} taught · Due: ${dueCount}`,
    ...progress.stages.flatMap(({ stage, mastery }, index) => [
      `Stage ${index + 1}: ${stage.title}${isExpanded(stage) ? "" : " (not expanded yet)"}`,
      ...mastery.map(({ notion, mastery: held }) => `  ${MARKS[held]} ${notion.title} (${held})`),
    ]),
  ];

  return lines.join("\n");
}
