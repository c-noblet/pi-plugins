# handsfree

Local voice in / voice out for pi: speech-to-text (Whisper via sherpa-onnx), text-to-speech, and spoken answers to pi prompts. Models are downloaded locally; nothing is sent to a cloud service. Run the tests: `npm test`, typecheck: `npm run typecheck`.


## Voice answers to pi prompts

With handsfree on (`/handsfree on`, interactive TUI only), a prompt is read aloud, the mic opens, and the spoken answer is
turned into the keys a keyboard user would press (injected through `process.stdin`). **The keyboard always wins:** any real
key press while a prompt is open releases voice for that prompt (speech stops, mic closes, the dialog is untouched).

| prompt | how it is detected | spoken answer |
|---|---|---|
| `ask_user_question` (rpiv-ask-user-question) | its own `rpiv:ask-user:*` events | option number/name, several for multi-select, "something else: ...", "cancel" |
| `ctx.ui.confirm` (permission gates, other extensions, pi itself) | pi's `ui_prompt_start` + a tap on `ctx.ui` that records the message | "yes" / "no" / "cancel" |
| `ctx.ui.select` (<= 12 options) | same; options come from the tap | option number or name; "yes"/"no" pick the option that starts with an affirmative/negative word ("Allow once", "Deny"); no free text |
| `ctx.ui.input` | same | the whole utterance is typed + Enter; a lone "cancel" = Esc |

**Permission prompts.** When the prompt belongs to a tool call (the tool name or a command/path of a call of the current
turn appears in the prompt text) the reading adds what the tool will do, e.g. "Allow bash? The agent wants to run a shell
command. Tool bash, runs: rm -rf build." (commands shortened, paths reduced to the file name, file contents never read).

