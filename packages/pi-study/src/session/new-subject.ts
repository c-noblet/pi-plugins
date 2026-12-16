import type { StateRepo } from "../state/state-repo.js";

import { isNotionKind, isSingleLine, type NotionKind, type Stage } from "../core/session.js";

/** The Intake asks at most this many rounds of questions. */
export const MAX_INTAKE_ROUNDS = 3;

/** A Path holds between these many Stages, inclusive. */
export const MIN_STAGES = 8;
export const MAX_STAGES = 12;

/** At creation, this many Stages from the start are expanded; the others hold objectives only. */
export const INITIAL_EXPANDED_STAGES = 2;

/** An expanded Stage holds between these many Notions, inclusive. */
export const MIN_STAGE_NOTIONS = 5;
export const MAX_STAGE_NOTIONS = 9;

export interface Goal {
  /** What the learner wants to be able to do. */
  readonly ability: string;
  /** Where they start from. */
  readonly start: string;
  /** How they will know they got there. */
  readonly success: string;
}

export interface StageProposal {
  readonly title: string;
  readonly objective: string;
  /** Empty while the Stage is not expanded. */
  readonly notions: ReadonlyArray<{ readonly title: string; readonly kind: NotionKind }>;
}

export interface PathProposal {
  readonly name: string;
  readonly goal: Goal;
  readonly stages: readonly StageProposal[];
}

export type ProposalCheck = { readonly ok: true } | { readonly ok: false; readonly problems: readonly string[] };

/** "Peer-to-peer networks" -> "peer-to-peer-networks". Empty when nothing usable is left. */
export function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatGoal(name: string, goal: Goal): string {
  return `# ${name}\n\nAbility: ${goal.ability}\nStart: ${goal.start}\nSuccess: ${goal.success}`;
}

function stageProblems(stage: StageProposal, number: number): string[] {
  const problems: string[] = [];
  if (stage.title.trim() === "" || stage.objective.trim() === "") {
    problems.push(`Stage ${number} needs a title and an objective.`);
  }
  if (![stage.title, stage.objective, ...stage.notions.map((notion) => notion.title)].every(isSingleLine)) {
    problems.push(`Stage ${number}: titles and objectives must be on one line, with no control character.`);
  }
  if (
    stage.notions.length > 0 &&
    (stage.notions.length < MIN_STAGE_NOTIONS || stage.notions.length > MAX_STAGE_NOTIONS)
  ) {
    problems.push(
      `Stage ${number} needs ${MIN_STAGE_NOTIONS} to ${MAX_STAGE_NOTIONS} Notions or none, it has ${stage.notions.length}.`,
    );
  }
  if (stage.notions.some((notion) => notion.title.trim() === "" || !isNotionKind(notion.kind))) {
    problems.push(`Stage ${number}: every Notion needs a title and a kind (concept, method or fact).`);
  }

  return problems;
}

function problemsOf(proposal: PathProposal): string[] {
  const problems: string[] = [];
  const { goal, stages } = proposal;
  if (slugify(proposal.name) === "") {
    problems.push("The Subject needs a name.");
  }
  for (const [label, value] of [
    ["ability", goal.ability],
    ["start", goal.start],
    ["success", goal.success],
  ] as const) {
    if (value.trim() === "") {
      problems.push(`The Goal needs its ${label}.`);
    }
  }
  if (stages.length < MIN_STAGES || stages.length > MAX_STAGES) {
    problems.push(`The Path needs ${MIN_STAGES} to ${MAX_STAGES} Stages, it has ${stages.length}.`);
  }
  for (const [index, stage] of stages.entries()) {
    problems.push(...stageProblems(stage, index + 1));
    if (index < INITIAL_EXPANDED_STAGES && stage.notions.length === 0) {
      problems.push(
        `Stage ${index + 1} must be expanded: the first ${INITIAL_EXPANDED_STAGES} Stages need their Notions.`,
      );
    }
    if (index >= INITIAL_EXPANDED_STAGES && stage.notions.length > 0) {
      problems.push(
        `Stage ${index + 1} must have no Notions yet: only the first ${INITIAL_EXPANDED_STAGES} Stages are expanded at creation.`,
      );
    }
  }

  return problems;
}

/**
 * Creates a Subject: a bounded Intake, then a Path the learner can adjust before it is saved.
 *   startRound x3 max -> propose (repeat to adjust) -> save
 */
export class NewSubject {
  private rounds = 0;
  private pending: PathProposal | undefined;

  constructor(private readonly repo: StateRepo) {}

  /** Counts one Intake round. False once the limit is reached: the tutor must propose a Path now. */
  startRound(): boolean {
    if (this.rounds >= MAX_INTAKE_ROUNDS) {
      return false;
    }
    this.rounds += 1;

    return true;
  }

  /** Checks a Path and keeps it as the one to save. A new proposal replaces the previous one. */
  propose(proposal: PathProposal): ProposalCheck {
    const problems = problemsOf(proposal);
    if (problems.length > 0) {
      return { ok: false, problems };
    }
    this.pending = proposal;

    return { ok: true };
  }

  /** Saves the last valid proposal to the State repo and commits it. Returns the Subject id. */
  async save(): Promise<string> {
    if (this.pending === undefined) {
      throw new Error("No valid Path has been proposed.");
    }

    const id = slugify(this.pending.name);
    const existing = await this.repo.loadSubjects();
    if (existing.some((subject) => subject.id === id)) {
      throw new Error(`A Subject named ${id} already exists.`);
    }

    let notionCount = 0;
    const stages: Stage[] = this.pending.stages.map((stage, index) => ({
      id: `s${index + 1}`,
      title: stage.title.trim(),
      objective: stage.objective.trim(),
      notions: stage.notions.map((notion) => {
        notionCount += 1;

        return { id: `n${notionCount}`, title: notion.title.trim(), kind: notion.kind };
      }),
    }));
    await this.repo.saveSubject({ id, goal: formatGoal(this.pending.name, this.pending.goal), stages });
    this.pending = undefined;

    return id;
  }
}
