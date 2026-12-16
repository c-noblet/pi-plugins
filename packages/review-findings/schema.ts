/**
 * Boundary of the `review_findings` tool: the LLM-facing parameter schema (typebox, what the model sees)
 * and `parseReview`, which turns the raw tool arguments into a clean `Review`.
 *
 * Everything an agent writes is untrusted data: `parseReview` sanitises every string once, here, so the
 * renderer never has to worry about terminal escape sequences smuggled into a section or a comment.
 */
import { type Static, Type } from "typebox";

import { type Kind, KINDS, type Scope, SCOPES } from "./actions.ts";

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const LANES = ["green", "yellow", "red"] as const;
export type Lane = (typeof LANES)[number];

const TONES = ["info", "risk", "fix"] as const;
export type Tone = (typeof TONES)[number];

export const MAX_FINDINGS = 60;
export const MAX_TEXT_CHARS = 8_000;
const MAX_SECTIONS = 8;
const MAX_SECTION_TITLE_CHARS = 60;
const TAB_AS_SPACES = "  ";

const stringEnum = <T extends readonly string[]>(values: T, description: string) =>
  Type.Unsafe<T[number]>({ type: "string", enum: [...values], description });

const SectionSchema = Type.Object({
  title: Type.String({
    maxLength: MAX_SECTION_TITLE_CHARS,
    description: `Short title of the block, one line, at most ${MAX_SECTION_TITLE_CHARS} characters`,
  }),
  body: Type.String({ maxLength: MAX_TEXT_CHARS, description: "Markdown body of the block" }),
  tone: Type.Optional(
    stringEnum(
      TONES,
      "info (default): neutral | risk: something that can go wrong | fix: a proposed fix (the first one pre-fills 'Edit then fix')",
    ),
  ),
});

export const FindingSchema = Type.Object({
  id: Type.String({ description: "Short unique id, e.g. F1" }),
  kind: Type.Optional(
    stringEnum(
      KINDS,
      "finding (default): a problem you found | change: a risky change of the MR the Owner must understand and validate (use severity high or medium as its risk level)",
    ),
  ),
  severity: stringEnum(SEVERITIES, "critical | high | medium | low | info"),
  lane: Type.Optional(
    stringEnum(
      LANES,
      "green | yellow | red change lane of the file, when known (red always lands in the to-decide group)",
    ),
  ),
  zone: Type.Optional(
    Type.String({
      description:
        "Sensitive zone name (auth, money, ...), when known (a sensitive zone always lands in the to-decide group)",
    }),
  ),
  file: Type.String({ description: "Repo-relative path of the file" }),
  startLine: Type.Integer({ minimum: 1, description: "First line of the finding on the new side of the diff" }),
  endLine: Type.Integer({ minimum: 1, description: "Last line (>= startLine)" }),
  sections: Type.Array(SectionSchema, {
    minItems: 1,
    maxItems: MAX_SECTIONS,
    description:
      "What the Owner reads, in order, as titled blocks of one scroll area (replaces the raw diff). Suggested sets (guidance, not enforced): MR finding: Overview, Risk (tone risk), Why, Impact, Fix (tone fix); local finding: Overview, Risk (tone risk), Why, Fix (tone fix), How to verify; change: Overview, Risk (tone risk), What to check, Blast radius; re-review thread or drafted comment: Overview, Risk (tone risk), Request, Verdict. Titles in English by default (French allowed). The Overview body keeps a fixed template of about 10 lines, plain words: a first line `**Ce qui change** : ` (one sentence), ONE small view of at most 8 lines built only from real identifiers and `path:line` (the actual call tree, or the 2-6 really changed lines as a `diff` fenced block, trimmed, no paraphrase), and nothing else: the risk goes in its own section titled Risk (tone risk): one or two sentences, what can go wrong and for whom. Never invent abstractions, pseudo-code or jargon. Every other section: short, plain words. The first section with tone fix pre-fills the Owner's 'Edit then fix' editor.",
  }),
  plannedComment: Type.Optional(
    Type.String({
      description:
        "MR comment drafted for the line (finding) or the question you would ask the author (change); the Owner can edit it. Required unless scope is local and kind is finding",
    }),
  ),
});

