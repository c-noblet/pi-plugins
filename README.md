# pi-plugins

Extensions for the [pi](https://pi.dev) coding agent, kept in one monorepo. Each folder under `packages/` is a separate pi package, and the root `package.json` lists every extension entry so you can pick the ones you want.

## Packages

| Package | What it does |
|---|---|
| `auto-session-name` | Names sessions automatically so `/resume` is searchable |
| `guidance-injection` | Injects the nearest guidance file by file depth |
| `home-markdown` | Renders a Markdown file as the startup header |
| `pi-pull` | `/pull` command: installs a pi config release from a GitHub repo (`PI_REPO`) |
| `handsfree` | Local voice in and out |
| `pi-study` | Live tutor with spaced-repetition mastery tracking |
| `review-findings` | `review_findings` tool with a diff review UI |
| `browser` | Headless Playwright browser tools |
| `claude-usage` | Claude subscription usage in the status bar |
| `context-guard` | Warns when the context grows large |
| `interactive-subagents` | Subagents as `pi --mode rpc` child processes (fork of HazAT's pi-interactive-subagents, MIT) |
| `parked-questions` | Parks subagent questions until you answer them |

`packages/lib` holds the shared env loader and is not an extension.

## Install

```bash
pi install git:github.com/c-noblet/pi-plugins
```

This loads every extension. To load only some, use the object form in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/c-noblet/pi-plugins",
      "extensions": [
        "packages/context-guard/index.ts",
        "packages/browser/index.ts",
        "!packages/handsfree/index.ts"
      ]
    }
  ]
}
```

Omit `extensions` to load all, use `[]` to load none, `!path` to exclude one.

## Development

```bash
npm install
npm test        # runs the test script of every package
```

Some tests need extra assets (voice fixtures, models) and are skipped or fail without them; see the package READMEs.

## License

MIT, see `LICENSE`. `interactive-subagents` keeps its own `LICENSE`.
