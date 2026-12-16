/** Append-only diagnostics for the review screen: a crash while rendering otherwise leaves the tool call hanging silently. */
import { appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LOG_FILE = join(homedir(), ".pi", "agent", "review-findings.log");

export function debugLog(event: string, detail?: unknown): void {
  try {
    const extra =
      detail instanceof Error
        ? ` ${detail.stack ?? detail.message}`
        : detail === undefined
          ? ""
          : ` ${JSON.stringify(detail)}`;
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${event}${extra}\n`);
  } catch {
    // diagnostics must never break the tool
  }
}
