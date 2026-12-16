import { isExpanded, isNotionKind, isSingleLine, notionsOf, type Notion, type Stage } from "../core/session.js";
import { MAX_STAGE_NOTIONS, MIN_STAGE_NOTIONS } from "./new-subject.js";

/** One Path operation, as received from the tutor. Fields are checked per action in `editPath`. */
export interface PathEdit {
  readonly action: "add" | "remove" | "move" | "rename" | "renameStage";
  readonly notionId?: string | undefined;
  /** add: the Stage to add to. move: the Stage to move into (default: the Notion's own Stage). renameStage: the Stage to rename. */
  readonly stageId?: string | undefined;
  readonly title?: string | undefined;
  readonly kind?: string | undefined;
  /** 1-based place inside the Stage. */
  readonly position?: number | undefined;
}

export type PathEditResult =
  | { readonly ok: true; readonly stages: readonly Stage[]; readonly summary: string }
  | { readonly ok: false; readonly problem: string };

function fail(problem: string): PathEditResult {
  return { ok: false, problem };
}

/** Ids are never reused: past review events keep pointing at the Notion they were logged for. */
function nextId(stages: readonly Stage[]): string {
  const numbers = notionsOf(stages).map((notion) => Number(/^n(\d+)$/.exec(notion.id)?.[1] ?? 0));

  return `n${Math.max(0, ...numbers) + 1}`;
}

function clampIndex(position: number | undefined, length: number): number {
  if (position === undefined || !Number.isFinite(position)) {
    return length;
  }

  return Math.min(Math.max(Math.trunc(position) - 1, 0), length);
}

function withNotions(stage: Stage, notions: readonly Notion[]): Stage {
  return { ...stage, notions };
}

/** Removing a Notion must not leave other Notions requiring an id that no longer exists. */
function withoutRequirement(stage: Stage, removedId: string): Stage {
  return withNotions(
    stage,
    stage.notions.map((notion) => {
      if (notion.requires === undefined) {
        return notion;
      }
      const { requires, ...rest } = notion;
      const kept = requires.filter((id) => id !== removedId);

      return kept.length > 0 ? { ...rest, requires: kept } : rest;
    }),
  );
}

function notExpanded(stage: Stage): string {
  return `Stage ${stage.id} is not expanded yet: it is filled when the learner approaches it.`;
}

/** Applies one add, remove, move or rename to a Path. Pure: saving is the caller's job. */
export function editPath(stages: readonly Stage[], edit: PathEdit): PathEditResult {
  const title = edit.title?.trim() ?? "";
  const home = stages.find((stage) => stage.notions.some((notion) => notion.id === edit.notionId));
  const target = home?.notions.find((notion) => notion.id === edit.notionId);
  const destination = stages.find((stage) => stage.id === (edit.stageId ?? home?.id));

  if (!isSingleLine(title)) {
    return fail("A title must be on one line, with no control character.");
  }

  switch (edit.action) {
    case "add": {
      if (title === "" || !isNotionKind(edit.kind)) {
        return fail("Adding a Notion needs a title and a kind (concept, method or fact).");
      }
      if (destination === undefined) {
        return fail(`Adding a Notion needs an existing Stage id, got: ${edit.stageId ?? "(none)"}`);
      }
      if (!isExpanded(destination)) {
        return fail(notExpanded(destination));
      }
      const added: Notion = { id: nextId(stages), title, kind: edit.kind };
      const at = clampIndex(edit.position, destination.notions.length);
      const notions = [...destination.notions.slice(0, at), added, ...destination.notions.slice(at)];

      return {
        ok: true,
        stages: stages.map((stage) => (stage === destination ? withNotions(stage, notions) : stage)),
        summary: `add ${added.id} "${title}" to ${destination.id}`,
      };
    }
    case "remove": {
      if (target === undefined) {
        return fail(`Unknown Notion: ${edit.notionId ?? "(none)"}`);
      }

      return {
        ok: true,
        stages: stages.map((stage) =>
          withoutRequirement(
            stage.id === home?.id
              ? withNotions(
                  stage,
                  stage.notions.filter((notion) => notion !== target),
                )
              : stage,
            target.id,
          ),
        ),
        summary: `remove ${target.id} "${target.title}"`,
      };
    }
    case "move": {
      if (target === undefined) {
        return fail(`Unknown Notion: ${edit.notionId ?? "(none)"}`);
      }
      if (destination === undefined) {
        return fail(`Unknown Stage: ${edit.stageId ?? "(none)"}`);
      }
      if (!isExpanded(destination)) {
        return fail(notExpanded(destination));
      }
      const rest = destination.notions.filter((notion) => notion !== target);
      const at = clampIndex(edit.position, rest.length);
      const moved = [...rest.slice(0, at), target, ...rest.slice(at)];

      return {
        ok: true,
        stages: stages.map((stage) => {
          if (stage === destination) {
            return withNotions(stage, moved);
          }

          return stage === home
            ? withNotions(
                stage,
                stage.notions.filter((notion) => notion !== target),
              )
            : stage;
        }),
        summary: `move ${target.id} to ${destination.id} place ${at + 1}`,
      };
    }
    case "rename": {
      if (target === undefined || title === "") {
        return fail("Renaming needs an existing Notion id and a new title.");
      }

      return {
        ok: true,
        stages: stages.map((stage) =>
          withNotions(
            stage,
            stage.notions.map((notion) => (notion === target ? { ...notion, title } : notion)),
          ),
        ),
        summary: `rename ${target.id} "${title}"`,
      };
    }
    case "renameStage": {
      const stage = stages.find((candidate) => candidate.id === edit.stageId);
      if (stage === undefined || title === "") {
        return fail("Renaming a Stage needs an existing Stage id and a new title.");
      }

      return {
        ok: true,
        stages: stages.map((candidate) => (candidate === stage ? { ...candidate, title } : candidate)),
        summary: `rename stage ${stage.id} "${title}"`,
      };
    }
    default: {
      const unreachable: never = edit.action;

      return fail(`Unknown action: ${String(unreachable)}`);
    }
  }
}

