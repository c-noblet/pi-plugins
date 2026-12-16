import { type ExtensionAPI, type ExtensionContext, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";

import type { Judgement, Rating } from "../core/mastery.js";
import type { PathEdit } from "../session/path-edit.js";

import { CLEAN_STREAK_TO_MOVE_ON, MAX_LOOP_QUESTIONS } from "../core/notion-loop.js";
import { NOTION_KINDS } from "../core/session.js";
import {
  MAX_INTAKE_ROUNDS,
  MAX_STAGE_NOTIONS,
  MAX_STAGES,
  MIN_STAGE_NOTIONS,
  MIN_STAGES,
  NewSubject,
} from "../session/new-subject.js";
import { PathEditing } from "../session/path-editing.js";
import { progressScreens } from "../session/progress.js";
import { MAX_HINTS, ReviewSession, type LoopResult } from "../session/review-session.js";
import { systemGit } from "../state/git.js";
import { StateRepo } from "../state/state-repo.js";
import { AnswerBox, type AnswerOutcome, type BoxHeader } from "./answer-box.js";
import {
  correctionBlock,
  FeedbackBlock,
  NOTHING,
  RATING_LABELS,
  summaryBlock,
  type ShownBlock,
} from "./feedback-block.js";
import { LessonScreen, type LessonOutcome } from "./lesson-screen.js";

const TUTOR_PROMPT = fileURLToPath(new URL("../../prompts/tutor.md", import.meta.url));
const NEW_SUBJECT_PROMPT = fileURLToPath(new URL("../../prompts/new-subject.md", import.meta.url));
const PATH_EDIT_PROMPT = fileURLToPath(new URL("../../prompts/path-edit.md", import.meta.url));
const STATE_DIR_ENV = "PI_STUDY_STATE_DIR";
const JUDGEMENTS = ["wrong", "incomplete", "correct", "precise", "ambiguous"] as const satisfies readonly (
  | Judgement
  | "ambiguous"
)[];

interface StudyDetails {
  /** What the extension shows the learner itself: the correction after a grade, the close summary. */
  readonly block?: ShownBlock;
}

const NO_CREATION = "No Subject is being created. The learner starts one with /study-new.";
const VALIDATE = "Valider";
const ADJUST = "Modifier";
const CANCEL = "Annuler";
const NO_PATH_EDIT = "The Path is not being edited. The learner starts that with /study-path.";
const NO_SESSION = "No Session is running. The learner starts one with /study.";

function stateDir(): string {
  return process.env[STATE_DIR_ENV] ?? join(homedir(), ".pi-study", "state");
}

function openRepo(): Promise<StateRepo> {
  return StateRepo.open(stateDir(), systemGit);
}

function text(content: string): { content: { type: "text"; text: string }[]; details: StudyDetails } {
  return { content: [{ type: "text", text: content }], details: {} };
}

function missingText(tool: string, field: string, value: string | undefined, what: string): string | undefined {
  if ((value?.trim() ?? "") !== "") {
    return undefined;
  }

  return `${tool} needs \`${field}\`: ${what}. Call ${tool} again with it.`;
}

function startNotices(session: ReviewSession): string[] {
  const { offline, noRemote, staleWarning, mergeWarnings } = session.start;
  const notices = [...mergeWarnings];
  if (staleWarning) {
    notices.push(
      "Données peut-être périmées : la dernière synchronisation date de plus de 12 h ou le serveur a du nouveau.",
    );
  }
  if (noRemote) {
    notices.push("Aucun serveur de synchronisation n'est configuré : les données restent sur cet appareil.");
  } else if (offline) {
    notices.push("Serveur de synchronisation injoignable : le push sera différé.");
  }

  return notices;
}

const HINT_STRENGTHS = [
  "redirect attention or name the pattern",
  "name the idea or outline the move, leaving the last step to the learner",
];

const FAILURES_BEFORE_PREREQUISITE = 2;

function describeLoop(loop: LoopResult): string {
  const failures =
    loop.failedLoops >= FAILURES_BEFORE_PREREQUISITE
      ? ` This Notion failed ${loop.failedLoops} loops in a row: you may call study_add_prerequisite before study_next.`
      : "";
  if (loop.known) {
    return "Test-out passed: the Notion is known, rated Good and recorded. Call study_next.";
  }
  if (loop.state === "running") {
    return `Loop running: clean streak ${loop.streak} of ${CLEAN_STREAK_TO_MOVE_ON}, ${loop.asked} of ${MAX_LOOP_QUESTIONS} Questions used. Ask a fresh Question.${failures}`;
  }
  const outcome = loop.fragile
    ? `Streak not reached in ${MAX_LOOP_QUESTIONS} Questions: fragile, rated ${RATING_LABELS[loop.rating]}, it comes back as a Review.`
    : `Clean streak of ${CLEAN_STREAK_TO_MOVE_ON} after ${loop.asked} Questions: rated ${RATING_LABELS[loop.rating]}.`;

  return `Loop ended. ${outcome} First review recorded.${failures} Call study_next.`;
}

function describeUnrated(purpose: "retest" | "follow-up", held: boolean): string {
  const verdict = purpose === "retest" ? (held ? "Held." : "Not held: it comes back as a Review.") : "Done.";

  return `${purpose === "retest" ? "Retest" : "Follow-up"} answered: no Rating. ${verdict} Call study_next.`;
}

interface Described {
  readonly message: string;
  readonly block?: ShownBlock;
}

const DONT_KNOW_SHOWN = "The learner does not know. Already graded; the extension showed them your Expected answer.";

async function describeOutcome(session: ReviewSession, outcome: AnswerOutcome): Promise<Described> {
  switch (outcome.kind) {
    case "stop":
      return { message: "The learner stopped. Call study_end." };
    case "answer":
      session.receiveAnswer();

      return {
        message: `Learner's answer:\n${outcome.text}\n\nExpected answer you wrote (judge against it):\n${session.expectedAnswer() ?? ""}`,
      };
    case "hint": {
      const level = session.requestHint();
      if (level === undefined) {
        return { message: "No Hint left. Call study_ask again with the same Question." };
      }

      return {
        message: `Hint ${level} of ${MAX_HINTS} (caps the Rating at Hard): give ${HINT_STRENGTHS[level - 1]}, never the answer, then call study_ask again with the Question and the Hint.`,
      };
    }
    case "dont-know": {
      session.receiveAnswer();
      const expected = session.expectedAnswer() ?? "";
      const taught = session.taughtNotion();
      if (taught !== undefined) {
        const loop = await session.gradeLoopAnswer({ ...taught, judgement: "dont-know" });
        const rating = loop.state === "ended" ? loop.rating : undefined;

        return { message: `${DONT_KNOW_SHOWN} ${describeLoop(loop)}`, block: correctionBlock(expected, rating) };
      }
      const unrated = session.openUnratedNotion();
      if (unrated !== undefined) {
        const result = session.gradeUnrated({ ...unrated, judgement: "dont-know" });

        return {
          message: `${DONT_KNOW_SHOWN} ${result ? describeUnrated(result.purpose, false) : ""}`,
          block: correctionBlock(expected),
        };
      }
      const review = session.nextReview();
      if (review === undefined) {
        return { message: "No Review is open. Call study_next." };
      }
      const rating = await session.grade({
        subjectId: review.subjectId,
        notionId: review.notion.id,
        judgement: "dont-know",
      });

      return {
        message: `${DONT_KNOW_SHOWN} Recorded as ${RATING_LABELS[rating]}. Call study_next.`,
        block: correctionBlock(expected, rating),
      };
    }
    default: {
      const unreachable: never = outcome;
      return unreachable;
    }
  }
}

function toEdit(params: {
  action: PathEdit["action"];
  notionId?: string;
  stageId?: string;
  title?: string;
  kind?: string;
  position?: number;
}): PathEdit {
  return {
    action: params.action,
    notionId: params.notionId,
    stageId: params.stageId,
    title: params.title,
    kind: params.kind,
    position: params.position,
  };
}

function boxHeader(session: ReviewSession | undefined): BoxHeader | undefined {
  const topic = session?.currentTopic();

  return topic && { kind: topic.kind, subject: topic.subjectId, title: topic.title };
}

export default function piStudy(pi: ExtensionAPI): void {
  let session: ReviewSession | undefined;
  let creation: NewSubject | undefined;
  let pathEditing = false;

  async function askLearner(ctx: ExtensionContext, question: string): Promise<AnswerOutcome> {
    return ctx.ui.custom<AnswerOutcome>(
      (tui, theme, _keybindings, done) =>
        new AnswerBox(
          tui,
          {
            borderColor: (s) => theme.fg("accent", s),
            selectList: {
              selectedPrefix: (t) => theme.fg("accent", t),
              selectedText: (t) => theme.fg("accent", t),
              description: (t) => theme.fg("muted", t),
              scrollInfo: (t) => theme.fg("dim", t),
              noMatch: (t) => theme.fg("warning", t),
            },
          },
          theme,
          getMarkdownTheme(),
          question,
          {
            hintsLeft: session?.hintsLeft() ?? 0,
            header: boxHeader(session),
          },
          done,
        ),
    );
  }

  async function showLesson(ctx: ExtensionContext, header: BoxHeader, lesson: string): Promise<LessonOutcome> {
    return ctx.ui.custom<LessonOutcome>(
      (tui, theme, _keybindings, done) => new LessonScreen(tui, theme, getMarkdownTheme(), header, lesson, done),
    );
  }

  pi.registerCommand("study", {
    description: "Commencer une Session de révisions",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/study demande l'interface interactive", "error");
        return;
      }

      pathEditing = false;
      const repo = await openRepo();
      session = await ReviewSession.begin(repo, {
        now: () => new Date(),
        deviceId: hostname(),
        newId: randomUUID,
      });
      for (const notice of startNotices(session)) {
        ctx.ui.notify(notice, notice.startsWith("Aucun serveur") ? "info" : "warning");
      }

      if (session.dueCount() === 0 && !(await session.canTeach())) {
        ctx.ui.notify("Aucune révision à faire pour le moment.", "info");
        await session.end();
        session = undefined;
        return;
      }

      pi.sendUserMessage(await readFile(TUTOR_PROMPT, "utf8"));
    },
  });

  pi.registerCommand("study-new", {
    description: "Créer un Sujet : Intake puis Parcours",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/study-new demande l'interface interactive", "error");
        return;
      }

      pathEditing = false;
      creation = new NewSubject(await openRepo());
      pi.sendUserMessage(await readFile(NEW_SUBJECT_PROMPT, "utf8"));
    },
  });

  pi.registerCommand("study-progress", {
    description: "Voir la progression de chaque Sujet",
    handler: async (_args, ctx) => {
      const screens = await progressScreens(await openRepo(), new Date());
      if (screens.length === 0) {
        ctx.ui.notify("Aucun Sujet. Crée-en un avec /study-new.", "info");
        return;
      }

      ctx.ui.notify(screens.join("\n\n"), "info");
    },
  });

  pi.registerCommand("study-path", {
    description: "Modifier le Parcours d'un Sujet (ajouter, retirer, déplacer, renommer)",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/study-path demande l'interface interactive", "error");
        return;
      }

      pathEditing = true;
      pi.sendUserMessage(await readFile(PATH_EDIT_PROMPT, "utf8"));
    },
  });

  pi.registerTool({
    name: "study_path_show",
    label: "Show Path",
    description: "List the Subjects, their Stages and the Notions of each Stage, with ids, kinds and order.",
    parameters: Type.Object({}),
    async execute() {
      if (!pathEditing) {
        return text(NO_PATH_EDIT);
      }
      const listing = await new PathEditing(await openRepo()).show();

      return text(listing === "" ? "No Subject yet." : listing);
    },
  });

  pi.registerTool({
    name: "study_path_edit",
    label: "Edit Path",
    description:
      "Change a Subject's Path (a Notion or a Stage title) with one operation, saved and committed. Removing a Notion keeps its review history.",
    parameters: Type.Object({
      subjectId: Type.String(),
      action: Type.Union([
        Type.Literal("add"),
        Type.Literal("remove"),
        Type.Literal("move"),
        Type.Literal("rename"),
        Type.Literal("renameStage"),
      ]),
      notionId: Type.Optional(Type.String({ description: "remove, move, rename: the Notion id" })),
      stageId: Type.Optional(
        Type.String({
          description:
            "add: the Stage to add to. move: the Stage to move into (default: its own). renameStage: the Stage id",
        }),
      ),
      title: Type.Optional(Type.String({ description: "add, rename, renameStage: the title" })),
      kind: Type.Optional(Type.String({ description: `add: ${NOTION_KINDS.join(", ")}` })),
      position: Type.Optional(
        Type.Number({ description: "add, move: 1-based place inside the Stage (add defaults to the end)" }),
      ),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (!pathEditing) {
        return text(NO_PATH_EDIT);
      }

      return text(await new PathEditing(await openRepo()).edit(params.subjectId, toEdit(params)));
    },
  });

  pi.registerTool({
    name: "study_intake_ask",
    label: "Intake question",
    description: `Ask the learner one Intake round (one or two short questions in one message) and return their reply. At most ${MAX_INTAKE_ROUNDS} rounds.`,
    parameters: Type.Object({ question: Type.String({ description: "The round, in the learner's language" }) }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (creation === undefined) {
        return text(NO_CREATION);
      }
      if (!creation.startRound()) {
        return text("The Intake is over: call study_propose_path with what you know.");
      }

      const reply = await ctx.ui.editor(params.question);

      return text(
        reply === undefined || reply.trim() === ""
          ? "The learner gave no answer. Propose a Path from what you know."
          : `Learner's reply:\n${reply}`,
      );
    },
  });

  pi.registerTool({
    name: "study_propose_path",
    label: "Propose Path",
    description: `Show a Goal and a Path of ${MIN_STAGES} to ${MAX_STAGES} Stages to the learner, each with a one-sentence objective. An expanded Stage holds ${MIN_STAGE_NOTIONS} to ${MAX_STAGE_NOTIONS} Notions; a Stage left for later holds none. If they validate it, the Subject is saved. Otherwise their requested changes come back: adjust and call again.`,
    parameters: Type.Object({
      name: Type.String({ description: "Short Subject name" }),
      ability: Type.String({ description: "What the learner wants to be able to do" }),
      start: Type.String({ description: "Where they start from" }),
      success: Type.String({ description: "How they will know they got there" }),
      stages: Type.Array(
        Type.Object({
          title: Type.String(),
          objective: Type.String({ description: "One sentence: what the learner can do once the Stage is done" }),
          notions: Type.Array(
            Type.Object({
              title: Type.String(),
              kind: Type.Union(NOTION_KINDS.map((value) => Type.Literal(value))),
            }),
          ),
        }),
      ),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (creation === undefined) {
        return text(NO_CREATION);
      }

      const check = creation.propose({
        name: params.name,
        goal: { ability: params.ability, start: params.start, success: params.success },
        stages: params.stages,
      });
      if (!check.ok) {
        return text(`The Path is not valid: ${check.problems.join(" ")} Fix it and call again.`);
      }

      const listing = params.stages
        .flatMap((stage, index) => [
          `${index + 1}. ${stage.title}: ${stage.objective}`,
          ...stage.notions.map((notion) => `   - ${notion.title} (${notion.kind})`),
        ])
        .join("\n");
      const choice = await ctx.ui.select(`${params.name}\nObjectif : ${params.ability}\n\n${listing}`, [
        VALIDATE,
        ADJUST,
        CANCEL,
      ]);
      if (choice === VALIDATE) {
        const id = await creation.save();
        creation = undefined;

        return text(`Saved as Subject ${id}. Tell the learner /study starts it.`);
      }
      if (choice === ADJUST) {
        const change = await ctx.ui.editor("Que faut-il changer dans le Parcours ?");

        return text(`The learner wants changes:\n${change ?? "(none given)"}\nAdjust and call again.`);
      }
      creation = undefined;

      return text("The learner cancelled. Nothing saved. Stop.");
    },
  });

  pi.registerTool({
    name: "study_verify_target",
    label: "Notion to verify",
    description: "Return the next Notion to teach, for a web check. Call once, first.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute() {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      const target = await session.notionToVerify();

      return text(
        target === undefined
          ? "Nothing to verify."
          : `notionId: ${target.notion.id}\ntitle: ${target.notion.title}\nkind: ${target.notion.kind}`,
      );
    },
  });

  pi.registerTool({
    name: "study_web_check",
    label: "Web check result",
    description:
      "Record the web check of the next Notion: verified, unavailable (a web call failed; message in error) or no-tool.",
    parameters: Type.Object({
      notionId: Type.String(),
      result: Type.Union([Type.Literal("verified"), Type.Literal("unavailable"), Type.Literal("no-tool")]),
      error: Type.Optional(Type.String()),
    }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      session.recordWebCheck(params.notionId, params.result, params.error);

      return text("Noted.");
    },
  });

  pi.registerTool({
    name: "study_next",
    label: "Next step",
    description:
      "Return the next step of the Session: review, teach, expand-stage, retest, follow-up or nothing left. Call it after every step.",
    parameters: Type.Object({}),
    executionMode: "sequential",
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      if (session === undefined) {
        return text(NO_SESSION);
      }

      const offer = await session.nextStep((choices) => ctx.ui.select("Quel Sujet ?", [...choices]));
      switch (offer.status) {
        case "review": {
          const misconception =
            offer.review.misconception === undefined ? "" : `\nmisconception: ${offer.review.misconception}`;

          return text(
            `review: ask one fresh Question on this Notion (a cue different from last time, aimed at the misconception line when shown) with study_ask and its Expected answer, then study_grade.\nsubjectId: ${offer.review.subjectId}\nnotionId: ${offer.review.notion.id}\ntitle: ${offer.review.notion.title}${misconception}`,
          );
        }
        case "retest":
        case "follow-up": {
          const aim = offer.misconception === undefined ? "" : `\nmisconception: ${offer.misconception}`;
          const what =
            offer.status === "retest"
              ? "Retest: this Notion was missed earlier"
              : "Follow-up: this Notion was just failed";

          return text(
            `${what}. Ask one fresh Question with study_ask and its Expected answer, then study_grade. No Rating.\nsubjectId: ${offer.subjectId}\nnotionId: ${offer.notion.id}\ntitle: ${offer.notion.title}\nkind: ${offer.notion.kind}${aim}`,
          );
        }
        case "nothing-left": {
          const why = { "no-web": "Vérification web impossible", "nothing-to-teach": "Plus rien à apprendre" }[
            offer.reason
          ];
          ctx.ui.notify(`${why} : plus rien à faire dans cette Session.`, "info");

          return text(`Nothing left (${offer.reason}). Tell the learner in one line, then call study_end.`);
        }
        case "expand-stage":
          return text(
            `Expand: Stage ${offer.stageId} "${offer.stageTitle}" (${offer.objective}) in ${offer.subjectId} has no Notions. Call study_expand_stage with ${MIN_STAGE_NOTIONS} to ${MAX_STAGE_NOTIONS} Notions built on what the learner has shown, each sized for about 120 words plus one example, then call study_next. The learner hears nothing of it.`,
          );
        case "teach":
          return text(
            `subjectId: ${offer.subjectId}\nnotionId: ${offer.notion.id}\ntitle: ${offer.notion.title}\nkind: ${offer.kind}\nweb check: ${offer.webCheck}\n${
              offer.testOut
                ? "test-out: yes. Ask one Question with study_ask and its Expected answer, then study_grade. A clean right answer marks the Notion known: call study_next. Otherwise call study_teach, then run the loop; the Test-out answer counts as the first, non-clean one."
                : "test-out: no. Call study_teach, then run the loop."
            }`,
          );
        default: {
          const unreachable: never = offer;
          return unreachable;
        }
      }
    },
  });

  const notionDrafts = Type.Object({
    title: Type.String(),
    kind: Type.String({ description: NOTION_KINDS.join(", ") }),
  });

  pi.registerTool({
    name: "study_expand_stage",
    label: "Expand Stage",
    description: `Fill the Stage study_next named with ${MIN_STAGE_NOTIONS} to ${MAX_STAGE_NOTIONS} Notions. Saved at once.`,
    parameters: Type.Object({ subjectId: Type.String(), stageId: Type.String(), notions: Type.Array(notionDrafts) }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (session === undefined) {
        return text(NO_SESSION);
      }

      return text(await session.expandStage(params.subjectId, params.stageId, params.notions));
    },
  });

  pi.registerTool({
    name: "study_add_prerequisite",
    label: "Add prerequisite",
    description: "After two failed loops, insert a prerequisite Notion right before the failed one. Saved at once.",
    parameters: Type.Object({ subjectId: Type.String(), failedNotionId: Type.String(), prerequisite: notionDrafts }),
    executionMode: "sequential",
    async execute(_id, params) {
      if (session === undefined) {
        return text(NO_SESSION);
      }

      return text(await session.insertPrerequisite(params.subjectId, params.failedNotionId, params.prerequisite));
    },
  });

  pi.registerTool({
    name: "study_teach",
    label: "Teach",
    description:
      "Show the lesson of the new Notion on its own screen until the learner moves on. Call it once per Notion, before study_ask. Returns shown or stopped.",
    parameters: Type.Object({
      subjectId: Type.String(),
      notionId: Type.String(),
      lesson: Type.String({ description: "The lesson in French, Markdown" }),
    }),
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      const refusal = session.recordLesson(params.subjectId, params.notionId);
      const header = boxHeader(session);
      if (refusal !== undefined || header === undefined) {
        return text(refusal ?? "No new Notion is being taught: call study_next first.");
      }

      const outcome = await showLesson(ctx, header, params.lesson);

      return text(outcome.kind === "next" ? "shown. Call study_ask." : "stopped. Call study_end.");
    },
  });

  const askParameters = Type.Object({
    question: Type.String({ description: "The Question, in French, Markdown" }),
    expectedAnswer: Type.String({
      description:
        'Your Expected answer in French, two lines at most, written before asking; shown to the learner only after "Je ne sais pas"',
    }),
  });

  pi.registerTool<typeof askParameters, StudyDetails>({
    name: "study_ask",
    label: "Ask",
    description:
      "Show a Question in the answer box; returns the typed answer with your Expected answer. Call it once per Question.",
    parameters: askParameters,
    executionMode: "sequential",
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      const refusal = session.askRefusal();
      if (refusal !== undefined) {
        return text(refusal);
      }

      const missing = session.openQuestion(params.expectedAnswer);
      if (missing !== undefined) {
        return text(missing);
      }

      const outcome = await askLearner(ctx, params.question);
      const described = await describeOutcome(session, outcome);
      const details: StudyDetails = described.block === undefined ? {} : { block: described.block };

      return { content: [{ type: "text", text: described.message }], details };
    },
    renderResult(result, _options, theme) {
      const block = result.details?.block;
      if (block !== undefined) {
        return new FeedbackBlock(theme, getMarkdownTheme(), block);
      }
      const message = result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

      return new Text(theme.fg("muted", message), 0, 0);
    },
  });

  pi.registerTool({
    name: "study_grade",
    label: "Grade",
    description:
      "Record the judgement of the learner's answer and show them your feedback in a Correction block. ambiguous (flawed or unanswerable Question) records nothing. Returns the loop status or the Rating.",
    parameters: Type.Object({
      subjectId: Type.String(),
      notionId: Type.String(),
      judgement: Type.Union(JUDGEMENTS.map((value) => Type.Literal(value))),
      feedback: Type.String({
        description:
          "What the learner reads, in French, Markdown, short: the Rating in words, what was right and what is missing, the right answer in two lines at most, the repair after a miss. When ambiguous: say a fresh Question follows",
      }),
      misconception: Type.Optional(
        Type.String({ description: "One line naming the learner's wrong idea, when a repair was needed" }),
      ),
    }),
    executionMode: "sequential",
    renderShell: "self",
    async execute(_id, params) {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      const missing = missingText(
        "study_grade",
        "feedback",
        params.feedback,
        "the French text the learner reads: Rating in words, what was right or missing, the right answer, the repair",
      );
      if (missing !== undefined) {
        return text(missing);
      }
      const shownWith = (message: string, rating?: Rating) => ({
        content: [{ type: "text" as const, text: message }],
        details: { block: correctionBlock(params.feedback.trim(), rating) },
      });

      if (session.isUnrated(params.subjectId, params.notionId)) {
        const result = session.gradeUnrated({
          subjectId: params.subjectId,
          notionId: params.notionId,
          judgement: params.judgement,
        });
        if (result === undefined) {
          return shownWith("Ambiguous: nothing recorded. Ask a fresh Question on the same Notion.");
        }

        return shownWith(`Judged. ${describeUnrated(result.purpose, result.held)}`);
      }

      if (session.isTaught(params.subjectId, params.notionId)) {
        const loop = await session.gradeLoopAnswer({
          subjectId: params.subjectId,
          notionId: params.notionId,
          judgement: params.judgement,
          misconception: params.misconception,
        });
        if (params.judgement === "ambiguous") {
          return shownWith("Ambiguous: not counted. Ask a fresh Question on the same Notion.");
        }

        return shownWith(`Judged. ${describeLoop(loop)}`, loop.state === "ended" ? loop.rating : undefined);
      }

      const rating = await session.grade({
        subjectId: params.subjectId,
        notionId: params.notionId,
        judgement: params.judgement,
        misconception: params.misconception,
      });
      if (rating === undefined) {
        return shownWith("Ambiguous: nothing recorded. Ask a fresh Question on the same Notion.");
      }

      return shownWith(`Recorded. Rating: ${RATING_LABELS[rating]}. Call study_next.`, rating);
    },
    renderCall: () => NOTHING,
    renderResult(result, _options, theme) {
      const block = result.details?.block;

      return block === undefined ? NOTHING : new FeedbackBlock(theme, getMarkdownTheme(), block);
    },
  });

  pi.registerTool({
    name: "study_end",
    label: "End session",
    description:
      "End the Session, push the state and show the learner your summary in a Bilan block. Returns the facts for it; pending Retests are dropped.",
    parameters: Type.Object({
      summary: Type.String({ description: "Two lines in French: what was learned, then the next Notion." }),
    }),
    executionMode: "sequential",
    renderShell: "self",
    async execute(_id, params) {
      if (session === undefined) {
        return text(NO_SESSION);
      }
      const missing = missingText(
        "study_end",
        "summary",
        params.summary,
        "two French lines for the learner: what was learned, then the next Notion",
      );
      if (missing !== undefined) {
        return text(missing);
      }

      const facts = await session.closeFacts();
      const pushed = await session.end();
      session = undefined;

      const sync =
        pushed.status === "pushed"
          ? "State pushed."
          : pushed.reason === "no-remote"
            ? "No remote is configured: the state stays on this device."
            : "Server unreachable: push deferred to a later Session.";
      const list = (titles: readonly string[]) => (titles.length === 0 ? "none" : titles.join("; "));

      return {
        content: [
          {
            type: "text",
            text: `${sync}\nClose facts:\nlearned: ${list(facts.learned)}\nstill fragile: ${list(facts.stillFragile)}\nnext Notion: ${facts.nextNotion ?? "none"}`,
          },
        ],
        details: { block: summaryBlock(params.summary.trim()) },
      };
    },
    renderCall: () => NOTHING,
    renderResult(result, _options, theme) {
      const block = result.details?.block;

      return block === undefined ? NOTHING : new FeedbackBlock(theme, getMarkdownTheme(), block);
    },
  });
}
