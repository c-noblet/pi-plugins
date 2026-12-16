import { test } from "node:test";
import assert from "node:assert/strict";
import { parseStatusConfig } from "../pi-extension/subagents/status.ts";

test("config.json with only a backend key keeps the status line enabled", () => {
  assert.equal(parseStatusConfig({ backend: "rpc" }).enabled, true);
});

test("a malformed status key is still rejected", () => {
  assert.throws(() => parseStatusConfig({ status: "yes" }), /status must be an object/);
});
