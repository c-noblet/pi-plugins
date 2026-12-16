import type { Theme } from "@earendil-works/pi-coding-agent";

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { themePalette } from "../palette.ts";

const fakeTheme = (appearance: "dark" | "light"): Theme =>
  ({
    appearance,
    getColorMode: () => "truecolor",
    getFgAnsi: () => "\x1b[38;2;1;2;3m",
    bold: (text: string) => text,
    fg: (_color: string, text: string) => text,
    bg: (_color: string, text: string) => text,
  }) as unknown as Theme;

describe("palette buttons", () => {
  for (const appearance of ["dark", "light"] as const) {
    it(`${appearance}: the focused and chosen pills are filled from the theme, others are subdued`, () => {
      const palette = themePalette(fakeTheme(appearance));
      const focus = palette.button("focus", " Fix ");
      assert.ok(focus.startsWith("\x1b[48;2;1;2;3m"), "accent as background");
      assert.ok(focus.includes(appearance === "dark" ? "\x1b[30m" : "\x1b[97m"), "text colour readable on it");
      assert.ok(palette.button("chosen", " Fix ").startsWith("\x1b[48;2;1;2;3m"));
      assert.equal(palette.button("idle", " Fix "), " Fix ");
      assert.equal(palette.button("danger", " Fix "), " Fix ");
    });
  }
});
