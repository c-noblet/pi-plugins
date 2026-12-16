# parked-questions

Keeps track of questions that subagents (children of `interactive-subagents`) are waiting on. Shows a footer badge listing the subagents with an open question, sends a desktop notification through `notify-send` when one is available, and `/parked` lists the full questions. Answer with `/answer [name]` or the `subagent_answer` tool.

Modeled on the lane dock of [rpiv-pi](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-pi). No configuration.

## Attribution

Modeled on a feature of rpiv-pi (MIT, Copyright (c) 2026 juicesharp). See [NOTICE](NOTICE).
