/**
 * Auto-name sessions so /resume is searchable.
 * - After the first agent run, asks the current model for a short title (fallback: first prompt, truncated).
 * - Re-titles once after the 6th user message (topic often drifts/clarifies).
 * - Re-titles after every compaction (auto names only).
 * - Titles are generated with the current model, or with PI_SESSION_TITLE_MODEL ("provider/model-id",
 *   also via ~/.pi/agent/.env) when set, e.g. a cheaper model. Falls back to the current model if not found.
 * - Subagent sessions (PI_SUBAGENT_NAME set) get a "subagent: " prefix.
 * - /retitle forces a refresh. Manually named sessions are never overwritten (except by /retitle).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { envString, loadEnvFile } from "../lib/env.ts";

const SYSTEM =
  "You write short titles for coding-agent conversations. Reply with ONLY a title: 3-8 words, no quotes, no trailing punctuation, specific enough to find later.";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((c: any) => c?.type === "text")
          .map((c: any) => c.text)
          .join("\n")
      : "";

function collect(ctx: ExtensionContext) {
  const msgs: { role: string; text: string }[] = [];
  for (const e of ctx.sessionManager.getBranch() as any[]) {
    if (e.type !== "message") {
      continue;
    }
    const role = e.message?.role;
    if (role !== "user" && role !== "assistant") {
      continue;
    }
    const text = textOf(e.message.content).trim();
    if (text) {
      msgs.push({ role, text });
    }
  }
  return msgs;
}

const clean = (s: string) =>
  s
    .replace(/^["'`#\s]+|["'`.\s]+$/g, "")
    .replace(/\s+/g, " ")
    .slice(0, 80);

const PREFIX = process.env.PI_SUBAGENT_NAME ? "subagent: " : "";
const withPrefix = (n: string) => (PREFIX && !n.startsWith(PREFIX) ? PREFIX + n : n);

function titleModel(ctx: ExtensionContext) {
  const cur = ctx.model;
  loadEnvFile();
  const [provider, ...rest] = (envString("PI_SESSION_TITLE_MODEL") ?? "").split("/");
  const id = rest.join("/");
  if (provider && id) {
    return ctx.modelRegistry.find(provider, id) ?? cur;
  }
  return cur;
}

export default function (pi: ExtensionAPI) {
  let lastAutoName: string | undefined;
  let retitled = false;
  let busy = false;

  const isAuto = () => {
    const cur = pi.getSessionName();
    return !cur || cur === lastAutoName;
  };

  async function title(ctx: ExtensionContext, force = false) {
    if (busy || (!force && !isAuto())) {
      return;
    }
    const msgs = collect(ctx);
    const firstUser = msgs.find((m) => m.role === "user")?.text;
    if (!firstUser) {
      return;
    }
    busy = true;
    try {
      let name = clean(firstUser.split("\n")[0] ?? "").slice(0, 60);
      try {
        const convo = msgs
          .slice(0, 8)
          .map((m) => `${m.role.toUpperCase()}: ${m.text.slice(0, 600)}`)
          .join("\n\n");
        const model = titleModel(ctx);
        if (model) {
          const res = await ctx.modelRegistry.complete(
            model,
            {
              systemPrompt: SYSTEM,
              messages: [
                {
                  role: "user",
                  content: [{ type: "text", text: `<conversation>\n${convo}\n</conversation>` }],
                  timestamp: Date.now(),
                },
              ],
            },
            { cacheRetention: "none" },
          );
          const t = clean(textOf(res.content).split("\n")[0] ?? "");
          if (t) {
            name = t;
          }
        }
      } catch {
        /* keep fallback */
      }
      if (!name) {
        return;
      }
      name = withPrefix(name);
      lastAutoName = name;
      pi.setSessionName(name);
    } finally {
      busy = false;
    }
  }

  pi.on("session_start", () => {
    lastAutoName = undefined;
    retitled = false;
  });

  pi.on("agent_end", async (_e, ctx) => {
    if (!pi.getSessionName()) {
      return void (await title(ctx));
    }
    if (!retitled && isAuto() && collect(ctx).filter((m) => m.role === "user").length >= 6) {
      retitled = true;
      await title(ctx);
    }
  });

  pi.on("session_compact", async (_e, ctx) => {
    await title(ctx);
  });

  pi.registerCommand("retitle", {
    description: "Regenerate the session name from the conversation",
    handler: async (_a, ctx) => {
      await title(ctx, true);
      ctx.ui.notify(`Session: ${pi.getSessionName() ?? "(none)"}`, "info");
    },
  });
}
