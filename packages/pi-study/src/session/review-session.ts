import type { PushResult, StateRepo } from "../state/state-repo.js";

import { cleanMisconception, ratingFor, type Judgement, type Rating, type ReviewEvent } from "../core/mastery.js";
import { isClean, loopStatus, type LoopAnswer, type LoopStatus } from "../core/notion-loop.js";
import {
  chooseSubject,
  dueReviews,
  lastUsedSubjectId,
  nextNotion,
  stageToExpand,
  type DueReview,
  type Notion,
  type NotionKind,
  type Stage,
} from "../core/session.js";
import { expandStage, insertPrerequisite, type NotionDraft, type PathEditResult } from "./path-edit.js";

/** Due Reviews asked before the first new Notion. */
export const WARMUP_REVIEWS = 2;

/** More Due Reviews than this at the start: only Reviews run until FLOOD_FLOOR remain. */
export const FLOOD_THRESHOLD = 6;
export const FLOOD_FLOOR = 3;

/** Due Reviews asked after each new Notion, when that many are due. */
export const REVIEWS_AFTER_NOTION = 2;

/** A queued Retest becomes eligible after one other Notion loop, or this many other graded Questions. */
export const RETEST_AFTER_QUESTIONS = 3;

/** Known or Good Notions in a row after which the next Notion opens with a Test-out. */
export const KNOWN_STREAK_FOR_TEST_OUT = 3;

/** A Question gets at most this many Hints. */
export const MAX_HINTS = 2;

export interface SessionOptions {
  readonly now: () => Date;
  readonly deviceId: string;
  readonly newId: () => string;
}

export interface SessionStart {
  /** No pull succeeded: the Session runs on local state only. */
  readonly offline: boolean;
  /** No remote is configured at all, as opposed to a server that did not answer. */
  readonly noRemote: boolean;
  readonly staleWarning: boolean;
  /** Path conflicts settled during the pull. */
  readonly mergeWarnings: readonly string[];
}

export interface GradedAnswer {
  readonly subjectId: string;
  readonly notionId: string;
  /** `ambiguous` flags a bad Question: no Rating, no event, the Question stays open. */
  readonly judgement: Judgement | "ambiguous";
  /** One line naming the wrong idea, when a repair was needed. Saved with the event. */
  readonly misconception?: string;
}

/** Where a Notion's loop stands after a graded answer, with how many Again ratings in a row it has (so the tutor can tell when a prerequisite is due). */
export type LoopResult = LoopStatus & {
  readonly failedLoops: number;
  /** True when a clean right Test-out marked the Notion known: one Good event, no lesson. */
  readonly known?: true;
};

/** What the web check of the next Notion found. "unavailable" means a web call failed on the network. */
export type WebCheck = "unknown" | "verified" | "unavailable";

/** The next step of the Session: one call, one answer. */
export type NextStep =
  | { readonly status: "review"; readonly review: DueReview }
  | ({ readonly status: "retest" | "follow-up" } & Omit<UnratedQuestion, "purpose">)
  | Exclude<TeachingOffer, { readonly status: "stay-in-reviews" }>
  | { readonly status: "nothing-left"; readonly reason: "no-web" | "nothing-to-teach" };

/** A Question that gives no Rating and writes no event: a Retest before the close, or the follow-up to a failed Review. */
export interface UnratedQuestion {
  readonly purpose: "retest" | "follow-up";
  readonly subjectId: string;
  readonly notion: Notion;
  readonly misconception?: string;
}

/** What the close reports so the tutor can write its two lines. */
export interface CloseFacts {
  /** Titles of Notions this Session ended solid enough to move on from, in order. */
  readonly learned: readonly string[];
  /** Titles of Notions that ended fragile and were not held at the Retest (they come back as Reviews). */
  readonly stillFragile: readonly string[];
  /** Title of the next Notion to teach, if there is one. */
  readonly nextNotion?: string;
}

/** Picks a Subject among the choices, last used first. Asked only when a new Notion is about to be offered. */
export type SubjectPicker = (choices: readonly string[]) => Promise<string | undefined>;

