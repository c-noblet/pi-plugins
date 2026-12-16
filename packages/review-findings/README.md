# review-findings

Native pi tool `review_findings`: the agent hands the Owner a batch of review **items** as **tool arguments** (no file, no artifact); the Owner triages them in a list + sections UI, picking an action per item, and the tool returns the decisions. Works in any pi TUI session and in rpc runs through the pi session handover.

Tests: `npm test` · typecheck: `npm run typecheck`.
Try it without a model (`/review-demo` opens the UI directly, mixed findings + risky changes):

```
/review-demo ui [mr|local]    (opens the UI with sample items, no model call)
/review-demo agent [local|mr]   (asks the model to call the tool once with the sample items)
```

Static preview: `node dev/preview.ts --width 120 --height 40 [--scope mr|local] [--select N] [--keys f,x] [--scroll 5] [--plain]`.

## Tool arguments

`title`, optional `context`, optional `scope` (`mr` default | `local`), and `findings[]` (max 60). Each item: `id`, optional `kind` (`finding` default | `change`), `severity` (critical/high/medium/low/info), optional `lane` (green/yellow/red) and `zone`, `file`, `startLine`, `endLine`, `sections` (required, see below), `plannedComment` (required except for a local finding). Every agent string is sanitised before display. Invalid arguments return one error listing all problems. `findings` sent as a JSON string is decoded. The legacy `overview` / `why` / `suggestedFix` / `hunk` fields are ignored silently (not displayed).

- **finding**: a problem the agent found. `plannedComment` is the MR comment it drafted.
- **change** (risky-change grilling): a high/medium-risk change of the MR that the Owner must understand and validate. `plannedComment` is the question the agent would ask the author.

### Sections

`sections` is `[{ title, body, tone? }]`, 1 to 8 items (title max 60 characters, body max 8000, `tone` = `info` (default) | `risk` | `fix`). Zero or more than 8 is refused with a clear error. The tool does not enforce which sections an item has; the sets below are guidance (schema description, tool description, prompts). Titles in English by default, the agent may use French titles for its own sections.

| use case | sections (in order) | plus |
|---|---|---|
| MR finding | Overview · Why · Impact · Fix (tone `fix`) | `plannedComment` = the MR comment |
| local finding | Overview · Why · Fix (tone `fix`) · How to verify | |
| change | Overview · What to check · Blast radius | `plannedComment` = question to the author |
| re-review thread / comment-mr draft | Overview · Request · Verdict | `plannedComment` = follow-up text |

The **Overview** body keeps a fixed template of about 10 lines and plain words: `**Ce qui change** :` one sentence (before → now), then **one** small view of at most 8 lines built only from real identifiers and `path:line` (the actual call tree, or the 2-6 really changed lines as a `diff` block), and nothing else. The risk is its own **Risk** section (`tone: "risk"`, one or two sentences: what can go wrong, for whom), right after the Overview. No invented abstractions, pseudo-code or jargon. Every other section: short, plain words. The first `fix`-tone section pre-fills the **Edit then fix** editor (none: empty).

## Actions

| scope | item | actions (shortcut) |
|---|---|---|
| `local` (own branch) | finding | Fix change (`m`) · Keep as todo (`t`) · Ignore (`i`/`x`) · Edit then fix (`e`) |
| `mr` | finding | Comment on MR (`c`) · Fix (`f`, push to the MR branch) · Comment + fix (`b`) · Ignore (`i`/`x`) |
| both | change | Understood (`o`) · Ask a question (`a`) · Request change (`r`) · Fix change (`m`) · Keep as todo (`t`) |
| all | any | **Investigate** (`v`), last chip: the Owner writes a brief (what to find out, where to look); the agent spawns a read-only sub-agent with it and re-presents the item with the new facts |

Every action that carries text opens the same inline editor first, and nothing is recorded until saved: Comment on MR, Comment + fix and Ask a question start from the drafted text; Edit then fix prompts for the wanted correction (starting from the first fix section), Request change on a change item starts from its "Question to ask", Fix change on a change item starts from its first fix section (recorded as `fix_change`). `e` opens that editor on the highlighted action.

## UI

