import { appendFile, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ReviewEvent } from "../core/mastery.js";
import type { Git } from "./git.js";

import { mergeHistories, parseLog, serializeLog } from "../core/review-log.js";
import { isNotionKind, isSingleLine, type Notion, type Stage, type Subject } from "../core/session.js";

/** Stale when the last successful pull is older than this. Tunable. */
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;

const REMOTE = "origin";
const LOG_FILE = "reviews.jsonl";
const GOAL_FILE = "goal.md";
const PATH_FILE = "path.md";
const SYNC_FILE = ".pi-study-sync.json";
const ATTRIBUTES_FILE = ".gitattributes";
const ATTRIBUTES = `*/${LOG_FILE} merge=union\n`;
const SUBJECT_ID = /^[a-z0-9][a-z0-9-]*$/;
const IDENTITY = ["-c", "user.name=pi-study", "-c", "user.email=pi-study@localhost"] as const;

export type PullResult =
  | { readonly status: "pulled"; readonly warnings: readonly string[] }
  | { readonly status: "offline"; readonly reason: OfflineReason };

export type PushResult =
  | { readonly status: "pushed" }
  | { readonly status: "deferred"; readonly reason: OfflineReason };

/** "no-remote": nothing is configured yet. "unreachable": the server did not answer. */
export type OfflineReason = "no-remote" | "unreachable";

export interface SubjectDraft {
  readonly id: string;
  readonly goal: string;
  readonly stages: readonly Stage[];
}

interface SyncRecord {
  lastPullAt?: string;
  lastPushAt?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSyncRecord(text: string): SyncRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {};
  }
  if (!isRecord(raw)) {
    return {};
  }

  return {
    ...(typeof raw.lastPullAt === "string" ? { lastPullAt: raw.lastPullAt } : {}),
    ...(typeof raw.lastPushAt === "string" ? { lastPushAt: raw.lastPushAt } : {}),
  };
}

/**
 * path.md groups Notions under their Stage, one Notion per line:
 *   ## s1: Stage title
 *   Objective: what the learner can do once it is done
 *   - n1 [concept]: Notion title
 *   - n2 [method] requires n1,n3: Notion title
 * An unexpanded Stage has a heading and an objective but no Notion.
 */
function serializePath(stages: readonly Stage[]): string {
  // The last guard: a newline in a title or objective would write extra lines on the next load.
  for (const stage of stages) {
    if (![stage.title, stage.objective, ...stage.notions.map((notion) => notion.title)].every(isSingleLine)) {
      throw new Error("A Stage title, objective and Notion title must be on one line.");
    }
  }

  return stages.map(serializeStage).join("\n");
}

function serializeStage(stage: Stage): string {
  const notions = stage.notions.map((notion) => {
    const requires =
      notion.requires !== undefined && notion.requires.length > 0 ? ` requires ${notion.requires.join(",")}` : "";

    return `- ${notion.id} [${notion.kind}]${requires}: ${notion.title}\n`;
  });

  return `## ${stage.id}: ${stage.title}\nObjective: ${stage.objective}\n${notions.join("")}`;
}

const STAGE_LINE = /^## (\S+): (.*)$/;
const OBJECTIVE_LINE = /^Objective: (.*)$/;
const NOTION_LINE = /^- (\S+) \[(\w+)\](?: requires (\S+))?: (.*)$/;

function parsePath(text: string): Stage[] {
  const stages: Array<{ id: string; title: string; objective: string; notions: Notion[] }> = [];
  for (const line of text.split("\n")) {
    const [, stageId, stageTitle] = STAGE_LINE.exec(line) ?? [];
    if (stageId !== undefined && stageTitle !== undefined) {
      stages.push({ id: stageId, title: stageTitle, objective: "", notions: [] });
      continue;
    }

    const current = stages[stages.length - 1];
    const [, objective] = OBJECTIVE_LINE.exec(line) ?? [];
    if (current !== undefined && objective !== undefined) {
      current.objective = objective;
      continue;
    }

    const [, id, kind, requires, title] = NOTION_LINE.exec(line) ?? [];
    if (current !== undefined && id !== undefined && title !== undefined && isNotionKind(kind)) {
      current.notions.push({ id, title, kind, ...(requires !== undefined ? { requires: requires.split(",") } : {}) });
    }
  }

  return stages;
}

async function readIfExists(file: string): Promise<string> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return "";
  }
}

/** Hides the userinfo of any URL in a text, so a token never reaches a message. */
function redact(text: string): string {
  return text.replace(/(\w+:\/\/)[^/@\s]*@/g, "$1***@");
}

function assertRemoteUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("The remote must be an https URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("The remote must be an https URL.");
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("The remote URL must not contain credentials: store the token in a git credential file instead.");
  }
}