export type TeachingOffer =
  | {
      readonly status: "teach";
      readonly subjectId: string;
      readonly notion: Notion;
      readonly kind: NotionKind;
      readonly webCheck: WebCheck;
      readonly testOut: boolean;
    }
  | {
      readonly status: "expand-stage";
      readonly subjectId: string;
      readonly stageId: string;
      readonly stageTitle: string;
      readonly objective: string;
    }
  | { readonly status: "stay-in-reviews"; readonly reason: "no-web" | "nothing-to-teach" };

/** A sync that throws (a merge that cannot be settled, for instance) becomes a warning: the Session runs on local state. */
async function pullOrWarn(
  repo: StateRepo,
  now: Date,
): Promise<Pick<SessionStart, "offline" | "noRemote" | "mergeWarnings">> {
  try {
    const pulled = await repo.pull(now);

    return {
      offline: pulled.status === "offline" && pulled.reason === "unreachable",
      noRemote: pulled.status === "offline" && pulled.reason === "no-remote",
      mergeWarnings: pulled.status === "pulled" ? pulled.warnings : [],
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    return {
      offline: true,
      noRemote: false,
      mergeWarnings: [`La synchronisation a échoué, la Session utilise les données locales : ${reason}`],
    };
  }
}

function misconceptionField(raw: string | undefined): { misconception?: string } {
  const misconception = cleanMisconception(raw);

  return misconception === undefined ? {} : { misconception };
}

/**
 * One sitting of Due Reviews. Pulls on start, commits each graded answer at once,
 * pushes on end.
 */
export class ReviewSession {
  private readonly queue: DueReview[];
  /** Reviews still owed before the next new Notion. */
  private reviewsBeforeNotion = WARMUP_REVIEWS;
  /** Many Reviews were due at the start: Reviews only until FLOOD_FLOOR remain. */
  private flooded: boolean;
  private lastStageId: string | undefined;
  /** The Review handed out and not graded yet. */
  private chosen: DueReview | undefined;
  private hintCount = 0;
  private teaching:
    | {
        readonly subjectId: string;
        readonly notion: Notion;
        lessonShown: boolean;
        readonly testOut: boolean;
        readonly answers: LoopAnswer[];
        misconception?: string;
      }
    | undefined;
  /** Known or Good Notions in a row in this Session, and whether the last Notion was marked known. */
  private cleanNotions = 0;
  private lastKnown = false;
  private webChecks = new Map<string, WebCheck>();
  /** The Question the learner has just answered: the only one `grade` accepts. */
  private answered: { readonly subjectId: string; readonly notionId: string } | undefined;
  /** The tutor's Expected answer to the open Question. Memory only: never written to the State repo. */
  private expected: string | undefined;
  /** Unrated Questions still to ask: follow-ups come right away, Retests when nothing else is left. */
  private followUps: UnratedQuestion[] = [];
  private retests: { readonly question: UnratedQuestion; readonly loopsAt: number; readonly questionsAt: number }[] =
    [];
  /** Notion loops finished and Questions graded so far: how a Retest knows enough has happened since its miss. */
  private loopsDone = 0;
  private questionsDone = 0;
  /** The unrated Question handed out and not graded yet. */
  private unrated: UnratedQuestion | undefined;
  private readonly learned: string[] = [];
  private readonly fragile = new Map<string, string>();

  private constructor(
    private readonly repo: StateRepo,
    private readonly options: SessionOptions,
    queue: DueReview[],
    readonly start: SessionStart,
  ) {
    this.queue = queue;
    this.flooded = queue.length > FLOOD_THRESHOLD;
  }

  static async begin(repo: StateRepo, options: SessionOptions): Promise<ReviewSession> {
    const pulled = await pullOrWarn(repo, options.now());
    const staleWarning = !pulled.noRemote && (await repo.isStale(options.now()));
    const start: SessionStart = { ...pulled, staleWarning };
    const subjects = await repo.loadSubjects();

    return new ReviewSession(repo, options, dueReviews(subjects, options.now()), start);
  }

  /** The Review handed out by `nextStep` and not graded yet. */
  nextReview(): DueReview | undefined {
    return this.chosen;
  }

  /** Due Reviews not asked yet, the open one included. */
  dueCount(): number {
    return this.queue.length;
  }

  /** Subject ids with the last used one first: the default, one tap, for a new Notion. */
  async subjectChoices(): Promise<string[]> {
    const subjects = await this.repo.loadSubjects();
    const first = chooseSubject(subjects, lastUsedSubjectId(subjects));

    return [...(first ? [first.id] : []), ...subjects.filter((s) => s.id !== first?.id).map((s) => s.id)];
  }

  /** The Notion the web check should look at while Reviews run, in the default Subject. */
  async notionToVerify(): Promise<{ subjectId: string; notion: Notion } | undefined> {
    const subjects = await this.repo.loadSubjects();
    const subject = chooseSubject(subjects, lastUsedSubjectId(subjects));
    const notion = subject === undefined ? undefined : nextNotion(subject);

    return subject && notion ? { subjectId: subject.id, notion } : undefined;
  }

  /** Records the outcome of the web check of a Notion (looked up in the background during Reviews). */
  recordWebCheck(notionId: string, result: WebCheck | "no-tool", error?: string): void {
    const failed = result === "unavailable" && (error?.trim() ?? "") !== "";
    this.webChecks.set(notionId, result === "verified" ? "verified" : failed ? "unavailable" : "unknown");
  }

  /** True when a new Notion could be taught: something left on some Path. */
  async canTeach(): Promise<boolean> {
    return (await this.notionToVerify()) !== undefined;
  }

  /**
   * The next step, Review, new Notion or expansion, until nothing is left. The Session never ends by itself.
   *   warm-up: up to 2 Reviews -> Notion -> up to 2 Reviews -> Notion -> ...
   *   flooded start (more than 6 due): Reviews only until 3 remain
   * Without a web check (offline) no Notion is offered: Reviews only.
   */
  async nextStep(pickSubject?: SubjectPicker): Promise<NextStep> {
    if (this.unrated !== undefined) {
      return this.unratedStep(this.unrated);
    }
    if (this.chosen !== undefined && this.queue.includes(this.chosen)) {
      return { status: "review", review: this.chosen };
    }
    const followUp = this.followUps.shift();
    if (followUp !== undefined) {
      return this.unratedStep(followUp);
    }
    const eligible = this.retests.findIndex(
      (item) => this.loopsDone > item.loopsAt || this.questionsDone - item.questionsAt >= RETEST_AFTER_QUESTIONS,
    );
    if (eligible >= 0) {
      const [item] = this.retests.splice(eligible, 1);
      if (item !== undefined) {
        return this.unratedStep(item.question);
      }
    }
    this.flooded = this.flooded && this.queue.length > FLOOD_FLOOR;
    if (this.queue.length > 0 && (this.flooded || this.reviewsBeforeNotion > 0)) {
      return this.startReview();
    }

    const offer = await this.offerNew(pickSubject);
    if (offer.status !== "stay-in-reviews") {
      return offer;
    }

    if (this.queue.length > 0) {
      return this.startReview();
    }
    const retest = this.retests.shift();

    return retest === undefined ? { status: "nothing-left", reason: offer.reason } : this.unratedStep(retest.question);
  }

  private unratedStep(question: UnratedQuestion): NextStep {
    this.unrated = question;
    const { purpose, ...rest } = question;

    return { status: purpose, ...rest };
  }

  /** Queues the Notion of a loop for a Retest when it ended Hard or Again, or needed a Hint. */
  private queueRetest(
    subjectId: string,
    notion: Notion,
    rating: Rating,
    hints: number,
    misconception: string | undefined,
  ): void {
    if (rating === "good" && hints === 0) {
      return;
    }
    const question: UnratedQuestion = {
      purpose: "retest",
      subjectId,
      notion,
      ...(misconception === undefined ? {} : { misconception }),
    };
    this.retests.push({ question, loopsAt: this.loopsDone, questionsAt: this.questionsDone });
  }

  /** Hands out a Due Review, from another Stage than the Notion just taught when possible, and puts it at the head of the queue. */
  private startReview(): NextStep {
    const index = Math.max(
      0,
      this.queue.findIndex((review) => review.stageId !== this.lastStageId),
    );
    const [review] = this.queue.splice(index, 1);
    if (review === undefined) {
      return { status: "nothing-left", reason: "nothing-to-teach" };
    }
    this.queue.unshift(review);
    this.chosen = review;
    this.reviewsBeforeNotion = Math.max(0, this.reviewsBeforeNotion - 1);

    return { status: "review", review };
  }

  private async offerNew(pickSubject: SubjectPicker | undefined): Promise<TeachingOffer> {
    const subjects = await this.repo.loadSubjects();
    const choices = await this.subjectChoices();
    const subjectId = choices.length > 1 && pickSubject !== undefined ? await pickSubject(choices) : undefined;
    const subject = subjects.find((s) => s.id === subjectId) ?? chooseSubject(subjects, lastUsedSubjectId(subjects));
    const notion = subject === undefined ? undefined : nextNotion(subject);
    if (subject === undefined || notion === undefined) {
      return { status: "stay-in-reviews", reason: "nothing-to-teach" };
    }
    const toExpand = stageToExpand(subject);
    if (toExpand !== undefined) {
      return {
        status: "expand-stage",
        subjectId: subject.id,
        stageId: toExpand.id,
        stageTitle: toExpand.title,
        objective: toExpand.objective,
      };
    }
    const webCheck = this.webChecks.get(notion.id) ?? "unknown";
    if (webCheck === "unavailable") {
      return { status: "stay-in-reviews", reason: "no-web" };
    }
    const firstOfStage = subject.stages.some((stage) => stage.notions[0]?.id === notion.id);
    const testOut = firstOfStage || this.lastKnown || this.cleanNotions >= KNOWN_STREAK_FOR_TEST_OUT;
    this.teaching = { subjectId: subject.id, notion, lessonShown: false, testOut, answers: [] };
    this.lastStageId = subject.stages.find((stage) =>
      stage.notions.some((candidate) => candidate.id === notion.id),
    )?.id;

    return { status: "teach", subjectId: subject.id, notion, kind: notion.kind, webCheck, testOut };
  }

  /** Fills an unexpanded Stage and commits it, with no learner confirmation. Returns the outcome in one line. */
  async expandStage(subjectId: string, stageId: string, drafts: readonly NotionDraft[]): Promise<string> {
    return this.growPath(subjectId, (stages) => expandStage(stages, stageId, drafts));
  }

  /** Inserts a prerequisite before a failed Notion and commits it. Returns the outcome in one line. */
  async insertPrerequisite(subjectId: string, failedNotionId: string, draft: NotionDraft): Promise<string> {
    return this.growPath(subjectId, (stages) => insertPrerequisite(stages, failedNotionId, draft));
  }

  private async growPath(subjectId: string, change: (stages: readonly Stage[]) => PathEditResult): Promise<string> {
    const subject = (await this.repo.loadSubjects()).find((s) => s.id === subjectId);
    if (subject === undefined) {
      return `Unknown Subject: ${subjectId}`;
    }
    const changed = change(subject.stages);
    if (!changed.ok) {
      return changed.problem;
    }
    await this.repo.savePath(subject.id, changed.stages, changed.summary);

    return `Saved: ${changed.summary}.`;
  }

  /** Why the Question of a new Notion cannot be asked yet, or undefined when it can (Reviews never need a lesson). */
  askRefusal(): string | undefined {
    if (
      this.chosen !== undefined ||
      this.unrated !== undefined ||
      this.teaching === undefined ||
      this.teaching.lessonShown ||
      this.inTestOut()
    ) {
      return undefined;
    }

    return `${this.teaching.notion.id} is a new Notion and its lesson was not shown yet. Call study_teach first with subjectId ${this.teaching.subjectId}, notionId ${this.teaching.notion.id} and the lesson, then ask the Question.`;
  }

  /** True while the Test-out Question of the taught Notion may be asked or is open: no lesson shown, no graded answer yet. */
  private inTestOut(): boolean {
    return (
      this.teaching !== undefined &&
      this.teaching.testOut &&
      !this.teaching.lessonShown &&
      this.teaching.answers.length === 0
    );
  }

  /**
   * Opens a Question with the tutor's Expected answer, replacing the previous one.
   * Returns why it is refused, or undefined when the Question can be shown.
   */
  openQuestion(expectedAnswer: string): string | undefined {
    if (expectedAnswer.trim() === "") {
      return "A Question needs the Expected answer: write it down first, then call study_ask again with expectedAnswer.";
    }
    this.expected = expectedAnswer.trim();

    return undefined;
  }

  /** The Expected answer of the open Question, returned to the tutor with the learner's answer. */
  expectedAnswer(): string | undefined {
    return this.expected;
  }

  /** Notes that the lesson of the taught Notion was shown. Returns why it cannot be, or undefined when recorded. */
  recordLesson(subjectId: string, notionId: string): string | undefined {
    if (this.teaching === undefined) {
      return "No new Notion is being taught: call study_next first.";
    }
    if (this.teaching.subjectId !== subjectId || this.teaching.notion.id !== notionId) {
      return `The Notion being taught is ${this.teaching.notion.id} in ${this.teaching.subjectId}, not ${notionId} in ${subjectId}.`;
    }
    this.teaching.lessonShown = true;

    return undefined;
  }

  /** The learner has just typed an answer to the open Question (the Review at the head of the queue, or the taught Notion). */
  receiveAnswer(): void {
    const review = this.chosen;
    if (this.unrated !== undefined) {
      this.answered = { subjectId: this.unrated.subjectId, notionId: this.unrated.notion.id };
    } else if (review !== undefined) {
      this.answered = { subjectId: review.subjectId, notionId: review.notion.id };
    } else if (this.teaching !== undefined) {
      this.answered = { subjectId: this.teaching.subjectId, notionId: this.teaching.notion.id };
    }
  }

  /** Counts one Hint for the current Review and returns its level (1 redirects attention, 2 names the idea), or undefined when none is left. */
  requestHint(): number | undefined {
    if (this.hintCount >= MAX_HINTS) {
      return undefined;
    }
    this.hintCount += 1;

    return this.hintCount;
  }

  /** What the open Question is about, for the answer box header. */
  currentTopic(): { readonly kind: "review" | "new"; readonly subjectId: string; readonly title: string } | undefined {
    const review = this.chosen;
    if (this.unrated !== undefined) {
      return { kind: "review", subjectId: this.unrated.subjectId, title: this.unrated.notion.title };
    }
    if (review !== undefined) {
      return { kind: "review", subjectId: review.subjectId, title: review.notion.title };
    }

    return this.teaching && { kind: "new", subjectId: this.teaching.subjectId, title: this.teaching.notion.title };
  }

  hintsLeft(): number {
    return MAX_HINTS - this.hintCount;
  }

  /** Throws unless this is the Question the learner has just answered. */
  private requireOpenQuestion(answer: GradedAnswer): void {
    const refusal = this.askRefusal();
    if (refusal !== undefined) {
      throw new Error(refusal);
    }
    if (this.answered?.subjectId !== answer.subjectId || this.answered.notionId !== answer.notionId) {
      throw new Error(
        `The learner has not answered ${answer.notionId} in ${answer.subjectId}: it is not the open Question`,
      );
    }
  }

  private closeQuestion(): void {
    this.answered = undefined;
    this.expected = undefined;
    this.hintCount = 0;
  }

  /** The new Notion being taught, or undefined when none is (Reviews, or its loop ended). */
  taughtNotion(): { readonly subjectId: string; readonly notionId: string } | undefined {
    return this.teaching && { subjectId: this.teaching.subjectId, notionId: this.teaching.notion.id };
  }

  /** True when the Notion is the one being taught: its answers go through `gradeLoopAnswer`, not `grade`. */
  isTaught(subjectId: string, notionId: string): boolean {
    return this.teaching?.subjectId === subjectId && this.teaching.notion.id === notionId;
  }

  /** The Notion of the open Retest or follow-up, if one is open. */
  openUnratedNotion(): { readonly subjectId: string; readonly notionId: string } | undefined {
    return this.unrated && { subjectId: this.unrated.subjectId, notionId: this.unrated.notion.id };
  }

  /** True when the open Question is the unrated one (Retest or follow-up) on this Notion: it is graded with `gradeUnrated`. */
  isUnrated(subjectId: string, notionId: string): boolean {
    return this.unrated?.subjectId === subjectId && this.unrated.notion.id === notionId;
  }

  /** Judges a Retest or follow-up answer. Nothing is written: no Rating, no event, no FSRS review. */
  gradeUnrated(
    answer: GradedAnswer,
  ): { readonly purpose: UnratedQuestion["purpose"]; readonly held: boolean } | undefined {
    this.requireOpenQuestion(answer);
    const question = this.unrated;
    if (question === undefined || !this.isUnrated(answer.subjectId, answer.notionId)) {
      throw new Error(`${answer.notionId} in ${answer.subjectId} is not the open Retest or follow-up Question`);
    }
    this.closeQuestion();
    if (answer.judgement === "ambiguous") {
      return undefined;
    }
    this.unrated = undefined;
    const held = isClean({ judgement: answer.judgement, hintCount: 0 });
    if (question.purpose === "retest" && held) {
      this.fragile.delete(question.notion.id);
    }

    return { purpose: question.purpose, held };
  }

  /** Records the tutor's judgement of a Review as one committed event and returns its Rating, or undefined for an ambiguous Question (nothing recorded). */
  grade(answer: GradedAnswer & { readonly judgement: Judgement }): Promise<Rating>;
  grade(answer: GradedAnswer): Promise<Rating | undefined>;
  async grade(answer: GradedAnswer): Promise<Rating | undefined> {
    this.requireOpenQuestion(answer);
    if (this.isTaught(answer.subjectId, answer.notionId)) {
      throw new Error(`${answer.notionId} is being taught: its answers are graded in its loop, not as a Review`);
    }
    const index = this.queue.findIndex(
      (review) => review.subjectId === answer.subjectId && review.notion.id === answer.notionId,
    );
    if (index < 0) {
      throw new Error(`${answer.notionId} in ${answer.subjectId} is not a Due Review of this Session`);
    }

    if (answer.judgement === "ambiguous") {
      this.closeQuestion();

      return undefined;
    }

    this.questionsDone += 1;
    const rating = ratingFor({ judgement: answer.judgement, hintCount: this.hintCount });
    const event: ReviewEvent = {
      id: this.options.newId(),
      notionId: answer.notionId,
      timestamp: this.options.now().toISOString(),
      rating,
      hintCount: this.hintCount,
      deviceId: this.options.deviceId,
      ...misconceptionField(answer.misconception),
    };
    await this.repo.recordAnswer(answer.subjectId, event);
    const [asked] = this.queue.splice(index, 1);
    this.chosen = undefined;
    this.closeQuestion();
    if (rating === "again" && asked !== undefined) {
      this.followUps.push({
        purpose: "follow-up",
        subjectId: asked.subjectId,
        notion: asked.notion,
        ...(event.misconception === undefined ? {} : { misconception: event.misconception }),
      });
    }

    return rating;
  }

  /**
   * Grades one answer in the loop of the taught Notion. Nothing is committed while the loop runs;
   * when it ends (3 clean in a row, or 6 Questions) one event carries the outcome Rating.
   * An ambiguous Question changes nothing.
   */
  async gradeLoopAnswer(answer: GradedAnswer): Promise<LoopResult> {
    this.requireOpenQuestion(answer);
    const teaching = this.teaching;
    if (teaching === undefined || !this.isTaught(answer.subjectId, answer.notionId)) {
      throw new Error(`${answer.notionId} in ${answer.subjectId} is not the taught Notion of this Session`);
    }
    if (
      answer.judgement !== "ambiguous" &&
      this.inTestOut() &&
      isClean({ judgement: answer.judgement, hintCount: this.hintCount })
    ) {
      return this.markKnown(teaching, answer);
    }
    if (answer.judgement !== "ambiguous") {
      this.questionsDone += 1;
      teaching.answers.push({ judgement: answer.judgement, hintCount: this.hintCount });
    }
    this.closeQuestion();
    teaching.misconception = cleanMisconception(answer.misconception) ?? teaching.misconception;

    const status = loopStatus(teaching.answers);
    if (status.state === "running") {
      return { ...status, failedLoops: await this.failedLoops(teaching.subjectId, teaching.notion.id) };
    }

    const event: ReviewEvent = {
      id: this.options.newId(),
      notionId: teaching.notion.id,
      timestamp: this.options.now().toISOString(),
      rating: status.rating,
      hintCount: teaching.answers.reduce((total, item) => total + item.hintCount, 0),
      deviceId: this.options.deviceId,
      ...misconceptionField(teaching.misconception),
    };
    await this.repo.recordAnswer(teaching.subjectId, event);
    this.teaching = undefined;
    this.cleanNotions = status.rating === "good" ? this.cleanNotions + 1 : 0;
    this.lastKnown = false;
    this.loopsDone += 1;
    this.queueRetest(teaching.subjectId, teaching.notion, status.rating, event.hintCount, event.misconception);
    if (status.fragile) {
      this.fragile.set(teaching.notion.id, teaching.notion.title);
    } else {
      this.learned.push(teaching.notion.title);
    }
    this.reviewsBeforeNotion = REVIEWS_AFTER_NOTION;

    return { ...status, failedLoops: await this.failedLoops(teaching.subjectId, teaching.notion.id) };
  }

  /** A clean right Test-out: one Good event, no lesson. */
  private async markKnown(teaching: NonNullable<ReviewSession["teaching"]>, answer: GradedAnswer): Promise<LoopResult> {
    const hintCount = this.hintCount;
    this.closeQuestion();
    const event: ReviewEvent = {
      id: this.options.newId(),
      notionId: teaching.notion.id,
      timestamp: this.options.now().toISOString(),
      rating: "good",
      hintCount,
      deviceId: this.options.deviceId,
      ...misconceptionField(answer.misconception),
    };
    await this.repo.recordAnswer(teaching.subjectId, event);
    this.teaching = undefined;
    this.cleanNotions += 1;
    this.lastKnown = true;
    this.loopsDone += 1;
    this.learned.push(teaching.notion.title);

    return { state: "ended", rating: "good", fragile: false, asked: 1, failedLoops: 0, known: true };
  }

  /** Answers rated Again in a row on a Notion (failed loops, failed Reviews), read from its history. */
  private async failedLoops(subjectId: string, notionId: string): Promise<number> {
    const subject = (await this.repo.loadSubjects()).find((s) => s.id === subjectId);
    const history = [...(subject?.histories[notionId] ?? [])].sort(
      (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
    );
    let failures = 0;
    for (const event of history.reverse()) {
      if (event.rating !== "again") {
        break;
      }
      failures += 1;
    }

    return failures;
  }

  /** The facts for the two-line close. Retests not asked yet are dropped by `end`: those Notions come back as Reviews. */
  async closeFacts(): Promise<CloseFacts> {
    const next = await this.notionToVerify();

    return {
      learned: [...this.learned],
      stillFragile: [...this.fragile.values()],
      ...(next === undefined ? {} : { nextNotion: next.notion.title }),
    };
  }

  async end(): Promise<PushResult> {
    this.followUps = [];
    this.retests = [];
    this.unrated = undefined;

    return this.repo.push(this.options.now());
  }
}
