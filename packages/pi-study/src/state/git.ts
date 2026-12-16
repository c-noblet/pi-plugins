import { execFile } from "node:child_process";

export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * The only door to git. The State repo code never spawns a process itself, so a
 * fallback (for example if the embedded git on a mobile device misbehaves) can replace this.
 */
export interface Git {
  run(cwd: string, args: readonly string[]): Promise<GitResult>;
}

/** Variables that would point git at another repository than the State repo folder. */
const INHERITED_GIT_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_NAMESPACE",
];

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of INHERITED_GIT_VARS) {
    delete env[name];
  }

  return env;
}

/** Runs the `git` found on PATH. No shell is involved, so it works under mksh too. */
export const systemGit: Git = {
  run(cwd, args) {
    return new Promise((resolve) => {
      execFile("git", [...args], { cwd, env: cleanEnv() }, (error, stdout, stderr) => {
        resolve({ ok: error === null, stdout, stderr });
      });
    });
  },
};
