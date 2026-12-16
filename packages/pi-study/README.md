# pi-study

A tutor for Pi that teaches complex subjects in short sittings, mostly on a phone, and keeps track of what you have mastered and what is due for review. Terms used below: Subject (what you study), Notion (one unit to learn), Path (ordered Notions), Review (a scheduled recall), Session (one sitting).

A Session is 15 to 30 minutes. Due Reviews come first, then the next Notion on your Path is taught and checked with a Question. Mastery is computed from the history of your answers with FSRS.

## Install

On Pi desktop, from a clone of this repository:

```
npm install
pi install ./pi-study
```

On a mobile or secondary device, install the same package from the Git URL of your copy of this repository (`pi install git:<host>/<you>/pi-study`). The package is the same everywhere. Git has to work on the device: the State repo is a plain git repository, and the sync commands rely on it. Setup of the sync remote (URL and token) is not shipped yet, see "Sync" below.

Pi provides `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox` at runtime. `npm install` only pulls them for development.

## Commands

| Command | What it does |
| --- | --- |
| `/study` | Starts a Session: pulls the State repo, runs Due Reviews, then teaches one new Notion. |
| `/study-new` | Creates a Subject: a short Intake (three rounds at most), then a Path of 8 to 12 Stages (the first two filled with Notions) you can adjust before it is saved. |
| `/study-progress` | Shows the progress of each Subject. |
| `/study-path` | Edits the Path of a Subject: add, remove, move or rename a Notion. Removing a Notion keeps its review history. |

The tutor speaks French. The commands need the interactive interface, except `/study-progress`.

### Answer box keys

When the tutor asks a Question, an answer box opens. Enter sends, Shift+Enter adds a line, Esc stops the Session.

| Key | Action |
| --- | --- |
| Alt+I | Ask for a Hint. Up to two, the second stronger than the first. A Question answered with Hints is rated Hard at best. |
| Alt+J | "Je ne sais pas": recorded as Again, the tutor gives the answer. |

## Where your data lives

Everything is in one State repo, a git repository at `~/.pi-study/state` (override with `PI_STUDY_STATE_DIR`). Each Subject has a folder with `goal.md`, `path.md` (Stages and their Notions) and `reviews.jsonl`. Every answer is committed at once, so nothing is lost when the network is down. When a remote is configured, a Session pulls at the start and pushes at the end, and an unreachable server never blocks you: the push is deferred to a later Session.

Two devices that were apart merge without losing an answer: review logs merge as a union, and a conflict on a Path keeps the more recent version and tells you.

### Sync

`StateRepo.setRemote` only accepts an https URL without credentials in it. The setup command that asks for the URL and a token, and the sync-now command, are still to be built (planned). Until then no remote is configured and the Session says so, on this device only.

## Privacy

- Your data stays on your device and in your own git server (Gitea, GitLab, GitHub…) repository. This package sends nothing anywhere else and has no telemetry.
- The State repo on the server must be private. It holds your answers, your mastery history and the Subjects you care about. The package cannot check this for you.
- The model provider you use with Pi sees the content of your Sessions (questions, your answers, Subject names) under its own terms. If the tutor has a web tool, the title of the next Notion is looked up on the web before it is taught. Answers are not sent to it.
- Reviews stay in git history. Deleting a Subject folder does not erase them from earlier commits. To remove data for good you have to rewrite the history of the State repo.
- Run the tutor Session with the shell and file-writing tools of Pi turned off if you can. The tutor reads web pages, and a page can carry instructions meant for the model.

## Not professional advice

The tutor is a language model. What it teaches and how it judges your answers can be wrong, even when a web check was done. Do not rely on it for medical, legal, financial or safety decisions.

## Development

```
npm test        # vitest
npm run typecheck
```

The code is layered: `src/core` (pure logic), `src/state` (disk and git), `src/session` (use cases), `src/extension` (Pi wiring). See `CODING_STANDARDS.md`.

## License

MIT, see `LICENSE`.