Two panes. Left: the item list (grouped by attention tier, see **Attention**, then a **Submit batch** row; `Δ` marks a risky change). Right, top to bottom: the item header with its path (a link, see below), one scrollable area made of sections (see below), then the **action row** (chips). Split layout from 100 columns, stacked below. Status markers: `○` undecided, `●` action, `◆` todo, `✓` understood, `–` ignored. Rows are padded one column from the pane separator and sections are separated by blank lines.

Everything works with arrows and Enter; letters are optional shortcuts. `↑↓` pick an item, `←→` cycle the action chips under the detail, `Enter` confirms. `↓` past the last item reaches **Submit batch**, `Enter` there submits. Choosing advances to the next undecided item (wrapping), then to Submit batch.

| key | action |
|---|---|
| `↑↓` `j`/`k` · `g`/`G` | move between items |
| `←→` `h`/`l` | cycle the actions |
| `Enter` | choose the highlighted action (opens the editor for actions with text) · submit on the Submit row |
| action letter | choose that action directly (see table above) · `u` clears |
| `e` | edit the text of the highlighted action (inline editor; Enter save, Shift+Enter newline, Ctrl+G `$EDITOR`, Esc discard) |
| `n` | note for the agent (not posted) |
| `PgUp/PgDn` `Ctrl+d/u` · mouse wheel over the detail | scroll the sections |
| `z` | fold / unfold the **Auto-ignorable** group (folded by default; `x` stays the ignore shortcut of one item) |
| `X` | ignore **all** still-undecided auto-ignorable *findings* at once (never a to-decide or to-skim one, never a `change`) |
| `m` | show all sections of the selected auto-ignorable item / back to the first two |
| `s` | submit (refused while a critical/high item is undecided; asks to confirm if others are) |
| `Esc` | cancel (confirms when decisions exist) |

### Attention

The list rations the Owner's attention: every item has a **tier** (pure `tierOf` in `tiers.ts`, unit-tested).

| tier | heading | rule | what the UI does |
|---|---|---|---|
| `decide` | `To decide (n)` | severity `critical`/`high`, **or** lane `red`, **or** a sensitive zone | always listed, all sections shown, never bulk-ignored |
| `skim` | `To skim (n)` | severity `medium` (and not `decide`) | listed, all sections shown |
| `auto` | `Auto-ignorable (n)` | severity `low`/`info` (and not `decide`) | group **folded** by default (`▸ Auto-ignorable (4) · z expand`), only the first two sections shown |

The sensitive-zone keywords (case-insensitive, matched at the start of a word of the zone: `auth` matches `authentication`, not `oracle`) are the exported `SENSITIVE_ZONE_KEYWORDS`: auth, acl, permission, money, payment, billing, security, crypto, secret, kyc, pii, privacy, legal, migration, data loss. So a *low* finding in an `auth` zone or the red lane is still **To decide**.

- **Grouped list**: items sort by tier, then severity, then the agent's order. `↑↓` skip the folded items; deciding an item advances to the next undecided *visible* one. If every item is auto-ignorable the group starts unfolded. `z` folds / unfolds it (the cursor moves to the closest item above if it was inside), `X` ignores every undecided auto item at once and says `4 auto-ignorable items ignored`.
- **Budget line** under the title: `3 to decide · 4 to skim · 2 auto · ~8 min left`. Counts only undecided items (decided and ignored ones drop out); the estimate is 2 min per to-decide item, 0.5 per to-skim item, 0 per auto item, rounded up, and the `~` part is hidden at 0.
- **Submit screen**: a warning line lists the undecided to-decide items by id (`2 undecided to-decide items: F1, C3`). Submitting stays allowed (only an undecided critical/high item blocks it, as before).
- **Reduced sections**: an auto item shows its first two sections, then a dim `+N more sections · m show all`. `m` toggles the full set for that item (state per item). To-decide and to-skim items always show everything. The Owner's own texts (comment, correction, brief, note) are always shown.

### Sections area

