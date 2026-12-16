/** Links the finding's path to the file at its line: pure helpers, no I/O. */
import { isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Absolute path of `file` when it lies inside `root` (the agent chooses `file`: nothing outside the checkout is read). */
export function resolveInside(root: string, file: string): string | undefined {
  const absolute = resolve(root, file);
  const rel = relative(resolve(root), absolute);
  return rel === "" || rel.startsWith("..") || isAbsolute(rel) ? undefined : absolute;
}

/**
 * Where a click on the path should go: `file://<absolute path>:<line>`. Verified by the Owner in pi inside Zed's
 * terminal: this is the form pi itself emits for markdown file links, and Zed opens it at the line. The path is
 * percent-encoded (so no control character or escape can end the OSC 8 sequence early); the `:line` suffix is not.
 */
export function fileLinkUrl(absolutePath: string, line: number): string {
  return `${pathToFileURL(absolutePath).href}:${Math.max(1, Math.floor(line))}`;
}

/** OSC 8 hyperlink around `text`. Terminals without OSC 8 support ignore the sequences. */
export function osc8(text: string, url: string): string {
  return `\u001b]8;;${url}\u001b\\${text}\u001b]8;;\u001b\\`;
}