function assertSubjectId(id: string): void {
  if (!SUBJECT_ID.test(id)) {
    throw new Error(`Invalid Subject id: ${id}`);
  }
}

/** The State repo: Subject folders on disk plus git sync. All git goes through the injected `Git`. */
export class StateRepo {
  private constructor(
    private readonly dir: string,
    private readonly git: Git,
  ) {}

  /** Opens the folder as a State repo, creating the git repo and union-merge attribute if needed. */
  static async open(dir: string, git: Git): Promise<StateRepo> {
    await mkdir(dir, { recursive: true });
    const repo = new StateRepo(dir, git);
    await repo.ensureRepo();

    return repo;
  }

  /** Points `origin` at the remote (Gitea in real use). HTTPS only, no credentials in the URL. */
  async setRemote(url: string): Promise<void> {
    assertRemoteUrl(url);
    const existing = await this.git.run(this.dir, ["remote", "get-url", REMOTE]);
    await this.mustRun(existing.ok ? ["remote", "set-url", REMOTE, url] : ["remote", "add", REMOTE, url]);
  }

  async saveSubject(draft: SubjectDraft): Promise<void> {
    assertSubjectId(draft.id);
    const folder = join(this.dir, draft.id);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, GOAL_FILE), `${draft.goal}\n`);
    await writeFile(join(folder, PATH_FILE), serializePath(draft.stages));
    await this.commitAll(`feat: save subject ${draft.id}`);
  }

  /** Rewrites only the Path of a Subject and commits it. The review log is never touched. */
  async savePath(subjectId: string, stages: readonly Stage[], message: string): Promise<void> {
    assertSubjectId(subjectId);
    await writeFile(join(this.dir, subjectId, PATH_FILE), serializePath(stages));
    await this.commitAll(`feat: ${message} in ${subjectId}`);
  }

  /** The Subject's goal.md text, empty when missing. */
  async loadGoal(subjectId: string): Promise<string> {
    assertSubjectId(subjectId);

    return (await readIfExists(join(this.dir, subjectId, GOAL_FILE))).trim();
  }

  async loadSubjects(): Promise<Subject[]> {
    const entries = await readdir(this.dir, { withFileTypes: true });
    const subjects: Subject[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !SUBJECT_ID.test(entry.name)) {
        continue;
      }
      subjects.push(await this.loadSubject(entry.name));
    }

    return subjects.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Appends the event to the Subject's log and commits it at once, whatever the network state. */
  async recordAnswer(subjectId: string, event: ReviewEvent): Promise<void> {
    assertSubjectId(subjectId);
    const logFile = join(this.dir, subjectId, LOG_FILE);
    const known = parseLog(await readIfExists(logFile));
    if (known.some((existing) => existing.id === event.id)) {
      return;
    }

    await mkdir(join(this.dir, subjectId), { recursive: true });
    await appendFile(logFile, serializeLog([event]));
    await this.commitAll(`feat: answer ${event.notionId} in ${subjectId}`);
  }

  /** Fetches and merges the remote. Logs merge by union; a Path conflict keeps the later commit's side. */
  async pull(now: Date): Promise<PullResult> {
    if (!(await this.hasRemote())) {
      return { status: "offline", reason: "no-remote" };
    }
    const fetched = await this.git.run(this.dir, ["fetch", REMOTE]);
    if (!fetched.ok) {
      return { status: "offline", reason: "unreachable" };
    }

    const branch = await this.branch();
    const remoteRef = `${REMOTE}/${branch}`;
    const warnings: string[] = [];
    if ((await this.git.run(this.dir, ["rev-parse", "--verify", remoteRef])).ok) {
      warnings.push(...(await this.mergeRemote(remoteRef)));
    }

    await this.updateSyncRecord({ lastPullAt: now.toISOString() });

    return { status: "pulled", warnings };
  }

  /** Pushes the current branch. When the remote is unreachable the push is deferred, not lost. */
  async push(now: Date): Promise<PushResult> {
    if (!(await this.hasRemote())) {
      return { status: "deferred", reason: "no-remote" };
    }
    const pushed = await this.git.run(this.dir, ["push", "-u", REMOTE, "HEAD"]);
    if (!pushed.ok) {
      return { status: "deferred", reason: "unreachable" };
    }

    await this.updateSyncRecord({ lastPushAt: now.toISOString() });

    return { status: "pushed" };
  }

  /** Stale: no pull for 12 hours, or the last fetch showed the remote ahead. Never blocks. */
  async isStale(now: Date): Promise<boolean> {
    const { lastPullAt } = await this.readSyncRecord();
    if (lastPullAt === undefined || now.getTime() - Date.parse(lastPullAt) > STALE_AFTER_MS) {
      return true;
    }

    const branch = await this.branch();
    const ahead = await this.git.run(this.dir, ["rev-list", "--count", `HEAD..${REMOTE}/${branch}`]);

    return ahead.ok && Number(ahead.stdout.trim()) > 0;
  }

  private async loadSubject(id: string): Promise<Subject> {
    const folder = join(this.dir, id);
    const stages = parsePath(await readIfExists(join(folder, PATH_FILE)));
    const histories: Record<string, ReviewEvent[]> = {};
    for (const event of parseLog(await readIfExists(join(folder, LOG_FILE)))) {
      (histories[event.notionId] ??= []).push(event);
    }
    // A union merge can leave the original and a legacy contested line of one event: dedupe by id.
    for (const [notionId, events] of Object.entries(histories)) {
      histories[notionId] = mergeHistories([], events);
    }

    return { id, stages, histories };
  }

  private async ensureRepo(): Promise<void> {
    // A folder inside some other repo (a dotfiles repo, a project) must get its own repo,
    // or every commit and push would land in that one.
    const top = await this.git.run(this.dir, ["rev-parse", "--show-toplevel"]);
    if (!top.ok || (await realpath(top.stdout.trim())) !== (await realpath(this.dir))) {
      await this.mustRun(["init", "--quiet"]);
    }

    // The sync record is local-only: keep it out of every commit.
    const excludeFile = join(this.dir, ".git", "info", "exclude");
    if (!(await readIfExists(excludeFile)).includes(SYNC_FILE)) {
      await mkdir(join(this.dir, ".git", "info"), { recursive: true });
      await appendFile(excludeFile, `${SYNC_FILE}\n`);
    }

    if ((await readIfExists(join(this.dir, ATTRIBUTES_FILE))) !== ATTRIBUTES) {
      await writeFile(join(this.dir, ATTRIBUTES_FILE), ATTRIBUTES);
      await this.commitAll("chore: union merge for review logs");
    }
  }

  private async hasRemote(): Promise<boolean> {
    return (await this.git.run(this.dir, ["remote", "get-url", REMOTE])).ok;
  }

  private async branch(): Promise<string> {
    const result = await this.mustRun(["symbolic-ref", "--short", "HEAD"]);

    return result.stdout.trim();
  }

  private async commitAll(message: string): Promise<void> {
    await this.mustRun(["add", "-A"]);
    const staged = await this.git.run(this.dir, ["diff", "--cached", "--quiet"]);
    if (staged.ok) {
      return;
    }

    await this.mustRun([...IDENTITY, "commit", "--quiet", "-m", message]);
  }

  /** Merges the remote branch; returns one warning per Path file whose conflict was settled by recency. */
  private async mergeRemote(remoteRef: string): Promise<string[]> {
    const merged = await this.git.run(this.dir, [
      ...IDENTITY,
      "merge",
      "--no-edit",
      "--allow-unrelated-histories",
      remoteRef,
    ]);
    if (merged.ok) {
      return [];
    }

    try {
      const conflicted = await this.mustRun(["diff", "--name-only", "--diff-filter=U"]);
      const warnings: string[] = [];
      for (const file of conflicted.stdout.split("\n").filter((name) => name !== "")) {
        const side = await this.laterSide(file, remoteRef);
        await this.mustRun(["checkout", `--${side}`, "--", file]);
        await this.mustRun(["add", "--", file]);
        warnings.push(
          `Conflict in ${file}: kept the ${side === "ours" ? "local" : "remote"} version, which is more recent.`,
        );
      }
      await this.mustRun([...IDENTITY, "commit", "--no-edit", "--quiet"]);

      return warnings;
    } catch (error) {
      // Never leave the tree half merged: later commits would land inside the merge.
      await this.git.run(this.dir, ["merge", "--abort"]);
      throw error;
    }
  }

  private async laterSide(file: string, remoteRef: string): Promise<"ours" | "theirs"> {
    const local = await this.commitTime("HEAD", file);

    return (await this.commitTime(remoteRef, file)) > local ? "theirs" : "ours";
  }

  private async commitTime(ref: string, file: string): Promise<number> {
    const result = await this.mustRun(["log", "-1", "--format=%ct", ref, "--", file]);

    return Number(result.stdout.trim());
  }

  private async readSyncRecord(): Promise<SyncRecord> {
    return parseSyncRecord(await readIfExists(join(this.dir, SYNC_FILE)));
  }

  private async updateSyncRecord(update: SyncRecord): Promise<void> {
    const record = { ...(await this.readSyncRecord()), ...update };
    await writeFile(join(this.dir, SYNC_FILE), JSON.stringify(record));
  }

  private async mustRun(args: readonly string[]): Promise<{ stdout: string }> {
    const result = await this.git.run(this.dir, args);
    if (!result.ok) {
      throw new Error(`git ${redact(args.join(" "))} failed: ${redact(result.stderr.trim())}`);
    }

    return result;
  }
}
