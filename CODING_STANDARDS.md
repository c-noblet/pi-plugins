# Coding Standards

Read by the `code-review` skill's Standards axis. Edit freely per-repo; these are starting defaults, and a documented override here always wins.

## Language choice

A new project is Rust or TypeScript. Pick Rust for native binaries, daemons, simulations, games and anything that needs determinism or tight resource use. Pick TypeScript for web UIs, tooling, scripts, pi extensions and glue. Use another language only when a hard constraint forces it (a platform SDK such as Android/Kotlin, a vendor library with no Rust or TS binding) and write the constraint in this file.

## General

- Extract magic numbers/strings into named constants or enums. Keep a true one-off, self-explanatory value inline. Always name a value that comes from a spec (e.g. HTTP 200), even if used once.
- Prefer early return / early continue over nesting.
- Keep function names under ~30 characters and functions short (about 60 lines).
- Use enums for parameters that are not a plain on/off flag with an obvious name.
- Put a blank line between logical blocks inside a function.
- Comment what a non-obvious block does and why. A short example or ASCII diagram beats prose for anything spatial or multi-step.
- Keep everything private by default. Loosening visibility is a design decision: flag it and get explicit confirmation.
- Put low-level mechanics (raw I/O, parsing, sockets) behind a driver or abstraction layer so callers see domain concepts.
- A layer calls only its immediate neighbour below. Controllers and UI reach data through that layer, never through a query, driver or raw network client.
- Keep the diff minimal: leave code unrelated to the change untouched.
- Always use `{}` braces, even for one-line `if`/`for`.
- Fix root causes. A guard, retry, swallowed error or clamped value is acceptable only for a state that is legitimate; otherwise find what produced the state.
- Tests assert observable behaviour through the public interface. A test that still passes when the behaviour breaks, or fails when only internals change, is a defect.
- Introduce a new internal API by migrating every caller and deleting the old one in the same change.
- Lint is a ratchet: new code starts at zero warnings, a warning count never goes up, and a disable directive carries a rule name and a reason.
- Quality gate before a change is done: format check, lint, typecheck/build, tests, all green.

## TypeScript

- Tooling: `pnpm` (or `bun` for Tauri/Vite apps), `vitest`, `oxlint`, `oxfmt`, `tsc --noEmit`. Presets live in `lint/typescript/`.
- `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` are on in every tsconfig.
- Parse external data once at the boundary into a named type (Zod or equivalent), then trust the type inside.
- Use `as` and `any` only at a validated boundary. Prefer `unknown` plus narrowing.
- Switch over variants exhaustively with a `never` check in the default branch.
- Use `import type` for type-only imports.
- Catch errors only to handle or rethrow with context. A failure stays distinguishable from an empty result.
- See the `typescript-best-practices` skill for the long form.

## Rust

- Workspace lints live in the root `Cargo.toml` (`[workspace.lints]`), every crate opts in with `[lints] workspace = true`. Preset in `lint/rust/`.
- `unsafe_code = "forbid"`.
- `match` on enums is explicit: no `_ =>` when the variants are known, so the compiler flags a forgotten one.
- Every public item has a `///` comment saying what it does and why.
- No `unwrap`, `panic!`, `todo!`, `dbg!` or `println!` in library code; return `Result` with a typed error.
- Core logic is pure: no I/O, clock or randomness inside it. Pass them in.
- Where order affects a result, use `Vec`, indexed arrays or `BTreeMap`/`BTreeSet`, never `HashMap`/`HashSet` iteration. Determinism-critical crates add the stricter lints from the preset (no floats, no clock types, checked arithmetic) in a crate-local `clippy.toml`.
- Dependencies are policed by `cargo deny` (licenses, advisories, bans, sources).
- Quality gate: `cargo fmt --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo deny check`, `cargo test --workspace`.

## Project specifics

- Stack: TypeScript, npm workspaces (`packages/*`), tests with `node --test` through `scripts/test-all.mjs`.
- Commands: `npm run lint`, `npm run format` (check) / `npm run format:fix`, `npm run typecheck`, `npm test`, `npm run check`.
- `packages/interactive-subagents` is a fork of HazAT/pi-interactive-subagents. It is excluded from tsc, oxlint and oxfmt to keep the diff with upstream small.
- `packages/review-findings` keeps its own stricter `tsconfig.json` (`erasableSyntaxOnly`, `verbatimModuleSyntax`).

## Ratchet

- tsconfig `exactOptionalPropertyTypes`: not enabled. Turning it on gave 15 errors in `review-findings/state.ts` plus more in the pi API typings.
- oxlint `no-control-regex`: warn, 6 hits (ANSI escape matchers).
- oxlint `max-lines-per-function`: warn, 11 hits.
- oxlint `no-explicit-any`: warn, 7 hits.
- oxlint `no-console`: warn, 3 hits.
- oxlint `no-shadow`: warn, 2 hits.
