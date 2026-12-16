import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";

import { isToolCallEventType } from "@earendil-works/pi-coding-agent";
/**
 * Architecture-guidance auto-injection by file depth.
 *
 * Modeled on rpiv-pi's guidance injection
 * (https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-pi):
 * on every read/edit/write, walk from the project root down to the touched
 * file's directory and inject the NEAREST (deepest-wins) guidance file found
 * at any level, so a file in a deeply-nested module picks up that module's
 * own architecture notes instead of only the root AGENTS.md/CLAUDE.md.
 *
 * At each directory level (root -> touched file's dir), pick the first file
 * that exists, in this priority:
 *   1. AGENTS.md
 *   2. CLAUDE.md
 *   3. .rpiv/guidance/<matching-subpath>/architecture.md
 *
 * Depth 0 (the project root) skips AGENTS.md/CLAUDE.md there because Pi's own
 * context-file loader already surfaces the root file to every session; this
 * extension only adds value at deeper directories Pi doesn't walk for you,
 * plus the shadow-tree `.rpiv/guidance/` convention Pi doesn't know about at all.
 *
 * Delivered as a hidden custom message (`display: false`,
 * customType: "guidance-injection") so it reaches the model's context without
 * cluttering the visible transcript. Deduplicated per session (one injection
 * per resolved guidance file path), reset on session_start/session_compact.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const GUIDANCE_CANDIDATES = ["AGENTS.md", "CLAUDE.md"] as const;
const MAX_GUIDANCE_CHARS = 8000;

/** True when `target` is `root` itself or a descendant of it. */
function isWithinOrEqual(root: string, target: string): boolean {
  if (target === root) {
    return true;
  }
  const relPath = relative(root, target);
  return relPath !== "" && !relPath.startsWith(`..${sep}`) && relPath !== "..";
}

/** Resolve the touched path, if any, from a read/edit/write tool_call event's input. */
function touchedPath(event: ToolCallEvent): string | undefined {
  if (isToolCallEventType("read", event) || isToolCallEventType("edit", event) || isToolCallEventType("write", event)) {
    return event.input.path;
  }
  return undefined;
}

/** Directory to start walking from for a touched file path. */
function startDir(cwd: string, touched: string): string | undefined {
  const abs = resolve(cwd, touched);
  try {
    const st = statSync(abs);
    return st.isDirectory() ? abs : dirname(abs);
  } catch {
    // File may not exist yet (write to a new path) — walk from its parent dir.
    return dirname(abs);
  }
}

/** List of directories from root down to (and including) dir, in root-to-leaf order. */
function dirChain(root: string, dir: string): string[] {
  const rootAbs = resolve(root);
  const dirAbs = resolve(dir);

  // Touched file is outside the project root (e.g. an absolute path elsewhere
  // on disk) — nothing to walk, just consider the root itself.
  if (!isWithinOrEqual(rootAbs, dirAbs)) {
    return [rootAbs];
  }

  const chain: string[] = [];
  let current = dirAbs;
  chain.unshift(current);
  while (current !== rootAbs) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    } // filesystem root guard
    current = parent;
    chain.unshift(current);
  }
  return chain;
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return `${text.slice(0, max)}\n\n[...truncated, ${text.length - max} more characters]`;
}

/** Resolve the single nearest guidance file at `dir`, honoring the priority order. */
function guidanceFileAt(root: string, dir: string, isRoot: boolean): string | undefined {
  if (!isRoot) {
    for (const name of GUIDANCE_CANDIDATES) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  // .rpiv/guidance/<subpath-from-root>/architecture.md — checked at every
  // depth including root, since Pi's own loader has no knowledge of this
  // shadow-tree convention.
  const subpath = relative(root, dir);
  const guidancePath = join(root, ".rpiv", "guidance", subpath, "architecture.md");
  if (existsSync(guidancePath)) {
    return guidancePath;
  }
  return undefined;
}

export default function (pi: ExtensionAPI) {
  /** Guidance file paths already injected this session. Reset on start/compact. */
  let injected = new Set<string>();

  pi.on("session_start", async () => {
    injected = new Set();
  });

  pi.on("session_compact", async () => {
    injected = new Set();
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "read" && event.toolName !== "edit" && event.toolName !== "write") {
      return;
    }

    const touched = touchedPath(event);
    if (!touched) {
      return;
    }

    const root = ctx.cwd;
    const leaf = startDir(root, touched);
    if (!leaf) {
      return;
    }

    const chain = dirChain(root, leaf);

    // Pick at most one guidance file: the nearest (deepest) match wins.
    let chosen: string | undefined;
    for (let i = chain.length - 1; i >= 0; i--) {
      const dir = chain[i];
      if (dir === undefined) {
        continue;
      }
      const found = guidanceFileAt(root, dir, dir === resolve(root));
      if (found) {
        chosen = found;
        break;
      }
    }
    if (!chosen || injected.has(chosen)) {
      return;
    }

    let content: string;
    try {
      content = readFileSync(chosen, "utf8");
    } catch {
      return; // vanished between existsSync and read — skip silently
    }
    if (!content.trim()) {
      return;
    }

    injected.add(chosen);

    const relPath = relative(root, chosen) || chosen;
    pi.sendMessage({
      customType: "guidance-injection",
      display: false,
      content:
        `Guidance for this part of the codebase (${relPath}), nearest match for ` +
        `"${relative(root, touched) || touched}":\n\n${truncate(content, MAX_GUIDANCE_CHARS)}`,
      details: { path: chosen },
    });
  });
}
