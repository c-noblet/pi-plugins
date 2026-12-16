/** Edit a text in `$VISUAL` / `$EDITOR` while pi's terminal UI is suspended (Ctrl+G in the inline editor). */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_TEXT_CHARS, sanitizeText } from "./schema.ts";

export interface SuspendableTui {
  stop(): void;
  start(): void;
  requestRender(force?: boolean): void;
}

const DEFAULT_EDITOR = "vi";

export function editorCommand(env: Record<string, string | undefined>): string {
  for (const value of [env.VISUAL, env.EDITOR]) {
    if (value !== undefined && value.trim() !== "") {
      return value.trim();
    }
  }
  return DEFAULT_EDITOR;
}

/** Split a command line on whitespace, honouring simple single / double quotes (`code --wait "my profile"`). */
export function splitCommand(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of command) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || current !== "") {
        parts.push(current);
        current = "";
        started = false;
      }
    } else {
      current += char;
    }
  }
  if (started || current !== "") {
    parts.push(current);
  }
  return parts;
}

function runEditor(command: string, file: string): Promise<void> {
  const [program, ...args] = splitCommand(command);
  if (program === undefined || program === "") {
    return Promise.reject(new Error("external editor command is empty"));
  }
  return new Promise((resolve, reject) => {
    const child = spawn(program, [...args, file], { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`external editor exited with ${signal === null ? `code ${code}` : `signal ${signal}`}`));
    });
  });
}

/** Returns the edited text (one trailing newline removed), or rejects; the TUI is always restarted. */
export async function editExternally(tui: SuspendableTui, text: string): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "review-findings-"));
  const file = join(dir, "comment.md");
  let stopped = false;
  try {
    writeFileSync(file, text, "utf8");
    tui.stop();
    stopped = true;
    await runEditor(editorCommand(process.env), file);
    return sanitizeText(readFileSync(file, "utf8")).replace(/\n$/, "").slice(0, MAX_TEXT_CHARS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (stopped) {
      tui.start();
      tui.requestRender(true);
    }
  }
}
