#!/usr/bin/env node
/**
 * A stand-in coordinator for the orphan sweep test: spawns a fake rpc child that
 * ignores EOF, records its pid like the extension does, prints it, then waits to
 * be killed with SIGKILL.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnRpcChild, recordRpcPid } from "../../pi-extension/subagents/rpc.ts";

const here = dirname(fileURLToPath(import.meta.url));
const [dir, logFile, sessionFile] = process.argv.slice(2);
const child = spawnRpcChild({
  command: process.execPath,
  args: [join(here, "fake-rpc-child.mjs"), "--mode", "rpc"],
  env: { ...process.env, FAKE_IGNORE_EOF: "1" },
  logFile,
});
recordRpcPid(dir, child.pid, sessionFile);
console.log(child.pid);
setInterval(() => undefined, 1000);
