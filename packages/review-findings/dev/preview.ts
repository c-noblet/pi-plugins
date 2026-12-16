/**
 * Dev tool: print the review screen with a real pi theme at a given size, no TUI needed.
 *   node dev/preview.ts [--width 120] [--height 40] [--theme dark] [--select 1] [--scope mr|local]
 *     [--keys f,x,r] (shortcut letters applied first) [--expand] (unfold the auto group) [--ignore-auto] [--more] (all sections) [--scroll 5] (sections scroll, in rows) [--plain]
 * Pi's install is resolved from PI_PREVIEW_PI_DIR (default: the current release under ~/.pi/agent/install).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { SCOPES } from "../actions.ts";
import { demoReview } from "../demo.ts";
import { plainPalette, themePalette } from "../palette.ts";
import { renderScreen } from "../render-screen.ts";
import { parseReview } from "../schema.ts";
import { initState, reduce, type Action } from "../state.ts";

const arg = (name: string, fallback: string): string => {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : (process.argv[index + 1] ?? fallback);
};

const installDir = join(homedir(), ".pi/agent/install");
const release = readFileSync(join(installDir, "current-version"), "utf8").trim();
const piDir =
  process.env.PI_PREVIEW_PI_DIR ??
  join(installDir, "releases", release, "node_modules/@earendil-works/pi-coding-agent");
const pi = await import(join(piDir, "dist/index.js"));
const themeModule = await import(join(piDir, "dist/modes/interactive/theme/theme.js"));

pi.initTheme(arg("theme", "dark"));
const theme = themeModule.getThemeByName(arg("theme", "dark"));
const oneOf = <T extends string>(values: readonly T[], value: string, fallback: T): T =>
  values.find((candidate) => candidate === value) ?? fallback;
const scope = oneOf(SCOPES, arg("scope", "mr"), "mr");
const parsed = parseReview(demoReview(scope));
if (!parsed.ok) {
  throw new Error(parsed.errors.join("\n"));
}

const actions: Action[] = [];
for (const letter of arg("keys", "").split(",").filter(Boolean)) {
  actions.push({ type: "shortcut", letter });
}
if (process.argv.includes("--expand")) {
  actions.push({ type: "toggleAuto" });
}
if (process.argv.includes("--ignore-auto")) {
  actions.push({ type: "ignoreAuto" });
}
actions.push({ type: "jump", to: "first" }, { type: "move", delta: Number(arg("select", "0")) });
if (process.argv.includes("--more")) {
  actions.push({ type: "toggleMore" });
}
const scrolled = Number(arg("scroll", "0"));
if (scrolled !== 0) {
  actions.push({ type: "scroll", delta: scrolled, max: 1e6 });
}
const state = actions.reduce(reduce, initState(parsed.review));

const palette = process.argv.includes("--plain") ? plainPalette : themePalette(theme);
const screen = renderScreen({
  state,
  width: Number(arg("width", "120")),
  height: Number(arg("height", "40")),
  palette,
  linkOf: (finding) => `file:///demo/${finding.file}:${finding.startLine}`,
});
console.log(screen.lines.join("\n"));
