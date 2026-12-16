# claude-usage

Shows Claude subscription usage (limits and reset times) in the pi status bar. It reads the OAuth token that Claude Code stores in `~/.claude/.credentials.json` and calls Anthropic's usage endpoint. Run `claude` once to refresh an expired token. Results are cached for 5 minutes in `~/.cache/pi/claude-usage.json`.

The token is only sent to `api.anthropic.com`. No configuration.
