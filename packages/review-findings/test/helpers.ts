import { stripTerminalSequences } from "@earendil-works/pi-tui";

import type { Palette } from "../palette.ts";

/** Deterministic palette with zero-width, distinguishable ANSI codes, so tests can check both width and colour roles. */
export const BG = { selected: "\x1b[48;5;240m" } as const;

/** Button background per state. */
export const BUTTON_BG = {
  focus: "\x1b[48;5;201m",
  chosen: "\x1b[48;5;202m",
  idle: "\x1b[48;5;203m",
  danger: "\x1b[48;5;204m",
} as const;

const wrap = (code: string) => (text: string) => `${code}${text}\x1b[0m`;

export const testPalette: Palette = {
  button: (state, text) => `${BUTTON_BG[state]}${text}\x1b[49m`,
  badge: (kind, text) => `${kind === "change" ? "\x1b[43m" : "\x1b[100m"}${text}\x1b[49m`,
  bold: wrap("\x1b[1m"),
  accent: wrap("\x1b[36m"),
  muted: wrap("\x1b[90m"),
  dim: wrap("\x1b[2m"),
  success: wrap("\x1b[32m"),
  error: wrap("\x1b[31m"),
  warning: wrap("\x1b[33m"),
  selected: (text) => `${BG.selected}${text}\x1b[0m`,
  severity: (severity, text) => `\x1b[35;${severity.length}m${text}\x1b[0m`,
};

export const plain = (line: string): string => stripTerminalSequences(line);
