/**
 * How a child's model is shown: a short dim tag on the widget row and a full
 * line in the peek view. Pure functions, no pi imports.
 */
import { visibleWidth } from "@mariozechner/pi-tui";

export interface ModelInfo {
  /** Model id without provider, e.g. `claude-sonnet-5-5`. */
  model?: string;
  provider?: string;
  /** Thinking level as pi names it (`minimal`, `low`, `medium`, `high`, `xhigh`, `off`). */
  thinking?: string;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** Parse a `--model` value: `provider/model[:thinking]`. */
export function parseModelSpec(spec: string | undefined, thinking?: string): ModelInfo {
  if (!spec) return thinking ? { thinking } : {};
  let rest = spec;
  let level = thinking;
  const colon = rest.lastIndexOf(":");
  if (colon > 0 && THINKING_LEVELS.includes(rest.slice(colon + 1))) {
    level = level ?? rest.slice(colon + 1);
    rest = rest.slice(0, colon);
  }
  const slash = rest.indexOf("/");
  return {
    model: slash > 0 ? rest.slice(slash + 1) : rest,
    ...(slash > 0 ? { provider: rest.slice(0, slash) } : {}),
    ...(level ? { thinking: level } : {}),
  };
}

/** Merge what the child reported over what was requested at spawn (reported values win). */
export function mergeModelInfo(base: ModelInfo | undefined, update: ModelInfo): ModelInfo {
  return {
    ...base,
    ...(update.model ? { model: update.model } : {}),
    ...(update.provider ? { provider: update.provider } : {}),
    ...(update.thinking ? { thinking: update.thinking } : {}),
  };
}

function shownThinking(info: ModelInfo): string | undefined {
  return info.thinking && info.thinking !== "off" ? info.thinking : undefined;
}

const DIM = "\x1b[2m";
const DIM_OFF = "\x1b[22m";

/**
 * A row's right block: the dim model tag, then the status, e.g.
 * `(claude-bridge) claude-opus-5-5 · medium · active · bash 2s`. Every
 * part is joined by the same ` · ` separator and each row is laid out on its
 * own. When `room` (columns left for the block) is short, `(provider)` goes
 * first, then `· thinking`, then the model. Returns `status` alone when there is
 * no model or nothing fits.
 */
export function withModel(info: ModelInfo | undefined, status: string, room: number): string {
  if (!info?.model) return status;
  const provider = info.provider ? `(${info.provider}) ` : "";
  const thinking = shownThinking(info);
  const suffix = thinking ? ` · ${thinking}` : "";
  const candidates = [
    provider ? ` ${provider}${info.model}${suffix} ·` : undefined,
    thinking ? ` ${info.model}${suffix} ·` : undefined,
    ` ${info.model} ·`,
  ];
  const tag = candidates.find((text): text is string => text !== undefined && visibleWidth(text) + visibleWidth(status) <= room);
  return tag ? `${DIM}${tag}${DIM_OFF}${status}` : status;
}

/**
 * Peek header: `modèle: claude-sonnet-5-5 (claude-bridge), réflexion: medium`.
 * Narrow widths drop the thinking, then the provider, then the line.
 */
export function modelLine(info: ModelInfo | undefined, width: number): string | undefined {
  if (!info?.model) return undefined;
  const base = `modèle: ${info.model}`;
  const provider = info.provider ? ` (${info.provider})` : "";
  const thinking = shownThinking(info);
  const candidates = [
    thinking ? `${base}${provider}, réflexion: ${thinking}` : undefined,
    `${base}${provider}`,
    base,
  ];
  return candidates.find((text): text is string => text !== undefined && visibleWidth(text) <= width);
}
