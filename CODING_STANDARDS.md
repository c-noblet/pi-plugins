# Coding Standards

Read by the `code-review` skill's Standards axis. Edit freely per-repo; these are starting defaults, not fixed law — a documented override here always wins.

- Extract magic numbers/strings into named constants or enums. Keep a true one-off, self-explanatory value inline. Exception: always name a value that comes from a spec (e.g. HTTP 200), even if used once.
- Reduce nesting: prefer early return / early continue over the arrow anti-pattern.
- Keep function names under ~30 characters.
- Use enums, not booleans, for function parameters that aren't a plain on/off flag with an obvious name.
- Blank line between logical blocks inside a function.
- Comment *what* a non-obvious block does and *why*, not line-by-line narration. Prefer a short example or ASCII diagram over prose for anything spatial or multi-step.
- Private by default. Treat loosening any field/method from private to internal/public as a design decision — flag it and get explicit confirmation before doing it.
- Encapsulate low-level mechanics (raw I/O, parsing, sockets) behind a driver/abstraction layer; callers see domain concepts, not implementation details.
- Respect layered boundaries: a layer only calls its immediate neighbor below. Never let a controller/UI reach straight into a DB query, driver, or raw network client.
- Minimal diff: don't touch or comment on code unrelated to the current change.
- Always use `{}` braces, even for one-line `if`/`for`.
- Fix root causes, not symptoms. A guard, retry, swallowed error, or clamped value is acceptable only when the state it handles is legitimate; otherwise find what produced the state.
- Tests assert observable behavior through the public interface. Flag a test that still passes when the behavior breaks, or fails when only internals change.
- When introducing a new internal API, migrate every caller and delete the old one in the same change. No compatibility shims or parallel old/new paths.
- TypeScript: no `as` casts or `any` outside a validated boundary; parse external data once into a named type; exhaustive `never` checks on variant switches (see the `typescript-best-practices` skill).
