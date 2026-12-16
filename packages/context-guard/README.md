# context-guard

Shows one warning when the context grows past a threshold, so you can `/compact` or hand off. It never compacts by itself. The warning resets after a compaction or a new session.

| Variable | Default | Effect |
|---|---|---|
| `PI_CONTEXT_WARN_TOKENS` | `150000` | Threshold in tokens |
| `PI_CONTEXT_GUARD` | on | `off` disables the extension |
