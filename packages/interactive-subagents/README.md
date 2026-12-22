# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), each running headless as a `pi --mode rpc` child process. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

> **Migration note:** the ghostty backend (one terminal window per subagent), `ask_question`, `ask_user` and `cli: claude` agents were removed. `PI_SUBAGENT_BACKEND` and the `"backend"` key of `config.json` are ignored (one warning at start): delete them.

## How it works

`subagent()` returns immediately. The sub-agent runs as a separate `pi --mode rpc` process. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel; they run concurrently and steer results back independently as each finishes.

## How a subagent runs

- **Only `pi` on `PATH` is needed.** The task is sent to the child as a prompt (RPC mode rejects `@file` arguments); the context file under `artifacts/<sessionId>/context/` is still written as an audit trail. Child stderr goes to `artifacts/<sessionId>/subagent-logs/<name>-<id>.log`.
- **A run ends at `agent_settled`.** The result arrives as a `subagent_result` steer message. All agents are treated as autonomous: there is no window for a human to type into, including agents with `auto-exit: false`.
- **Steering does not interrupt.** `subagent_message` on a running sub-agent queues the message into the live run (see [Messaging](#messaging)).
- **The process outlives its run.** After the result is delivered the child stays alive and idle for 10 minutes (`PI_SUBAGENT_RPC_IDLE_TTL_MS`, milliseconds). A follow-up within that time goes to the same process: no restart, no history replay. After it, `subagent_message` cold-resumes the same session file. Idle children do not count against the concurrency cap (3 running).
- **Questions block instead of closing the session** (see [Asking questions](#asking-questions)).
- **Cleanup.** Children get their own process group. On `session_shutdown` they are stopped (abort, stdin EOF, SIGTERM after 2 s, SIGKILL after 4 s). pi exits a child on stdin EOF, so a crashed parent leaves nothing behind in the normal case. For a child stuck in a long tool call, every `session_start` sweeps one per-user directory (`~/.pi/agent/subagent-pids/`, mode 700, override with `PI_SUBAGENT_PID_DIR`) that holds one record per live child (pid, start time, coordinator pid). It kills a child only when its coordinator is gone, the pid still has the recorded start time (a reused pid is left alone) and its command line is `pi --mode rpc`. It reads `/proc`, so it works on Linux only. This reaches children of other sessions too.
- **Limits.** A single stdout line from a child over 16 MB (`MAX_LINE_CHARS` in `rpc.ts`) fails the run with an explicit error and the child is stopped. `artifacts/` (task text, system prompts, logs) is created with mode 700.
- **Environment a child receives.** The whole coordinator environment, provider API keys and tokens included (the child needs them to call its model, and they are not filtered by policy), plus `PI_CODING_AGENT_DIR`, `PI_SUBAGENT_NAME`, `PI_SUBAGENT_SESSION`, `PI_SUBAGENT_ID`, `PI_SUBAGENT_ACTIVITY_FILE` and `PI_SUBAGENT_PROXY_TOOLS`. `PI_SUBAGENT_ALLOWED` and `PI_SUBAGENT_AGENT` are never inherited: they are set from the child's own agent file (spawn list, agent name) or absent. A child with `bash` can read the rest, so give `bash` only to agents you trust with those secrets.
- **Launch warnings.** A tool in an agent's list whose extension file is missing, or an unreadable `settings.json` (which hides the model's provider extension), is not dropped silently: the coordinator shows a warning and writes `[subagent launch] MISSING tool extension: <tool> <path>` (or `UNREADABLE settings: …`) at the top of the child's log.

Limits: held (`noWake`) messages and message ids live in the coordinator's memory only, at most 20 held per child; a progress note is cut at 500 characters and shown for 60 seconds; no `/subagents` command and no attach; the in-widget peek is described below.

## Stale extension alert

pi loads an extension once per process, so after an install or `/pull` a running session keeps the old code while its children load the new files. The extension stamps itself at load (`package.json` version plus the newest mtime of `pi-extension/subagents/*.ts`). Before every spawn, and from the widget at most every 5 minutes, it compares that stamp with the files on disk. On a change it shows one warning ("installed interactive-subagents changed since this session started: restart pi to load it", once per distinct change) and adds a `[subagent launch] STALE: …` line to the child's log.

## Tests and the real smoke

`npm test` preloads `test/setup.mjs`, which deletes every `PI_*` variable, so results do not depend on the session that runs them (the worker env sets `PI_SUBAGENT_ALLOWED`, `PI_SUBAGENT_NAME`, …). `ci/smoke-real.sh` (repo root, opt-in, costs two or three haiku calls) starts a real `pi --mode rpc` coordinator with this extension and a real child, and checks that the child's proxied `ask_user_question` ran through the real tool file in the coordinator and that the real result came back. `scripts/release.sh` runs the extension tests and prints a reminder to run it.

## Peeking into a running subagent

The Subagents box can expand a row in place to show that child's conversation, live, without leaving the main session.

```
╭─ Subagents ─────────────── 1 running · ↑↓ ⏎ j/k PgUp/Dn f t r a esc ─╮
│▾⟳ 00:12  planner (worker)                      active · streaming 2s │
│   ┆ you Find the bug in parser.ts                                    │
│   ┆ thinking, 4 earlier lines hidden (t)                             │
│   ┆   …the last three lines of the thinking, dimmed                  │
│   ┆ I'll read the file first.                                        │
│   ┆ tool read path=src/parser.ts                                     │
│   ┆   result: export function parse(input: string) {                 │
╰──────────────────────────────────────────────────────────────────────╯
```

- **What is shown, in order:** user and steer messages (`you …`, or `steer: …`), assistant text (streamed, wrapped), thinking blocks (a dimmed `thinking` header, last 3 lines, `t` shows all), tool calls on one line (`tool name key=value`) with a 1-2 line result preview (`result: …`, or `error: …`), and the pending question (`question …`) with its options last. The leading words are dimmed; there are no icons or emoji in the excerpt. A thinking block the provider returns without content (claude-bridge at thinking `off` sends an empty signed block) shows as `thinking (hidden by provider)`. Kept as they were: the collapsed row's status glyph (`⟳`, `○`), the cursor/expand marks (`›`, `▾`), and the left gutter `┆` with `↑`/`↓` for lines hidden above/below.
- **Sources:** an rpc child is updated live from its event stream (`message_update` text/thinking deltas, `message_end`, `tool_execution_*`). A child whose stream ended is read from its session JSONL tail (last 256 KB), re-read at most once per second, no extra process.
- **Focus:** press `Ctrl+Alt+W` (change it with `PI_SUBAGENT_PEEK_KEY` or `"peekKey"` in `config.json`, e.g. `"ctrl+alt+k"`). The cursor row is marked `›`. Press the shortcut again or `Esc` to give the keyboard back to the editor.
- **While focused:** `↑`/`↓` move between rows, `Enter` expands or collapses. On an expanded row: `j`/`k` scroll a line, `PageUp`/`PageDown` a page, `Home`/`End` (or `G`) jump to the start or the newest line, `f` stops or resumes following, `t` shows whole thinking blocks, `r` opens a quick reply (steers the live child after its current tool call), `a` answers the question it is blocked on with the same dialog as `/answer`. The view follows the newest line by default; scrolling up stops following, reaching the end resumes it. `↑`/`↓` in the gutter mark lines above/below the window. Every other key is swallowed while focused so it cannot type into the editor behind the box. `Ctrl+C` always passes through.
- **Not focused:** the listener consumes nothing. The editor keeps every key. The box looks exactly as before until a row is expanded.
- **Model:** each widget row shows the child's model, dim, just left of the status (`(anthropic) claude-opus-4-5 · medium · active · bash 2s`: provider in parentheses, full model id, thinking level, all joined by the same ` · `, omitted when `off` or unknown). It starts as the `--model`/thinking passed at spawn, then follows what the child reports (`get_state`, then each assistant message). Narrow widths drop the `(provider)` first, then the `· thinking`, then the model; the name and status stay. An expanded row starts with `modèle: claude-opus-5-5 (claude-bridge), réflexion: medium`, shortened the same way (thinking, then provider).
- **Height:** an expanded row gets 16 lines (`PI_SUBAGENT_PEEK_LINES` or `"peekLines"` in `config.json`, minimum 4). Several expanded rows share a 32-line cap (never below 4 each); rows that do not fit show `(no room: collapse another row)`. `status.lineLimit` only limits transition messages and is unrelated.
- **Mouse:** pi routes mouse events to widgets only in fullscreen mode (its default; regular mode leaves the mouse to the terminal). In fullscreen a left click on a row expands or collapses it. The extension never enables mouse reporting itself, so text selection is unchanged. Not verified in a live TUI yet; the keyboard path is the reference.

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent as a `pi --mode rpc` child (async) |
| `subagent_message` | Message a sub-agent by name: steers or queues into the live run, or resumes a finished one. Options: `noWake`, `cancel`, `supersedes` (see [Messaging](#messaging)) |
| `subagents_list` | List available agent definitions |
| `subagent_answer` | Read or answer the question a sub-agent is blocked on |
| `report_progress` | *(sub-agent sessions)* Tell the parent what you are doing, without stopping (see [Progress updates](#progress-updates)) |
| `ask_user_question` | *(sub-agent sessions)* Ask one or more questions (choices, free text, previews); the real rpiv form opens in the coordinator, the child blocks until answered. Every restricted sub-agent gets it automatically; `no-ask: true` in the agent file opts out |

Commands: `/subagent <agent> <task>` spawns directly. `/answer [name]` answers a pending rpc question (see below).

### Spawning

```typescript
subagent({ agent: "scout", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the widget row. Must be unique — duplicates are auto-suffixed (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `thinking` | enum | agent's `thinking`, else session default | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`. Passed to the child as `--model <model>:<level>`, or `--thinking <level>` when no model is set. |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |

**Cost cap.** A subagent can never spawn on a strictly more expensive model than the coordinator that spawned it — whether from the `model` override, the agent's frontmatter default, or a resume/steer replaying its original model. "More expensive" is per-token input+output price; if the requested model can't be priced (unknown provider/model, or no model registry available), the request is allowed through unchanged. Violations are silently clamped down to the coordinator's own model, not rejected.

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "scout", message: "Also check the auth middleware" });
```

- **Running** — nothing is interrupted. The message is queued into the live run: `mode: "steer"` (default) delivers it after the current tool call, `mode: "follow_up"` when the run would otherwise stop. The result still arrives once, when the run ends.
- **Finished, process still alive** (within the idle TTL) — the message goes straight to the same process.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

- **`noWake: true`** — do not wake an idle or finished child. A running child is already awake and gets the message as usual (`status: "queued"`). For a finished child, whether its process is still alive or already gone (cold), nothing is sent and no process starts: the message is held in the coordinator (`status: "held"`, with a `messageId`) and delivered in front of the next `subagent_message` to that name that does start or continue a run, as numbered `[held message i of n]` paragraphs before the new text. Limits: held messages are not persisted: they live in the memory of the pi session only (lost on exit or restart, nothing is written to disk or to the child's session file), at most 20 messages and 256 KB per child and 100 children at once, cleared when the session shuts down, and a name that is unknown is refused as without `noWake`. If the delivery fails (for example a missing session file) the held messages stay queued.

- **`cancel: true`** — stops a RUNNING child: the run is aborted, the process stopped through the normal cleanup (abort, stdin EOF, SIGTERM, SIGKILL) and one `subagent_result` arrives with `outcome: "cancelled"` (text `Sub-agent "x" cancelled`, not a failure). The tool reply is `status: "cancelling"`. The session file is kept: a later `subagent_message` cold-resumes it. For an idle or finished child there is nothing to cancel (`status: "idle"`); only its held messages are dropped. `cancel` cannot be combined with `message`. A cancelled subagent's own children are not cancelled one by one: they are stopped when it shuts down.
- **`supersedes: "<messageId>"`** — every accepted message returns a `messageId` (`m1`, `m2`, …). Passing it on a new message to the same child replaces the earlier one. A message still held by `noWake` is dropped and never delivered (`supersedes.outcome: "dropped"`). A message already delivered (steered into a running child, or flushed with a later message) cannot be withdrawn: the outcome is `cancellation_requested`, the reply says so, and the new message reaches the child with a first line saying it replaces the earlier one (quoted, 80 characters), so the child can treat it as a correction. An id that is unknown for that child gives `unknown`; the new message is still sent. The ids are remembered in memory, the last 200 delivered ones.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### Progress updates

A child can call `report_progress({ message })` while it works. The call returns at once and the child keeps going (fire-and-forget). It is not a way to hand in the final result: that stays the child's last message.

- The coordinator shows the latest note as a dim `↳` line under the child's row for 60 seconds, and steers a `subagent_progress` message into the conversation with `triggerTurn: false`. A note never starts a turn, whether the coordinator is idle or busy; the model reads it at its next turn. The final result keeps waking the coordinator as before.
- Through a nested chain (coordinator → goal-runner → planner) each hop forwards the note up as a status entry with its child's name in front, so the coordinator sees `planner: reading the schema` on the goal-runner's row.
- A note is untrusted child text. The coordinator strips terminal escape sequences and control characters, cuts it at 500 characters and flattens its whitespace, then steers it quoted and labelled as written by the child. At most one note per child is steered every 2 seconds; a burst keeps its latest note (the widget line always updates).
- The tool is added to every restricted child's allowlist, like `ask_user_question`.

### Asking questions

A question does not end the session. Each child logs a `child tools: active [...] / registered [...]` line at start. `ask_user_question` (below) opens a form in the coordinator; the child blocks inside the tool call until the parent answers, then continues in the same session and process.

`ask_user_question` and `review_findings` need a real terminal, so an rpc child gets proxy tools of the same names (see "Rich tools in rpc children"). `ask_user_question` is added to every restricted child's tool list even when the agent file does not name it; set `no-ask: true` in the agent frontmatter to opt out. Dialogs from third-party extensions are still forwarded to the parent as select/input/confirm/editor requests.

What the parent sees when a child asks:

- The widget row turns into `? 01:12  worker  asks: <first 60 characters>`, and the status becomes `needs_input` (not `stalled`).
- `parked-questions` shows a footer badge and sends a `notify-send` notification. `/parked` lists the full text and the options.
- In the top-level TUI the answer dialog opens by itself (see below). Nothing is injected into the coordinator model's context.

Auto-answer: in the top-level coordinator TUI (`ctx.hasUI` and mode `tui`) a pending question opens its dialog as soon as it arrives (select, confirm, input or editor, with the unmodified title, options and chain label). One dialog at a time: questions that arrive meanwhile queue in arrival order and the next opens right after an answer. The badge, widget and `notify-send` fire as before. The dialog never touches the text in the main editor. Esc keeps the question pending and it is not reopened automatically (no loop); it stays in the queue and the badge, and `/answer` reaches it. The select dialog's "Decline" entry sends `cancelled` to the child. If the question is answered another way (`subagent_answer`, `/answer`, the child ended), the open dialog is dismissed and a late answer is discarded. rpc children never open dialogs; they forward upward. Turn it off with `PI_SUBAGENT_AUTO_ANSWER=0` or `"autoAnswer": false` in `config.json` (env wins): questions then only wait for `/answer`. `subagent_answer` only answers plain questions (select, input, editor): yes/no confirmations, interactive forms (`ask_user_question`, `review_findings`) and questions worded as a permission or safety decision (allow, approve, delete, trust, …) are refused in code and left to `/answer`.

Manually:

- `/answer [name]` opens the matching dialog in the parent TUI (select, confirm, input or editor) with the unmodified question as title. With several pending questions and no name it lists them oldest first. Cancelling the dialog keeps the question pending. The select dialog ends with a "Decline" entry, and `/answer --decline [name]` does the same for any kind: the child receives no answer and continues.
- `subagent_answer({ name })` returns the pending question and options. `subagent_answer({ name, answer })` answers it (a select needs one of the offered options verbatim; a confirm needs yes/no). The model should only use it for questions it can decide itself.

Questions from one child are answered in the order they were asked; questions from several children queue oldest first.

#### Rich tools in rpc children

An rpc child has no TUI, so the multi-question `ask_user_question` (rpiv package) and `review_findings` (this repo) cannot draw their UI there. When an agent's tool list contains either name, the rpc child loads the real extension (`npm/node_modules/@juicesharp/rpiv-ask-user-question/index.ts`, `extensions/review-findings/index.ts` under the agent dir) with pi's own loader. At `session_start`, `subagent-done.ts` reads the tool's description, guidelines and parameter schema from `pi.getAllTools()` and registers a proxy of the same name over it, so the model sees the real tool and the real `execute` never runs. If the real extension is not found, the child logs one warning to its stderr log, sends a `notify` warning to the parent, and registers a stub that tells the model the tool is unavailable. The parent tells the child which proxies to register through `PI_SUBAGENT_PROXY_TOOLS`.

Calling a proxy sends an `editor` dialog whose `prefill` is a JSON envelope `{"piProxyTool":1,"tool":…,"params":…}` with the model's parameters untouched. The coordinator recognises it and treats it like any other pending input (`needs_input`, badge, notify-send, queue, auto-open). Instead of a generic dialog it runs the real tool in its own TUI with `executeTool()` and answers with the tool result as JSON; the child's proxy returns that as its own tool result, so the model sees exactly what it would have seen in a TUI. The coordinator keeps the context of its latest `subagent` / `subagent_message` call to reach `executeTool()`, so the real tools must be in the coordinator's own tool list.

- **How the coordinator runs the real tool (generic, no per-tool code):** a child may call any tool in the proxy list; the call is forwarded and the coordinator runs the same real tool, with its real UI, then returns its unchanged result. `ctx.executeTool()` cannot do this (it refuses tools that are not `direct`, and `ask_user_question` is `model-only`), and pi's public API exposes no other extension's `execute`. So `real-tools.ts` loads the extension file that registers the tool (listed per tool, see below) and runs its default export against a pi whose `registerTool` only records the definition (every other registration is dropped, so nothing is registered twice). It then calls that definition's own `execute(id, params, signal, undefined, ctx)` with the coordinator's ctx: the rich `ctx.ui.custom` UI in a TUI, the tool's own rpc dialogs when the coordinator runs in rpc mode. The only thing relied on is that a dynamic `import()` from this extension goes through pi's jiti, which is how pi loads it; there is no pi internal and no version check. If the file cannot be loaded or throws, the child gets `<tool> could not be opened in the coordinator: <reason>`, the human gets a warning, and the child log has a `[proxy ui] … FAILED` line. There is no plain-dialog fallback. The child log records the path taken: `[proxy ui] <tool>: real tool execute in the coordinator (ctx.mode=tui|rpc)`.
- **Which tools are proxied:** `ask_user_question` (rpiv-ask-user-question) and `review_findings` by default. Add more in `config.json`: `"proxyTools": { "my_tool": "extensions/my-tool/index.ts" }` (path relative to the agent dir, or absolute; the file must register the tool in its default export). A child only gets tools that are also in its `tools:` allowlist.
- **Editor draft:** while the real UI is open the main editor is replaced (`ctx.ui.custom` in the editor slot, or an overlay when another overlay is up). pi saves the editor text before and restores it after, so a draft survives (verified in a real TUI). Keys typed while the UI is open go to the UI, so type the draft first; an auto-opened question can still catch a few keystrokes you were typing.
- **Diagnosing a missing tool:** each rpc child's log (`artifacts/<sessionId>/subagent-logs/<name>-<id>.log`) starts with `[subagent launch] … PI_SUBAGENT_PROXY_TOOLS=… argv: …` (written by the coordinator) and, at `session_start`, `proxy tools registered: [...] / active: [...] / missing: [...] (PI_SUBAGENT_PROXY_TOOLS=…)` (written by the child). `PI_SUBAGENT_PROXY_TOOLS=unset` means the coordinator did not send the variable: it still runs an older interactive-subagents. pi loads extensions once per process, so after an install or `/pull` the coordinator session must be restarted; only children pick up the new files.
- Closing the real UI without answering (Esc) keeps the question pending, as for every dialog. `/answer --decline` gives the child "The developer declined to answer".
- `subagent_answer` cannot answer a proxied call (it needs the developer's UI); it says so.
- Nested chains forward the envelope unchanged (`prefill` passes every hop), with the usual `[child via parent]` title line.
- With an unrestricted tool list (no allowlist) the real extensions load in the child and no proxy is registered.

Nested chains (coordinator → goal-runner → planner): a question from a grandchild reaches the human without a model in between. A process that is itself an rpc subagent (`PI_SUBAGENT_NAME` set, rpc mode) does not park its children's questions. It forwards each one through its own `ctx.ui` (same method, options, placeholder, prefill), with a first title line `[planner via goal-runner]` added in front of the unmodified question. Its parent receives an ordinary dialog, so `needs_input`, the badge, `/answer` and `subagent_answer` work at the top as for a direct child, and the goal-runner row shows as blocked on a human. The answer travels back down the same way; at any depth the chain label grows one line per hop. Cancelling at the top keeps the question pending, declining sends `cancelled` down. Questions are forwarded in arrival order and none is dropped. A parent that has its own children running is not considered finished: the child reports its running-children count at every `agent_end`, and the run only ends at an `agent_settled` with none left. Fire-and-forget requests (notify, setStatus, ...) are not forwarded.

Event bus: the extension emits `subagent:needs_input` (`{ id, name, question, options?, kind, askedAt }`) and `subagent:input_resolved` (`{ id, name }`), which `parked-questions` consumes.

## Bundled agents

| Agent | Model | Tools | Role |
| ----- | ----- | ----- | ---- |
| **scout** | session default | `read`, `grep`, `find`, `ls` | Fast read-only codebase recon |
| **researcher** | session default | `web_search`, `web_fetch`, `safe_bash` | Web research, synthesized into a sourced brief |
| **worker** | session default | `read`, `write`, `edit`, `bash`, `web_search`, `web_fetch` + spawning | General implementer; may spawn `scout` and `researcher` |

The bundled agents set no `model:`, so a spawn without a `model` parameter inherits the coordinator's model. The coordinator passes `model` on each call. Set `model:` in a project-local override under `.pi/agents/` if you want a specific agent to always use a different model. All three are autonomous (`auto-exit: true`) and carry their identity in the system prompt (`system-prompt: append`).

## Custom agents

Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — a project-local file overrides a bundled agent with the same name.

```markdown
---
name: my-agent
description: Does something specific
model: your-provider/your-model
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. The `subagent` tool's `thinking` parameter overrides it per call; with neither set the child uses the session default (`defaultThinkingLevel`) |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Marks an autonomous agent (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `no-ask` | boolean | `true`: the child does not get the proxied `ask_user_question` |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

Every sub-agent is autonomous and ends when its turn ends; the parent stops the process. `auto-exit: true` is, as the inverse default of `interactive`, what decides whether stall pings wake the parent. The task wrapper is the same for every child ("complete your task autonomously"). The last assistant message becomes the summary returned to the parent.

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that window — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), `needs_input` (rpc child blocked on a question), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Status display is configured via `config.json` in the extension directory (copy `config.json.example`; it's gitignored):

```json
{
  "status": { "enabled": true },
  "autoAnswer": true,
  "peekKey": "ctrl+alt+w",
  "toolExposure": "direct"
}
```

`toolExposure` (`"direct"` by default, or `"deferred"`) decides how the coordinator's tools (`subagent`, `subagent_message`, `subagents_list`, `subagent_answer`) reach the model. `deferred` registers them with pi's `exposure: "deferred"`: they are left out of the tool list in each request (fewer prompt tokens) and the model calls them from a `codemode` script (`await tools.subagent({ agent: "scout", task: "…" })`) or finds them with `tool_search`. This needs pi 1.11 or later, where `registerTool` accepts `exposure`, and the `codemode` tool being active; without it a deferred tool is unreachable for the model, so keep `direct` there. Subagent children always use `direct`: their tool list is an explicit allowlist and they have no codemode. The extension's own guidance in the tool descriptions is unchanged; the model reads it through `api("subagent")` in codemode. Not verified in a live session yet: the unit tests check the registration only.

`needs_input` rows (an rpc child blocked on a question) are always drawn, even with `status.enabled` false.

Env overrides (win over `config.json`): `PI_SUBAGENT_STATUS_ENABLED` (true/false), `PI_SUBAGENT_STATUS_LINE_LIMIT` (integer ≥ 1), `PI_SUBAGENT_AUTO_ANSWER` (`0` to disable), `PI_SUBAGENT_PEEK_KEY` (focus shortcut, default `ctrl+alt+w`), `PI_SUBAGENT_TOOL_EXPOSURE` (`direct` or `deferred`), `PI_SUBAGENT_RPC_IDLE_TTL_MS` (milliseconds, default 600000). Invalid values are ignored. See `.env.example` at the repo root.

## Requirements

- [pi](https://github.com/badlogic/pi-mono), on `PATH`

## Acknowledgements

Forked from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which originated the subagent architecture and the status widget, running sub-agents in terminal panes; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
