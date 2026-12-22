/**
 * How the coordinator's own tools (`subagent`, `subagent_message`, ...) reach
 * the model, from `config.json` (`"toolExposure"`) or `PI_SUBAGENT_TOOL_EXPOSURE`.
 *
 * - `direct` (default): declared to the model in every request.
 * - `deferred`: registered with pi's `exposure: "deferred"`. The model does not
 *   see them in its tool list (fewer prompt tokens) and reaches them from a
 *   `codemode` script (`tools.subagent({...})`) or through `tool_search`.
 *
 * A subagent child always uses `direct`: its tool list is an explicit
 * allowlist and a child has no codemode to reach a deferred tool.
 */
import { readConfigValue, CONFIG_PATH } from "./peek.ts";

export type ToolExposure = "direct" | "deferred";

export const TOOL_EXPOSURE_ENV_VAR = "PI_SUBAGENT_TOOL_EXPOSURE";

function parseExposure(value: unknown): ToolExposure | undefined {
  return value === "direct" || value === "deferred" ? value : undefined;
}

/** Env, then config.json, then `direct`. An invalid value is ignored. Always `direct` inside a subagent. */
export function resolveToolExposure(
  env: Record<string, string | undefined> = process.env,
  configPath: string = CONFIG_PATH,
): ToolExposure {
  if (env.PI_SUBAGENT_NAME) {
    return "direct";
  }
  return (
    parseExposure(env[TOOL_EXPOSURE_ENV_VAR]?.trim()) ??
    parseExposure(readConfigValue(configPath, "toolExposure")) ??
    "direct"
  );
}