**Destructive prompts** (delete / overwrite / force / reset / discard / uninstall / kill vocabulary in en/fr/de/ja, `rm -rf`,
`git push -f`, `git clean`, `mkfs`, `dd of=`, config `destructiveWords`, or the tool's MCP `destructiveHint`) never accept a bare
"yes". **Fail closed:** that vocabulary is only one trigger; a generic permission prompt (`ctx.ui.confirm`) also needs the confirm
phrase whenever its tool is not on the read-only allowlist (`read`, `grep`, `find`, `ls`, or an MCP tool with `readOnlyHint: true`
and no `destructiveHint`) or no tool call could be matched (shell, write, network and unknown tools all count; e.g. `curl x|sh`,
`chmod -R 777 ~`, `git push origin main`). A command that is too long for the spoken summary (80 characters) or abbreviated
(paths read as the last segment, URLs as the host) is announced as "a long or abbreviated command" and also needs the phrase, so
the unspoken tail can never be approved with a single "yes". Handsfree says what is about to happen and waits for the confirm phrase ("confirm delete", "confirme supprimer",
"bestätige löschen", "削除 確認"; `confirmPhrase` in the config changes the English word). Wrong phrase / silence / timeout =
not confirmed. "no" always declines. Ambiguous answers are re-asked with the options repeated (they do not need the phrase).

**Unclear answers.** After `maxAnswerRetries` (default 2) re-asks, or after the answering timeout, the prompt is left for the
keyboard (default) or declined (`declineOnGiveUp: true`: confirm = No, select/input = Esc).

**handsfree off.** The `ctx.ui` tap is installed only while handsfree is on (and in the interactive TUI) and removed on
`/handsfree off` and on session shutdown; with it off pi's prompts are exactly as without the extension.

## Known gaps (voice does not handle these; the keyboard flow is unchanged, handsfree stays silent)

- **`ctx.ui.custom` prompts** (any extension's custom dialog, kind `custom`) and **`ctx.ui.editor`**: pi's event carries no
  content. Only ask_user_question has a reader (its own events). Other custom permission dialogs (e.g. a permission extension
  that draws its own TUI) cannot be heard or answered.
- **Prompts whose content was not captured**: extensions that call a copy of `ctx.ui.confirm` they took before handsfree was
  turned on (destructured early / bound at load) bypass the tap; pi's event has only kind + title and handsfree will not answer
  options it cannot read. `/handsfree status` counts them ("not readable"). Turn handsfree on before the prompt appears.
- **Secrets and destructive free text**: `input` prompts whose title mentions a password / token / secret / API key
  (en/fr/de/ja) or destructive vocabulary ("type the name to delete it") are never dictated.
- **Select lists longer than 12 options**, and `select` options with non-text labels, are left to the keyboard.
- **Nested / concurrent prompts**: pi coalesces nested prompts into one event pair; only the outer prompt is detected.
- **RPC / print mode, non-TTY stdin, remapped select keys** (pi keybindings that drop Down/Enter/Esc from select-down /
  confirm / cancel): no injection at all; one notice is shown.
- **Tool context** is matched by the tool name or a command/path appearing in the prompt text, not by an id (pi does not expose
  one to prompts). A prompt that mentions neither is read without the tool line and without the destructive-by-tool check
  (the text of the prompt itself is still classified). The tool line is English only; destructive vocabulary is checked in
  en/fr/de/ja plus the config words. Tool annotations: an explicit `destructiveHint: true` (not read-only) forces the phrase; `readOnlyHint: true` allows a plain yes.
- **Android**: no stdin hook; the same key units must go through the bridge/PTY (ticket 17).

## Languages (en / fr / de / ja)

- **Which language is spoken.** `/handsfree lang auto|en|fr|de|ja` (persisted, `auto` is the default). A fixed language forces speech, spoken prompts and Whisper's recognition language. `auto`: each reply is split into sentences and every sentence is detected on its own (stopwords, accents, kana/Han script); a French reply with an English sentence is spoken as fr / en / fr segments, while English identifiers *inside* a sentence never split it. Code-only, numbers-only and very short replies ("OK") take the language Whisper detected in your last utterance, then the config default, then English. Pure logic: `core/speech/{language,router,planner}.ts`.
- **Voice per language.** `/handsfree voice <lang> <0-9>` (config `voices.{en,fr,de,ja}`, default sid 6 everywhere because nobody has compared them yet; `/handsfree voice <0-9>` sets all four). Supertonic voices are language-independent; only the per-call `extra:{lang}` changes.
- **Provider per language:** see "Fallback voices" below.
- **Check it.** `node scripts/lang-check.ts` (listen: one sentence per language), `--voices fr ja` (listen: every voice, then pick), `--mixed`, `--verify [--out dir]` (no playback: duration, RMS, non-silent share and a Whisper round trip per language).

## Fallback voices (ticket 10): Piper fr/de, Kokoro ja

Supertonic 3 stays the default for every language. Three optional local voices run on the same `sherpa-onnx-node` `OfflineTts` and are registered as `TtsProvider`s (`adapters/desktop/sherpa-voices.ts`):

| Provider | Language | Model (sherpa-onnx release `tts-models`) | Archive | On disk | Rate | Voice / data licence |
|---|---|---|---|---|---|---|
| `piper-fr` | fr | `vits-piper-fr_FR-siwis-medium-int8` | 21 MB | ~19 MB onnx + espeak-ng-data | 22.05 kHz | CC BY 4.0 (SIWIS dataset) |
| `piper-de` | de | `vits-piper-de_DE-thorsten-medium-int8` | 21 MB | ~19 MB onnx + espeak-ng-data | 22.05 kHz | CC0 (Thorsten-Voice dataset) |
| `kokoro-ja` | ja | `kokoro-int8-multi-lang-v1_0` (54 voices; ja: `jf_alpha` 37 (default), `jf_gongitsune` 38, `jf_nezumi` 39, `jf_tebukuro` 40, `jm_kumo` 41) | 147 MB | 114 MB onnx + 28 MB voices.bin | 24 kHz | Apache-2.0 weights; Kokoro lists Koniwa tnc (CC BY 3.0) among the training data |

Models are downloaded on demand into `~/.pi/models/<piper-fr-siwis|piper-de-thorsten|kokoro-multi-lang>/` with the same helper as Supertonic (`model-download.ts`: `.part` -> extract -> rename -> `.download-complete`, progress every 10 %). Override a dir with config `models.<provider name>`.

- **Commands:** `/handsfree download piper-fr|piper-de|kokoro-ja|fallbacks`; `/handsfree provider` (show what serves each language), `/handsfree provider <lang> <name|auto>` (`piper` and `kokoro` work as aliases; config `providers.{lang}`), `/handsfree provider voice kokoro-ja <0-53|jf_alpha|...|auto>` (config `providerVoices`). `voices.*` (`/handsfree voice`) applies to Supertonic only; each other provider uses `providerVoices[name]`, else its own default speaker.
- **Run-time fallback:** for each chunk the Speaker tries the configured provider (if ready), then every other ready provider that supports the language, in list order (Supertonic first). A provider that is not ready (model missing) or throws while loading/synthesizing is skipped for the rest of the job and **one** notification says which provider replaced which and why; the same (language, from -> to) pair is not repeated during the session (it re-arms once the failed provider works again). `/handsfree status` shows the last fallback. If every provider fails, one error lists each reason (never silent). A failure *after* some audio of a chunk was already played is reported as an error instead of retried (it would repeat words).
- **Mixed sample rates** (Supertonic 44.1 kHz, Piper 22.05 kHz, Kokoro 24 kHz in one reply): one player process has one rate, so audio from a provider with another rate is linearly resampled to the first one's.
- **Measured on this machine** (Ryzen 7 7800X3D, 4 threads, each engine in its own process; `node scripts/fallback-check.ts --verify`): Piper fr/de RTF 0.14-0.15, load 0.9 s, +115 MB RSS; Kokoro ja RTF 0.67-0.81 (0.92 at 2 threads, 0.82 at 8: threads do not help), load 0.6 s, +300 MB (up to +440 MB); Supertonic RTF 0.16-0.18, +270 MB.
- **Why not Piper for ja:** `ja_JP-hi_fi_captain-medium` exists in rhasspy/piper-voices but is **not packaged for sherpa-onnx** (no ja `vits-piper` asset in the release; its config needs `phoneme_type: japanese`, i.e. OpenJTalk, which sherpa's VITS loader does not do) and its data licence is CC BY-NC-SA 4.0 (non-commercial). Kokoro multi-lang v1.0 is the only sherpa-packaged ja route found.
- **Kokoro-ja limits (measured, see ticket 10):** kanji are not read as Japanese (sherpa's multi-lang lexicon sends Han characters through its Chinese path or drops them: `関数` came back as `ノー` / `小数`), kana is mostly fine; slower than Supertonic by ~4-5x. Adding the Chinese/English lexicons made it worse in the probe, so none is loaded (`lexicon: ""`).
- **Licence caveat for Legal review:** every archive ships `espeak-ng-data/` and sherpa's Piper/Kokoro code phonemizes with espeak-ng, which is GPL-3.0 (per its repository). Fine for personal local use; unresolved if the extension is ever distributed with these models bundled. Nothing is redistributed: the user downloads the archives from the sherpa-onnx release.
- **A future local-HTTP provider** implements the same `TtsProvider` interface and is pushed onto `createDesktopAdapters().providers`; `/handsfree provider <lang> <name>` picks it up by name.

Check scripts: `scripts/fallback-check.ts --download | --verify [--out dir] | --listen [fr de ja] | --voices`.

## Long-form reading: /say (ticket 11)

- `/say` reads the whole last assistant reply (cleaned prose, not the summary); `/say <file>` reads a text/markdown file (max 5 MB; code blocks, tables, paths are dropped like in a reply). Chunks are 300 characters (120 for ja) with 0.3 s of silence between them; the first chunk is the first sentence, so audio starts quickly. Language is detected per sentence like for replies.
- `--wav <out.wav>` also writes a mono 16-bit WAV, **incrementally** (header sizes are rewritten after every block, so the file is playable at any moment and a cancelled read leaves a valid prefix). `--wav` alone renders to the file without playing (no player needed, no pacing); add `--play` to listen at the same time. The file is created exclusively (`O_EXCL`, mode 0600): an existing file or any symlink (even dangling) at that path is refused with a "file exists" error and nothing is overwritten or followed (no check-then-open race).
- Progress shows in the footer slot `handsfree-say` (`🔊 reading <what>: 3/20 (15%) - /say stop`). Cancel with the toggle key (F9 by default; the press is the cancel, it does not open the mic) or `/say stop`; audio stops at once, synthesis ends at the running engine chunk (<= one chunk). A spoken reply from the voice loop takes the speakers over (one notice). `/say` waits for an idle voice loop.
- Synthesis runs on sherpa-onnx's native threads (4 by default, `numThreads`), so pi's event loop is not blocked (measured max lag 1-3 ms).
- Memory: one warning per read when RSS exceeds `longFormWarnRssMb` (default 2000; env `HANDSFREE_LONG_FORM_WARN_RSS_MB`); the final notice reports RSS start -> end and peak. `node scripts/longform-soak.ts --minutes 10 --lang en|ja [--cancel-after N]` renders a generated long text without playback and prints RTF, RSS over time, loop lag and WAV validity.

## Environment overrides

Scalar config fields can be overridden by `HANDSFREE_*` env vars (also read from `~/.pi/agent/.env`); env wins over `handsfree.json`. Variables: `ENABLED MODE AUTO_SEND TOGGLE_KEY LANGUAGE SPEED NUM_THREADS NUM_STEPS ECHO_TAIL_MS VAD_HOLDOFF_MS LONG_FORM_WARN_RSS_MB CONFIRM_PHRASE MAX_ANSWER_RETRIES DECLINE_ON_GIVE_UP CONFIRM_TIMEOUT_SEC ASK_AUTO_LISTEN DESTRUCTIVE_WORDS` (comma list), `MODELS_STT_DIR`, `MODELS_TTS_DIR`. Same ranges as the JSON; invalid values are ignored with one warning. `voices`, `providers`, `providerVoices` stay JSON-only. `/handsfree` commands persist only file-level values, never env overrides (note: a command that changes an env-overridden field applies for the session but the env value wins again on next start).

## Echo gate (speakers + mic)

The mic is closed whenever the Speaker is active and for `echoTailMs` after it (default 400 ms; any transcript whose capture overlapped playback or that tail is discarded). The PTT key is the only interrupt: press while pi speaks -> playback is cancelled -> after the tail the mic opens (`/handsfree status` shows the measured press -> mic-open time).

- `/handsfree tail <ms>|headset|speakers` - `headset` = 0 ms (only when pi's voice cannot reach the mic), `speakers` = 400. Applies at once, persisted.
- `/handsfree vad <200-3000>` - end-of-utterance silence before a capture ends (default 500; raise it if you pause mid-sentence, lower it for snappier sends). Applies from the next capture.
- Human check (speakers on, stay quiet): `node scripts/echo-loopback.ts [--replies 20] [--tail 400] [--interrupts 5]`; `--control` shows what the mic would hear without the gate.

## Config and model downloads (ticket 13)

- Config: `~/.config/handsfree/handsfree.json` (0600, atomic writes). `/handsfree voice list|sample [<lang>] [<n>]|[<lang>] <n>`, `/handsfree speed <0.5-2>`: both persist and apply from the next utterance; a sample is spoken without saving.
- `/handsfree download [stt|tts|all|piper-fr|piper-de|kokoro-ja|fallbacks]`: per-file progress in the footer (`handsfree-download` slot). Archives are checked against the sha256 pinned in `adapters/desktop/model-manifest.ts` (URL, size, licence recorded there); a corrupt file is re-fetched once; an interrupted download keeps its `.part` and resumes (HTTP Range); extraction happens in a temp dir and is renamed into `~/.pi/models/` only when complete. An existing `~/.pi/models/whisper-base/` (e.g. rpiv-voice) is reused untouched.
- `/handsfree on` with Whisper or Supertonic missing offers the download (confirm dialog) and otherwise only tells you; nothing downloads unasked.
- The hashes are trust-on-first-use pins (computed 2026-10-14; GitHub publishes no digest for these assets): re-pin them when upgrading a model.

## Android bridge: protocol `handsfree-bridge/1` (ticket 14)

On the phone the companion app owns the mic, VAD/STT, TTS and audio output; pi (a child of the app) runs the loop. The extension's Android adapters (`adapters/android/`) implement Listener, Speaker and Trigger over a local socket. No audio crosses it, only text and control. Prompts are not remote: pi's questions live in pi's own terminal, so the same keystroke-injection surfaces as on the desktop are used; the app is only told when one opens or closes.

**Selection.** `HANDSFREE_ADAPTER=sim` always wins. Otherwise `HANDSFREE_BRIDGE_SOCKET=<unix socket path>` (set by the companion spawn) or `HANDSFREE_ADAPTER=android` selects the phone bridge, which also needs `HANDSFREE_BRIDGE_TOKEN`; a missing token gives one error and the sim adapters. No bridge vars = desktop adapters.

**Transport.** The app creates a Unix-domain socket in its private data dir (mode 0600) and a per-launch random token, and passes both in pi's spawn env. pi connects as client. **Socket trust.** Before the token is sent, pi `lstat`s the socket path and refuses (one error, state `refused`, token never sent, no retry loop) unless it is a real socket (a symlink is not followed) owned by the current uid with no group/other access (0600), inside a directory owned by the current uid that is not group/other-writable (0700). A socket that does not exist yet is not a violation: pi keeps retrying while the app starts. Loopback TCP is the documented fallback (token mandatory); the PTY bracketed-paste/OSC fallback was verified in the spike but is not implemented.

**Framing.** One JSON object per line (UTF-8, `\n`), discriminator `t`. Lines over 1 MiB drop the connection. Unknown `t` values and fields are ignored (forward compatible); the version is the protocol *name*, `handsfree-bridge/1`.

**Handshake.** pi sends `{"t":"hello","proto":"handsfree-bridge/1","token":"..."}` first. The app answers `{"t":"welcome","proto":"handsfree-bridge/1","app":"..."}` or `{"t":"refused","reason":"..."}` and closes. A connection that does not start with a valid hello (no token, wrong token, wrong protocol) is refused and closed; pi does not retry a refusal (it shows one error; `status` shows the reason).

| direction | message | meaning |
|---|---|---|
| pi -> app | `listen-start` / `listen-stop` / `listen-cancel` | open the mic / end now (a transcript follows) / discard |
| pi -> app | `speak {id, chunks:[{text, language, voice?, pauseAfterMs?}]}` / `speak-cancel` | speak a job / stop at once (late chunks of the job are discarded by the app) |
| pi -> app | `prompt-state {open, prompt?:{id, kind, text, options[], multiSelect?, destructive?}}` | a pi prompt opened/closed (resent after reconnect) |
| pi -> app | `status {phase, detail?}` | voice-loop phase for the app's button/notification (resent after reconnect) |
| app -> pi | `ptt-toggle` / `ptt-cancel` | the mic button / cancel (same meaning as the desktop key / Esc) |
| app -> pi | `level {level 0..1}`, `utterance-end`, `transcript {text, language, confidence}`, `listen-error {message}` | listener events |
| app -> pi | `speak-started {id}`, `speak-progress {id, index}`, `speak-finished {id}`, `speak-error {id, message}` | speaker events; events of a job that is no longer active are dropped |
| app -> pi | `error {message}` | anything else; shown once, no state change |

**Loss and reconnect.** pi reconnects with backoff (0.25, 0.5, 1, 2, 5 s, repeating) whenever the connection drops or the app is not up yet; nothing is queued across a drop. If the bridge is lost mid-speech or mid-utterance the loop gets exactly one error ("voice bridge lost (...); reconnecting"), shows it and returns to idle; if idle, one plain warning; a reconnect shows one info line. Commands while down fail with one clear message ("voice bridge not connected"). Not carried over the bridge: rendering to a file (`/say --wav`) and long-read taps (refused with an error).

**Fake companion app (no phone needed).** `node scripts/fake-companion.ts` listens on a temp socket with a random token and prints the line to start pi with:
`HANDSFREE_BRIDGE_SOCKET=<path> HANDSFREE_BRIDGE_TOKEN=<token> pi`. Type `press`, `say <text>`, `silence`, `level 0.4`, `finish`, `error <msg>`, `drop` (simulate loss), `status`, `quit` (`--no-auto` = speech never ends by itself, finish it with `finish`; `--speak-ms N`, `--socket <path>`, `--token <t>`). It plays no audio and opens no mic.

**Contract tests.** `test/core-scenarios.ts` holds the core loop scenarios; `controller.test.ts` runs them against the fakes and `android-contract.test.ts` runs the same bodies against the Android adapters talking to the fake companion app through the protocol (in-memory link). `android-bridge.test.ts` covers token/handshake/loss/reconnect, including a real Unix socket.

## Credits

Parts of `adapters/desktop/` are adapted from patterns in `@juicesharp/rpiv-voice` (MIT), see `THIRD_PARTY_LICENSES.md`. Test fixtures `test/fixtures/*.wav` are synthetic (Supertonic TTS), not human recordings.
