# guidance-injection

On every read, edit or write, walks from the project root down to the touched file's directory and injects the nearest guidance file (`AGENTS.md`, then `CLAUDE.md`, then `.rpiv/guidance/<subpath>/architecture.md`) as a hidden message. Each file is injected once per session. The root file is skipped because pi already loads it.

Modeled on the guidance injection of [rpiv-pi](https://github.com/juicesharp/rpiv-mono/tree/main/packages/rpiv-pi) (re-implemented, no code copied; check its license before reusing more than the idea).

No configuration.

## Attribution

Modeled on a feature of rpiv-pi (MIT, Copyright (c) 2026 juicesharp). See [NOTICE](NOTICE).
