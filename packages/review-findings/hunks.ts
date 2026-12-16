/** Hunks of the diff the review is about, computed by the tool with git (the agent only gives locations). */
import { execFileSync } from "node:child_process";

import type { Finding } from "./schema.ts";

export interface Hunk {
  /** New-side range covered by the hunk (empty new side for a pure deletion: count 0). */
  newStart: number;
  newCount: number;
  header: string;
  lines: string[];
}

const REF = /^[A-Za-z0-9_][A-Za-z0-9_./~^@{}-]*$/;
export const isSafeRef = (ref: string): boolean => REF.test(ref) && !ref.includes("..");

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export function parseHunks(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  for (const line of diff.split("\n")) {
    const match = HUNK_HEADER.exec(line);
    if (match !== null) {
      hunks.push({
        newStart: Number(match[1]),
        newCount: match[2] === undefined ? 1 : Number(match[2]),
        header: line,
        lines: [],
      });
    } else if (hunks.length > 0 && /^[ +\-\\]/.test(line)) {
      hunks[hunks.length - 1]?.lines.push(line);
    }
  }
  return hunks;
}

/** `git diff -U3 base..head -- file`; undefined when git fails (bad ref, not a repo). The ref is validated, never passed as an option. */
export function computeHunks(cwd: string, base: string, head: string, file: string): Hunk[] | undefined {
  if (!isSafeRef(base) || !isSafeRef(head)) {
    return undefined;
  }
  try {
    const out = execFileSync("git", ["diff", "-U3", "--no-color", "--no-ext-diff", `${base}..${head}`, "--", file], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 16 * 1024 * 1024,
    });
    return parseHunks(out);
  } catch {
    return undefined;
  }
}

/** A range is anchored when it touches the new-side span of some hunk (a pure deletion anchors on its line). */
export function isAnchored(hunks: readonly Hunk[], startLine: number, endLine: number): boolean {
  return hunks.some((hunk) => {
    const last = hunk.newStart + Math.max(hunk.newCount, 1) - 1;
    return startLine <= last && endLine >= hunk.newStart;
  });
}

/** Ids of the findings whose range lies outside every hunk of their file (or whose file has no diff). */
export function unanchoredIds(cwd: string, base: string, head: string, findings: readonly Finding[]): string[] {
  const byFile = new Map<string, Hunk[] | undefined>();
  return findings
    .filter((finding) => {
      if (!byFile.has(finding.file)) {
        byFile.set(finding.file, computeHunks(cwd, base, head, finding.file));
      }
      const hunks = byFile.get(finding.file);
      return hunks === undefined || !isAnchored(hunks, finding.startLine, finding.endLine);
    })
    .map((finding) => finding.id);
}
