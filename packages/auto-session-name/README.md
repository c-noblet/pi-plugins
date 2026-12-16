# auto-session-name

Gives each pi session a short title so `/resume` is searchable.

- Titles come from an LLM after the first agent run, again after the 6th user message and after each compaction. If the call fails, the first prompt line is used.
- `/retitle` forces a refresh. Names you set yourself are never overwritten (except by `/retitle`).
- Subagent sessions (`PI_SUBAGENT_NAME` set) get a `subagent: ` prefix.

## Config

| Variable | Default | Effect |
|---|---|---|
| `PI_SESSION_TITLE_MODEL` | current model | `provider/model-id` used for titles, e.g. a cheaper model. Also read from `~/.pi/agent/.env`. |
