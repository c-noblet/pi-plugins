import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envBool, envInt, envList, envNumber, envString, loadEnvFile, parseEnvFile } from "../../lib/env.ts";
import { applyEnvOverrides, defaultConfig, loadConfig, saveConfig } from "../config.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "hf-env-"));

test("parseEnvFile: comments, quotes, export, inline comment", () => {
	const r = parseEnvFile(`# c\nA=1\nexport B="two words"\nC='x # y'\nD=val # note\n\nbad line\n`);
	assert.deepEqual(r, { A: "1", B: "two words", C: "x # y", D: "val" });
});

test("loadEnvFile reads PI_CODING_AGENT_DIR/.env without overwriting", () => {
	const dir = tmp();
	writeFileSync(join(dir, ".env"), "FOO=file\nBAR=file\n");
	const env: Record<string, string | undefined> = { PI_CODING_AGENT_DIR: dir, FOO: "real" };
	loadEnvFile(env, true);
	assert.equal(env.FOO, "real");
	assert.equal(env.BAR, "file");
});

test("helpers parse and return undefined when unset/invalid", () => {
	const env = { T: "Yes", F: "off", X: "maybe", N: "2.5", I: "3", E: "", L: " a, b ,,c " };
	assert.equal(envBool("T", env), true);
	assert.equal(envBool("F", env), false);
	assert.equal(envBool("X", env), undefined);
	assert.equal(envBool("MISSING", env), undefined);
	assert.equal(envNumber("N", env), 2.5);
	assert.equal(envNumber("X", env), undefined);
	assert.equal(envInt("I", env), 3);
	assert.equal(envInt("N", env), undefined);
	assert.equal(envString("E", env), undefined);
	assert.deepEqual(envList("L", env), ["a", "b", "c"]);
	assert.equal(envList("E", env), undefined);
});

test("applyEnvOverrides overrides scalars, ignores invalid with names reported", () => {
	const bad: string[] = [];
	const c = applyEnvOverrides(defaultConfig(), {
		HANDSFREE_MODE: "full", HANDSFREE_SPEED: "1.5", HANDSFREE_NUM_THREADS: "99", HANDSFREE_LANGUAGE: "xx",
		HANDSFREE_AUTO_SEND: "no", HANDSFREE_DESTRUCTIVE_WORDS: "a,b", HANDSFREE_MODELS_STT_DIR: "/stt",
	}, bad);
	assert.equal(c.mode, "full");
	assert.equal(c.speed, 1.5);
	assert.equal(c.numThreads, 4);
	assert.equal(c.language, "auto");
	assert.equal(c.autoSend, false);
	assert.deepEqual(c.destructiveWords, ["a", "b"]);
	assert.equal(c.models.sttDir, "/stt");
	assert.deepEqual(bad.sort(), ["HANDSFREE_LANGUAGE", "HANDSFREE_NUM_THREADS"]);
});

test("loadConfig: env wins over JSON, warns on invalid env; file-level save does not persist env", () => {
	const p = join(tmp(), "c.json");
	writeFileSync(p, JSON.stringify({ mode: "full", speed: 2 }));
	const r = loadConfig(p, { HANDSFREE_SPEED: "3", HANDSFREE_NUM_STEPS: "0" });
	assert.equal(r.config.mode, "full");
	assert.equal(r.config.speed, 3);
	assert.match(r.warning ?? "", /HANDSFREE_NUM_STEPS/);
	assert.equal(loadConfig(p, {}).config.speed, 2);
	// consumers save the file-level config, never the env-applied one
	saveConfig({ ...loadConfig(p, {}).config, toggleKey: "f8" }, p);
	assert.equal(JSON.parse(readFileSync(p, "utf8")).speed, 2);
});
