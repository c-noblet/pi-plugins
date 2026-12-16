# home-markdown

Renders a Markdown file (local path or http(s) URL) as the pi startup header, using pi's markdown theme.

Commands: `/home-md` (status), `/home-md set <path|url>`, `/home-md on|off`, `/home-md reload`, `/home-md edit`.

## Config

File `~/.pi/agent/home-markdown.json`: `{ "path": "", "enabled": true }`. With an empty path the built-in header stays.

| Variable | Effect |
|---|---|
| `PI_HOME_MD_PATH` | Overrides `path` |
| `PI_HOME_MD_ENABLED` | Overrides `enabled` |

Both can live in `~/.pi/agent/.env`.
