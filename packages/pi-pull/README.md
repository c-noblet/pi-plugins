# pi-pull

`/pull` installs a release of a pi config from a GitHub repo into the agent dir, then reloads. It is pure Node (fetch, system `tar`, fs), so it also works on Android.

```
/pull                latest release
/pull v1.0.12        a given tag
/pull --rollback     previous release
/pull --mode phone   first install or mode change
```

The release must contain an asset named `pi-config-<mode>-*.tgz` with `.release/version`, `.release/mode` and `.release/manifest` inside.

## Config

| Variable | Default | Effect |
|---|---|---|
| `PI_REPO` | none, required | GitHub repo `owner/name` publishing the releases |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Install target. Refused if it contains `.git`. |
| `GITHUB_TOKEN` | none | Needed for private repos. Fallback: file `<agent dir>/secrets/github-token`. |

If the release ships `billion-context.pi.json` or `rpiv-ask-user-question.pi.json`, they are merged into the matching XDG config of those tools.
