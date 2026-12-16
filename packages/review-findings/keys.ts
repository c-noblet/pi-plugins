/** Key → reducer action for browse and confirmation modes (edit mode keys belong to the pi-tui Editor). */
import { decodeKittyPrintable, matchesKey } from "@earendil-works/pi-tui";

import type { Action } from "./state.ts";

export interface KeyContext {
  mode: "browse" | "confirmSubmit" | "confirmCancel";
  /** Visible rows of the sections area: PgUp/PgDn scroll one page. */
  pageSize: number;
  /** Largest valid scroll, as reported by the last render. */
  maxScroll: number;
}

const HALF = 2;

/** The typed character, whether the terminal sent it raw or as a Kitty CSI-u sequence. */
function typedChar(data: string): string | undefined {
  return decodeKittyPrintable(data) ?? (data.length === 1 && data >= " " ? data : undefined);
}

function routeBrowse(data: string, ctx: KeyContext): Action | undefined {
  if (matchesKey(data, "up")) {
    return { type: "move", delta: -1 };
  }
  if (matchesKey(data, "down")) {
    return { type: "move", delta: 1 };
  }
  if (matchesKey(data, "left")) {
    return { type: "cycle", delta: -1 };
  }
  if (matchesKey(data, "right")) {
    return { type: "cycle", delta: 1 };
  }
  if (matchesKey(data, "enter")) {
    return { type: "enter" };
  }
  if (matchesKey(data, "home")) {
    return { type: "jump", to: "first" };
  }
  if (matchesKey(data, "end")) {
    return { type: "jump", to: "last" };
  }
  if (matchesKey(data, "pageDown")) {
    return { type: "scroll", delta: ctx.pageSize, max: ctx.maxScroll };
  }
  if (matchesKey(data, "pageUp")) {
    return { type: "scroll", delta: -ctx.pageSize, max: ctx.maxScroll };
  }
  if (matchesKey(data, "ctrl+d")) {
    return { type: "scroll", delta: Math.ceil(ctx.pageSize / HALF), max: ctx.maxScroll };
  }
  if (matchesKey(data, "ctrl+u")) {
    return { type: "scroll", delta: -Math.ceil(ctx.pageSize / HALF), max: ctx.maxScroll };
  }
  if (matchesKey(data, "escape")) {
    return { type: "cancel" };
  }

  const typed = typedChar(data);
  switch (typed) {
    case "j":
      return { type: "move", delta: 1 };
    case "k":
      return { type: "move", delta: -1 };
    case "h":
      return { type: "cycle", delta: -1 };
    case "l":
      return { type: "cycle", delta: 1 };
    case "g":
      return { type: "jump", to: "first" };
    case "G":
      return { type: "jump", to: "last" };
    case "u":
      return { type: "clear" };
    // `x` stays an action shortcut (ignore), so the group fold is `z` (vim's fold key) and bulk ignore is `X`.
    case "z":
      return { type: "toggleAuto" };
    case "X":
      return { type: "ignoreAuto" };
    case "m":
      return { type: "toggleMore" };
    case "e":
      return { type: "editText" };
    case "n":
      return { type: "beginNote" };
    case "s":
      return { type: "submit" };
    case undefined:
      return undefined;
    default:
      return { type: "shortcut", letter: typed };
  }
}

export function routeKey(data: string, ctx: KeyContext): Action | undefined {
  switch (ctx.mode) {
    case "browse":
      return routeBrowse(data, ctx);
    case "confirmSubmit":
      return typedChar(data) === "s" || matchesKey(data, "enter") ? { type: "submit" } : { type: "dismiss" };
    case "confirmCancel":
      return matchesKey(data, "escape") ? { type: "cancel" } : { type: "dismiss" };
    default: {
      const unreachable: never = ctx.mode;
      return unreachable;
    }
  }
}
