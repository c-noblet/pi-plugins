/** `before_agent_start` reconciler: keep `review_findings` out of the model's tool list when no human can answer. */
export const TOOL_NAME = "review_findings";

export interface Capabilities {
  hasUI: boolean;
  env: Readonly<Record<string, string | undefined>>;
}

export const toolAvailable = ({ hasUI, env }: Capabilities): boolean => hasUI && env.PI_REVIEW_HEADLESS !== "1";

/** The tool list to set, or undefined when it is already right (re-adding is left to pi's own tool set). */
export function reconcileTools(active: readonly string[], caps: Capabilities): string[] | undefined {
  return !toolAvailable(caps) && active.includes(TOOL_NAME) ? active.filter((name) => name !== TOOL_NAME) : undefined;
}