The detail pane is one scroll area. Each section is a **bold title line** followed by its body rendered as Markdown (pi's Markdown theme) behind a left bar `│` whose colour follows the tone: `info` grey, `risk` warning, `fix` success. The agent's sections come first, in the agent's order; then the Owner's own texts as sections of the same style, in this fixed order: Planned comment (titled "Question to ask" for a change; "(edited)" once reworded), Wanted correction, Investigation brief, Note. The header shows the scroll range (`1-19/25 ▼`) when the content overflows. The action row stays pinned at the bottom under a rule line. There is no raw diff view: the agent puts the lines that matter in its Overview.

### Path link

- The path under the item title is an **OSC 8 hyperlink** to `file://<absolute path>:<line>` (path percent-encoded), the same form pi renders for a markdown link `[README.md:10](file:///abs/path/README.md:10)`, which the Owner verified opens at the line in Zed's terminal. Verified by the Owner in pi inside Zed; not verifiable from the tests (they only check the emitted sequence). In terminals without OSC 8 support the sequence is ignored and the path is plain text.
- The mouse wheel uses pi-tui's native `Component.handleMouse` (the same hook `MouseRegion` decorates); it only works in pi's fullscreen mode (default), where pi enables mouse tracking. In regular mode the terminal keeps the wheel: use `PgUp/PgDn`.

## Result

`details`: `{ status: "submitted" | "cancelled" | "error", decisions: [{ id, kind, action, explicit, comment, edited, correction, note }] }` plus a text summary that explains each used action. `action` is one of `fix`, `todo`, `ignore`, `edit_fix`, `comment`, `comment_fix`, `understood`, `ask`, `request_change`, `fix_change`, `investigate`. `investigation` (the Owner's brief for the sub-agent) is `null` unless the action is `investigate`. `comment` (post it / the question) and `correction` (what the Owner wants changed) are `null` when the action carries no such text. Undecided items count as `ignore` (`explicit: false`).

No TUI (print/json/RPC mode, or `PI_REVIEW_HEADLESS=1`): error result telling the agent to fall back to `ask_user_question`, one item at a time.

## Layout

Pure, unit-tested modules: `schema.ts` (validation, sanitising), `actions.ts` (action table per scope and kind), `state.ts` (reducer), `tiers.ts` (attention tiers, budget), `keys.ts` (key routing), `layout.ts`, `render-screen.ts`, `result.ts`, `file-context.ts` (path link URL, OSC 8). pi glue and I/O only in `component.ts`, `run.ts`, `external-editor.ts`, `transcript.ts`, `index.ts`. `package.json` has dev dependencies only: pi provides `@earendil-works/pi-coding-agent`, `pi-tui` and `typebox` at runtime.

## How a review prompt (e.g. `/review-mr`) should call it

Keep the existing grilling for needs-info questions (pi's question tool). For the findings themselves, call the tool once with everything:

```
review_findings({
  title: "MR !482 KYC upload: size limit from config",
  context: "branch feat/kyc-upload-limit · head e41d07c",
  findings: [{ id: "F1", severity: "high", zone: "documents", lane: "yellow",
               file: "apps/api/src/kyc/upload.ts", startLine: 46, endLine: 48,
               sections: [
                 { title: "Overview", body: "**Ce qui change** : ...\n\n```text\nuploadKyc\n  sanitizeFileName(name)   # new\n  storage.put(safeName)\n```" },
                 { title: "Risk", tone: "risk", body: "..." },
                 { title: "Why", body: "..." },
                 { title: "Impact", body: "...", tone: "risk" },
                 { title: "Fix", body: "...", tone: "fix" } ],
               plannedComment: "..." }, ...]
})
```

Add `scope: "local"` for the Owner's own branch, and `kind: "change"` items for the risky changes the Owner must validate (sections Overview / What to check / Blast radius, `plannedComment` = the question for the author). Then do what each decision's `action` says (the result text spells it out): e.g. post `comment` for `comment` / `comment_fix`, fix in code for `fix` / `comment_fix` / `edit_fix` / `request_change` / `fix_change` (follow `correction`), nothing for `ignore` / `understood`; read each `note` as an instruction from the Owner. If the tool is missing or reports that no UI is available, fall back to `ask_user_question`, one item at a time (the Overview view as a fenced block in the question).

Headless/CI is out of scope here: an external pipeline can turn findings into forge comments instead.