/** A single repair may push a Stage past its 9 Notions by at most this many. */
export const MAX_REPAIR_OVERFLOW = 2;

export interface NotionDraft {
  readonly title: string;
  readonly kind: string;
}

/** Fills an unexpanded Stage with 5 to 9 Notions. Pure: saving is the caller's job. */
export function expandStage(stages: readonly Stage[], stageId: string, drafts: readonly NotionDraft[]): PathEditResult {
  const stage = stages.find((candidate) => candidate.id === stageId);
  if (stage === undefined) {
    return fail(`Unknown Stage: ${stageId}`);
  }
  if (isExpanded(stage)) {
    return fail(`Stage ${stage.id} is already expanded.`);
  }
  if (drafts.length < MIN_STAGE_NOTIONS || drafts.length > MAX_STAGE_NOTIONS) {
    return fail(`A Stage needs ${MIN_STAGE_NOTIONS} to ${MAX_STAGE_NOTIONS} Notions, got ${drafts.length}.`);
  }

  const first = Number(nextId(stages).slice(1));
  const notions: Notion[] = [];
  for (const [index, draft] of drafts.entries()) {
    const title = draft.title.trim();
    if (title === "" || !isSingleLine(title) || !isNotionKind(draft.kind)) {
      return fail(`Notion ${index + 1} needs a one-line title and a kind (concept, method or fact).`);
    }
    notions.push({ id: `n${first + index}`, title, kind: draft.kind });
  }

  return {
    ok: true,
    stages: stages.map((candidate) => (candidate === stage ? withNotions(candidate, notions) : candidate)),
    summary: `expand ${stage.id} with ${notions.length} Notions`,
  };
}

/** Inserts a prerequisite right before a Notion and lists it in that Notion's required ids. */
export function insertPrerequisite(
  stages: readonly Stage[],
  failedNotionId: string,
  draft: NotionDraft,
): PathEditResult {
  const home = stages.find((stage) => stage.notions.some((notion) => notion.id === failedNotionId));
  const failed = home?.notions.find((notion) => notion.id === failedNotionId);
  if (home === undefined || failed === undefined) {
    return fail(`Unknown Notion: ${failedNotionId}`);
  }
  const title = draft.title.trim();
  if (title === "" || !isSingleLine(title) || !isNotionKind(draft.kind)) {
    return fail("A prerequisite needs a one-line title and a kind (concept, method or fact).");
  }
  if (home.notions.length + 1 > MAX_STAGE_NOTIONS + MAX_REPAIR_OVERFLOW) {
    return fail(
      `Stage ${home.id} already holds ${home.notions.length} Notions: a repair may take it to ${MAX_STAGE_NOTIONS + MAX_REPAIR_OVERFLOW} at most.`,
    );
  }

  const added: Notion = { id: nextId(stages), title, kind: draft.kind };
  const at = home.notions.indexOf(failed);
  const notions = home.notions.map((notion) =>
    notion === failed ? { ...notion, requires: [...(notion.requires ?? []), added.id] } : notion,
  );
  notions.splice(at, 0, added);

  return {
    ok: true,
    stages: stages.map((stage) => (stage === home ? withNotions(stage, notions) : stage)),
    summary: `insert prerequisite ${added.id} "${title}" before ${failed.id}`,
  };
}