export const ReviewParamsSchema = Type.Object({
  title: Type.String({ description: "What is reviewed, e.g. 'MR !482 add retry to fetch'" }),
  context: Type.Optional(Type.String({ description: "Extra line: branch, head sha, author, risk summary" })),
  scope: Type.Optional(
    stringEnum(
      SCOPES,
      "mr (default): review of a merge request, actions comment / fix / comment+fix / ignore | local: review of your own branch, actions fix / todo / ignore / edit then fix",
    ),
  ),
  base: Type.Optional(
    Type.String({
      description:
        "Base git ref of the reviewed diff (with head): the tool computes the hunks itself; a finding outside every hunk is listed as no anchor and never posted",
    }),
  ),
  head: Type.Optional(Type.String({ description: "Head git ref of the reviewed diff (with base)" })),
  findings: Type.Array(FindingSchema, {
    description:
      "Findings to triage, any order (the UI groups them by attention tier: critical/high, red lane or sensitive zone to decide; medium to skim; low/info auto-ignorable)",
  }),
});

export type ReviewParams = Static<typeof ReviewParamsSchema>;

export interface Section {
  title: string;
  body: string;
  tone: Tone;
}

export interface Finding {
  id: string;
  kind: Kind;
  severity: Severity;
  lane?: Lane;
  zone?: string;
  file: string;
  startLine: number;
  endLine: number;
  /** Titled Markdown blocks the Owner reads, in the agent's order (1..MAX_SECTIONS). */
  sections: Section[];
  /** Empty for a local-scope finding that has no draft comment. */
  plannedComment: string;
}

export interface Review {
  title: string;
  context?: string;
  scope: Scope;
  findings: Finding[];
  /** Ids of findings outside every diff hunk (set by the tool from git, never by the agent): listed, never posted. */
  unanchored?: string[];
}

export type ParseResult = { ok: true; review: Review } | { ok: false; errors: string[] };

// ESC sequences: OSC (string, BEL or ST terminated), CSI, then any other two-byte escape.
const OSC_SEQUENCE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
const CSI_SEQUENCE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const OTHER_ESCAPE = /\u001b[@-_]?/g;
const CONTROL_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Zero-width and bidi formatting characters: they can make a path or title read differently than it is.
const INVISIBLE_FORMAT_CHARS = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

/** Strip terminal escape sequences and control characters (keeps `\n`; tabs become two spaces; drops `\r`). */
export function sanitizeText(text: string): string {
  return text
    .replace(OSC_SEQUENCE, "")
    .replace(CSI_SEQUENCE, "")
    .replace(OTHER_ESCAPE, "")
    .replace(/\t/g, TAB_AS_SPACES)
    .replace(CONTROL_CHARS, "")
    .replace(INVISIBLE_FORMAT_CHARS, "");
}

/** `sanitizeText` for fields shown on one row: line breaks become spaces. */
export function sanitizeLine(text: string): string {
  return sanitizeText(text)
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function requiredText(
  source: Obj,
  key: string,
  where: string,
  errors: string[],
  max = MAX_TEXT_CHARS,
  multiline = false,
): string {
  const value = source[key];
  const clean = typeof value === "string" ? (multiline ? sanitizeText(value) : sanitizeLine(value)) : "";
  if (typeof value !== "string" || clean.trim() === "") {
    errors.push(`${where}: "${key}" must be a non-empty string`);
    return "";
  }
  if (value.length > max) {
    errors.push(`${where}: "${key}" is longer than ${max} characters`);
  }
  return clean;
}

function optionalText(
  source: Obj,
  key: string,
  where: string,
  errors: string[],
  multiline = false,
): string | undefined {
  const value = source[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    errors.push(`${where}: "${key}" must be a string`);
    return undefined;
  }
  if (value.length > MAX_TEXT_CHARS) {
    errors.push(`${where}: "${key}" is longer than ${MAX_TEXT_CHARS} characters`);
  }
  const clean = multiline ? sanitizeText(value) : sanitizeLine(value);
  return clean.trim() === "" ? undefined : clean;
}

function lineNumber(source: Obj, key: string, where: string, errors: string[]): number {
  const value = source[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    errors.push(`${where}: "${key}" must be a positive integer`);
    return 1;
  }
  return value;
}

function parseSection(raw: unknown, where: string, errors: string[]): Section | undefined {
  if (!isObj(raw)) {
    errors.push(`${where} must be an object { title, body, tone? }`);
    return undefined;
  }
  const title = requiredText(raw, "title", where, errors, MAX_SECTION_TITLE_CHARS);
  const body = requiredText(raw, "body", where, errors, MAX_TEXT_CHARS, true);
  if (raw.tone !== undefined && raw.tone !== null && !isOneOf(TONES, raw.tone)) {
    errors.push(`${where}: "tone" must be one of ${TONES.join(", ")}`);
  }
  return { title, body, tone: isOneOf(TONES, raw.tone) ? raw.tone : "info" };
}

function parseSections(raw: unknown, where: string, errors: string[]): Section[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    errors.push(`${where}: "sections" must be a non-empty array (1 to ${MAX_SECTIONS} items)`);
    return [];
  }
  if (raw.length > MAX_SECTIONS) {
    errors.push(`${where}: "sections" has more than ${MAX_SECTIONS} items (got ${raw.length}), merge or drop some`);
  }
  return raw.flatMap((entry, index) => {
    const section = parseSection(entry, `${where} sections[${index}]`, errors);
    return section === undefined ? [] : [section];
  });
}

