import { getMarkdownTheme, type Theme } from "@earendil-works/pi-coding-agent";
/**
 * Colours the renderer may use. The renderer never touches pi's Theme: it asks a `Palette`, so the
 * layout code is testable with a deterministic palette and pi themes stay the single source of colour.
 */
import { Markdown } from "@earendil-works/pi-tui";

import type { Severity } from "./schema.ts";

const FENCE = "\u0000fence";

type Paint = (text: string) => string;

/** Look of an action button: the highlighted one, the chosen one, any other, or a destructive one (Ignore). */
export type ButtonState = "focus" | "chosen" | "idle" | "danger";

export interface Palette {
  /** A padded pill: `text` already contains its padding. */
  button(state: ButtonState, text: string): string;
  bold: Paint;
  accent: Paint;
  muted: Paint;
  dim: Paint;
  success: Paint;
  error: Paint;
  warning: Paint;
  /** Background of the selected list row. */
  selected: Paint;
  severity(severity: Severity, text: string): string;
  /** A filled label telling what kind of item is shown: a problem found (`finding`) or a risky change to validate (`change`). */
  badge(kind: "finding" | "change", text: string): string;
  /** Renders Markdown to styled lines of at most `width` columns. Absent: the caller wraps the raw text. */
  markdown?(text: string, width: number): string[];
}

const identity: Paint = (text) => text;

/** No colour at all: deterministic text for tests and `NO_COLOR` style fallbacks. */
export const plainPalette: Palette = {
  button: (_state, text) => text,
  bold: identity,
  accent: identity,
  muted: identity,
  dim: identity,
  success: identity,
  error: identity,
  warning: identity,
  selected: identity,
  severity: (_severity, text) => text,
  badge: (_kind, text) => text,
};

/** Palette from the active pi theme. */
export function themePalette(theme: Theme): Palette {
  const dark = theme.appearance !== "light";

  // A filled pill from a theme colour: its foreground code turned into a background, with a readable text colour.
  const fill = (color: "accent" | "success" | "warning" | "muted", text: string) => {
    const bg = theme.getFgAnsi(color).replace("\x1b[38;", "\x1b[48;");
    return `${bg}${dark ? "\x1b[30m" : "\x1b[97m"}${theme.bold(text)}\x1b[22;39;49m`;
  };

  const markdownCache = new Map<string, string[]>();
  const markdown = (text: string, width: number): string[] => {
    const key = `${width}\u0000${text}`;
    let lines = markdownCache.get(key);
    if (lines === undefined) {
      // pi draws a code block between literal ``` rows: tag them to drop them, the indented, highlighted code stays.
      const theme = { ...getMarkdownTheme(), codeBlockBorder: () => FENCE };
      lines = [...new Markdown(text, 0, 0, theme).render(Math.max(1, width))]
        .filter((line) => !line.includes(FENCE))
        .map((line) => line.trimEnd());
      if (markdownCache.size > 200) {
        markdownCache.clear();
      }
      markdownCache.set(key, lines);
    }
    return lines;
  };

  return {
    markdown,
    button: (state, text) => {
      switch (state) {
        case "focus":
          return fill("accent", text);
        case "chosen":
          return fill("success", text);
        case "danger":
          return theme.bg("selectedBg", theme.fg("error", text));
        case "idle":
          return theme.bg("selectedBg", theme.fg("muted", text));
        default: {
          const unreachable: never = state;
          return unreachable;
        }
      }
    },
    bold: (text) => theme.bold(text),
    accent: (text) => theme.fg("accent", text),
    muted: (text) => theme.fg("muted", text),
    dim: (text) => theme.fg("dim", text),
    success: (text) => theme.fg("success", text),
    error: (text) => theme.fg("error", text),
    warning: (text) => theme.fg("warning", text),
    selected: (text) => theme.bg("selectedBg", text),
    severity: (severity, text) => {
      switch (severity) {
        case "critical":
          return theme.bold(theme.fg("error", text));
        case "high":
          return theme.fg("error", text);
        case "medium":
          return theme.fg("warning", text);
        case "low":
          return theme.fg("accent", text);
        case "info":
          return theme.fg("muted", text);
        default: {
          const unreachable: never = severity;
          return unreachable;
        }
      }
    },
    badge: (kind, text) => fill(kind === "change" ? "warning" : "muted", text),
  };
}
