import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * /pull — install the latest (or a given) release of the pi config, then reload.
 *
 *   /pull               latest release
 *   /pull v1.0.12       specific version
 *   /pull --rollback    previous release
 *   /pull --mode phone  first install / change mode
 *
 * Pure Node (fetch + system `tar` + fs): no script is executed, so it works on
 * Android (companion app), where the config lives on shared storage that can't hold an
 * executable bit, and where `jq` and a real `bash` are missing.
 * Mirrors scripts/pi-pull (shipped as bin/pi-pull for shell use).
 */
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
const REPO = process.env.PI_REPO ?? "";

type Release = { tag_name: string; assets: { name: string; url: string }[] };

const read = (p: string) => readFileSync(p, "utf8").trim();
const readOpt = (p: string) => (existsSync(p) ? read(p) : undefined);

function parseArgs(args: string): { version: string; mode?: string; rollback: boolean } {
  const t = args.trim() ? args.trim().split(/\s+/) : [];
  let version = "latest";
  let mode: string | undefined;
  let rollback = false;
  for (let i = 0; i < t.length; i++) {
    const arg = t[i] ?? "";
    if (arg === "--rollback") {
      rollback = true;
    } else if (arg === "--mode") {
      mode = t[++i];
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown flag ${arg}`);
    } else {
      version = arg;
    }
  }
  return { version, mode, rollback };
}

function run(cmd: string, argv: string[], cwd?: string): Promise<void> {
  return new Promise((done, fail) =>
    execFile(cmd, argv, { cwd, timeout: 10 * 60_000 }, (err, _out, stderr) =>
      err ? fail(new Error(`${cmd} ${argv[0] ?? ""} failed: ${stderr.trim() || err.message}`)) : done(),
    ),
  );
}

function removeEmptyDirs(dir: string): void {
  if (!existsSync(dir)) {
    return;
  }
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory()) {
      continue;
    }
    const sub = join(dir, e.name);
    removeEmptyDirs(sub);
    if (readdirSync(sub).length === 0) {
      rmdirSync(sub);
    }
  }
}

async function install(args: string): Promise<string> {
  const { version, mode: modeArg, rollback } = parseArgs(args);
  if (!REPO && !rollback) {
    throw new Error("PI_REPO is not set (GitHub repo as owner/name that publishes the release assets)");
  }
  const R = join(AGENT_DIR, ".release");
  mkdirSync(R, { recursive: true });
  if (existsSync(join(AGENT_DIR, ".git"))) {
    throw new Error(`refusing: ${AGENT_DIR} is the source checkout (.git). Use a separate install dir.`);
  }
  const mode = modeArg ?? readOpt(join(R, "mode"));
  if (!mode) {
    throw new Error("first install needs --mode desktop|phone");
  }
  const oldVer = readOpt(join(R, "version")) ?? "none";
  const token = process.env.GITHUB_TOKEN || readOpt(join(AGENT_DIR, "secrets", "github-token")) || "";
  const headers: Record<string, string> = { "User-Agent": "pi-pull" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  // Scratch dir inside the agent dir: os.tmpdir() isn't reliable on Android.
  const tmp = mkdtempSync(join(R, "tmp-"));
  try {
    let file: string;
    if (rollback) {
      file = join(R, "previous.tgz");
      if (!existsSync(file)) {
        throw new Error("no previous release saved");
      }
    } else {
      const path = version === "latest" ? "releases/latest" : `releases/tags/${version}`;
      const res = await fetch(`https://api.github.com/repos/${REPO}/${path}`, { headers });
      if (!res.ok) {
        throw new Error(`GitHub API ${res.status} on ${path}`);
      }
      const meta = (await res.json()) as Release;
      const asset = meta.assets.find((a) => a.name.startsWith(`pi-config-${mode}-`));
      if (!asset) {
        throw new Error(`no ${mode} asset in release ${meta.tag_name}`);
      }
      if (meta.tag_name === oldVer && version === "latest") {
        return `already on ${meta.tag_name}`;
      }
      const dl = await fetch(asset.url, { headers: { ...headers, Accept: "application/octet-stream" } });
      if (!dl.ok) {
        throw new Error(`download failed: HTTP ${dl.status}`);
      }
      file = join(tmp, "rel.tgz");
      writeFileSync(file, Buffer.from(await dl.arrayBuffer()));
    }

    const next = join(tmp, "new");
    mkdirSync(next);
    await run("tar", ["-xzf", file, "-C", next]);
    const newVer = read(join(next, ".release", "version"));
    if (read(join(next, ".release", "mode")) !== mode) {
      throw new Error("asset is for another mode");
    }

    // keep the current tarball for rollback
    if (!rollback && existsSync(join(R, "current.tgz"))) {
      cpSync(join(R, "current.tgz"), join(R, "previous.tgz"), { force: true });
    }
    // remove files the old release shipped that the new one doesn't
    const oldManifest = readOpt(join(R, "manifest"));
    if (oldManifest) {
      const keep = new Set(read(join(next, ".release", "manifest")).split("\n"));
      for (const f of oldManifest.split("\n")) {
        if (f && !keep.has(f)) {
          rmSync(join(AGENT_DIR, f), { force: true });
        }
      }
    }
    for (const d of ["skills", "extensions", "templates"]) {
      removeEmptyDirs(join(AGENT_DIR, d));
    }
    cpSync(next, AGENT_DIR, { recursive: true, force: true });
    cpSync(file, join(R, "current.tgz"), { force: true });

    // local deps of extensions (node_modules aren't shipped)
    const extDir = join(AGENT_DIR, "extensions");
    for (const e of existsSync(extDir) ? readdirSync(extDir, { withFileTypes: true }) : []) {
      const d = join(extDir, e.name);
      if (!e.isDirectory() || !existsSync(join(d, "package.json")) || existsSync(join(d, "node_modules"))) {
        continue;
      }
      await run("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund"], d).catch(() =>
        run("npm", ["install", "--omit=dev", "--no-audit", "--no-fund"], d),
      );
    }
    // billion-context lives outside the agent dir: merge shipped overrides into its XDG config
    const bcSrc = join(AGENT_DIR, "billion-context.pi.json");
    if (existsSync(bcSrc)) {
      const bc = join(
        process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "billion-context",
        "billion-context.json",
      );
      mkdirSync(dirname(bc), { recursive: true });
      const cur = existsSync(bc) ? JSON.parse(read(bc)) : {};
      writeFileSync(bc, `${JSON.stringify(deepMerge(cur, JSON.parse(read(bcSrc))), null, 2)}\n`);
    }
    // rpiv-ask-user-question reads its XDG config: merge the shipped collapseKey (default ctrl+] is unreachable on AZERTY)
    const aqSrc = join(AGENT_DIR, "rpiv-ask-user-question.pi.json");
    if (existsSync(aqSrc)) {
      const aq = join(
        process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
        "rpiv-ask-user-question",
        "config.json",
      );
      mkdirSync(dirname(aq), { recursive: true });
      const cur = existsSync(aq) ? JSON.parse(read(aq)) : {};
      writeFileSync(aq, `${JSON.stringify(deepMerge(cur, JSON.parse(read(aqSrc))), null, 2)}\n`);
    }
    return `pi config: ${oldVer} → ${newVer} (${mode}). Restart pi to apply.`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function deepMerge(a: unknown, b: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(a) || !isObj(b)) {
    return b;
  }
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = k in a ? deepMerge(a[k], v) : v;
  }
  return out;
}

export default function (pi: ExtensionAPI) {
  pi.registerCommand("pull", {
    description: "Install the latest pi config release (or /pull <version>, --rollback)",
    handler: async (args, ctx) => {
      ctx.ui.notify("Pulling pi config…", "info");
      let out: string;
      try {
        out = await install(args);
      } catch (e) {
        return ctx.ui.notify(`pi-pull failed: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
      ctx.ui.notify(out, "info");
      if (/→/.test(out)) {
        await ctx.reload();
      }
    },
  });
}