function parseFinding(raw: unknown, index: number, scope: Scope, errors: string[]): Finding | undefined {
  if (!isObj(raw)) {
    errors.push(`findings[${index}] must be an object`);
    return undefined;
  }
  const id = requiredText(raw, "id", `findings[${index}]`, errors, 64);
  const where = id === "" ? `findings[${index}]` : `finding ${id}`;

  if (!isOneOf(SEVERITIES, raw.severity)) {
    errors.push(`${where}: "severity" must be one of ${SEVERITIES.join(", ")}`);
  }
  if (raw.lane !== undefined && raw.lane !== null && !isOneOf(LANES, raw.lane)) {
    errors.push(`${where}: "lane" must be one of ${LANES.join(", ")}`);
  }

  const startLine = lineNumber(raw, "startLine", where, errors);
  const endLine = lineNumber(raw, "endLine", where, errors);
  if (endLine < startLine) {
    errors.push(`${where}: "endLine" (${endLine}) is before "startLine" (${startLine})`);
  }

  const sections = parseSections(raw.sections, where, errors);

  if (raw.kind !== undefined && raw.kind !== null && !isOneOf(KINDS, raw.kind)) {
    errors.push(`${where}: "kind" must be one of ${KINDS.join(", ")}`);
  }
  const kind: Kind = isOneOf(KINDS, raw.kind) ? raw.kind : "finding";
  const needsComment = scope === "mr" || kind === "change";
  const plannedComment = needsComment
    ? requiredText(raw, "plannedComment", where, errors, MAX_TEXT_CHARS, true)
    : (optionalText(raw, "plannedComment", where, errors, true) ?? "");

  const finding = {
    id,
    kind,
    severity: isOneOf(SEVERITIES, raw.severity) ? raw.severity : "info",
    file: requiredText(raw, "file", where, errors, 512),
    startLine,
    endLine,
    sections,
    plannedComment,
  };

  const lane = isOneOf(LANES, raw.lane) ? { lane: raw.lane } : {};
  const zone = optionalText(raw, "zone", where, errors);

  return { ...finding, ...lane, ...(zone === undefined ? {} : { zone }) };
}

/** Validate and sanitise the raw tool arguments. Collects every error so the agent can fix them in one go. */
export function parseReview(input: unknown): ParseResult {
  if (!isObj(input)) {
    return { ok: false, errors: ["arguments must be an object { title, findings }"] };
  }

  const errors: string[] = [];
  const title = requiredText(input, "title", "review", errors, 300);
  const context = optionalText(input, "context", "review", errors);

  if (input.scope !== undefined && input.scope !== null && !isOneOf(SCOPES, input.scope)) {
    errors.push(`review: "scope" must be one of ${SCOPES.join(", ")}`);
  }
  const scope: Scope = isOneOf(SCOPES, input.scope) ? input.scope : "mr";

  const rawFindings = input.findings;
  if (!Array.isArray(rawFindings) || rawFindings.length === 0) {
    errors.push('review: "findings" must be a non-empty array');
    return { ok: false, errors };
  }
  if (rawFindings.length > MAX_FINDINGS) {
    errors.push(
      `review: at most ${MAX_FINDINGS} findings per call (got ${rawFindings.length}); split into several calls`,
    );
  }

  const findings: Finding[] = [];
  const seen = new Set<string>();
  rawFindings.forEach((raw, index) => {
    const finding = parseFinding(raw, index, scope, errors);
    if (finding === undefined) {
      return;
    }
    if (finding.id !== "" && seen.has(finding.id)) {
      errors.push(`duplicate id "${finding.id}"`);
    }
    seen.add(finding.id);
    findings.push(finding);
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, review: { title, ...(context === undefined ? {} : { context }), scope, findings } };
}

function parseJsonArray(value: unknown): unknown {
  if (typeof value !== "string") {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

/** Models sometimes send `findings` as a JSON string instead of an array: decode it, leave everything else alone. */
export function undoDoubleEncoding(args: unknown): unknown {
  if (typeof args !== "object" || args === null || !("findings" in args)) {
    return args;
  }
  return { ...args, findings: parseJsonArray(args.findings) };
}
