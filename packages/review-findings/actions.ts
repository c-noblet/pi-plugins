/** What the Owner can do with an item: the action table and which actions each scope / item kind offers. */

export const SCOPES = ["local", "mr"] as const;
export type Scope = (typeof SCOPES)[number];

export const KINDS = ["finding", "change"] as const;
export type Kind = (typeof KINDS)[number];

export const ACTION_IDS = [
  "fix",
  "todo",
  "ignore",
  "edit_fix",
  "comment",
  "comment_fix",
  "understood",
  "ask",
  "request_change",
  "fix_change",
  "investigate",
] as const;
export type ActionId = (typeof ACTION_IDS)[number];

/** Which text an action carries: the note to post / question to ask, the correction the Owner wants, or where to look for more information. */
export type TextRole = "comment" | "correction" | "investigation";

/** How the action is drawn in lists: acted on, parked, acknowledged, or dropped. */
export type Mood = "act" | "todo" | "done" | "skip";

export interface ActionDef {
  id: ActionId;
  label: string;
  /** Optional single-letter shortcut. */
  key: string;
  mood: Mood;
  role?: TextRole;
  /** `always`: choosing the action opens the inline editor first (prefilled with the draft), Enter saves and records the action. */
  prompt?: "always";
  /** One line shown next to the action. */
  hint: string;
}

export const ACTIONS: Readonly<Record<ActionId, ActionDef>> = {
  fix: { id: "fix", label: "Fix", key: "f", mood: "act", hint: "the agent fixes it" },
  todo: { id: "todo", label: "Keep as todo", key: "t", mood: "todo", hint: "park it as a todo, no change now" },
  ignore: { id: "ignore", label: "Ignore", key: "i", mood: "skip", hint: "drop it" },
  edit_fix: {
    id: "edit_fix",
    label: "Edit then fix",
    key: "e",
    mood: "act",
    role: "correction",
    prompt: "always",
    hint: "you describe the correction, the agent applies it",
  },
  comment: {
    id: "comment",
    label: "Comment on MR",
    key: "c",
    mood: "act",
    role: "comment",
    prompt: "always",
    hint: "edit, then post the comment on the MR",
  },
  comment_fix: {
    id: "comment_fix",
    label: "Comment + fix",
    key: "b",
    mood: "act",
    role: "comment",
    prompt: "always",
    hint: "edit, then post the comment and push a fix",
  },
  understood: {
    id: "understood",
    label: "Understood",
    key: "o",
    mood: "done",
    hint: "you understand and accept this change",
  },
  ask: {
    id: "ask",
    label: "Ask a question",
    key: "a",
    mood: "act",
    role: "comment",
    prompt: "always",
    hint: "send a question (MR comment / to the agent)",
  },
  request_change: {
    id: "request_change",
    label: "Request change",
    key: "r",
    mood: "act",
    role: "correction",
    prompt: "always",
    hint: "describe the change you want",
  },
  fix_change: {
    id: "fix_change",
    label: "Fix change",
    key: "m",
    mood: "act",
    role: "correction",
    prompt: "always",
    hint: "the agent fixes this change, you can edit the correction",
  },
  investigate: {
    id: "investigate",
    label: "Investigate",
    key: "v",
    mood: "act",
    role: "investigation",
    prompt: "always",
    hint: "a sub-agent digs into the codebase, you say where to look",
  },
};

const OFFERED: Readonly<Record<Scope, Readonly<Record<Kind, readonly ActionId[]>>>> = {
  local: {
    finding: ["fix", "todo", "ignore", "edit_fix", "investigate"],
    change: ["understood", "ask", "request_change", "fix_change", "todo", "investigate"],
  },
  mr: {
    finding: ["comment", "fix", "edit_fix", "comment_fix", "ignore", "investigate"],
    change: ["understood", "ask", "request_change", "fix_change", "todo", "investigate"],
  },
};

export function actionsFor(scope: Scope, kind: Kind): readonly ActionDef[] {
  return OFFERED[scope][kind].map((id) => ACTIONS[id]);
}

/** The action a typed letter selects among `offered`, if any (`x` also means ignore). */
export function actionForKey(letter: string, offered: readonly ActionDef[]): ActionDef | undefined {
  const wanted = letter === "x" ? ACTIONS.ignore.key : letter;
  return offered.find((action) => action.key === wanted);
}

export function isActionId(value: unknown): value is ActionId {
  return typeof value === "string" && (ACTION_IDS as readonly string[]).includes(value);
}
