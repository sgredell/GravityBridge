# GravityBridge

[![CI](https://github.com/sgredell/gravitybridge/actions/workflows/ci.yml/badge.svg)](https://github.com/sgredell/gravitybridge/actions/workflows/ci.yml)

**Send tasks from Gemini on your phone to a coding agent on your workstation, with Google Drive as the message queue.**

You have an idea while talking to Gemini on your phone. Gemini writes it up as a task document in your Google Drive. A minute later a headless [Antigravity](https://antigravity.google) agent on your desktop picks it up and runs it against your local repos, GPU and toolchain under a scoped permission allowlist. The result is written back to Drive, where Gemini can read it to you.

No inbound ports, tunnels, webhooks or public endpoints. It works behind CGNAT and home 5G routers, and the only network traffic is outbound HTTPS to Google.

```mermaid
flowchart LR
    G["Gemini (phone)"] -->|"creates agbridge-PREFIX-slug doc"| D[("Google Drive")]
    W["GravityBridge poller"] -->|"poll every 60s (outbound HTTPS)"| D
    W -->|"spawn, shell:false"| A["agy headless agent"]
    A -->|"allowlisted commands only"| L["Local repos / GPU / scheduled tasks"]
    W -->|"upload agbridge-result-slug.txt"| D
    D -->|"reads result"| G
```

## Highlights
- **Zero inbound attack surface:** pure outbound polling, so nothing on the workstation listens to the internet.
- **Least-privilege headless execution:** every run gets a per-task permission allowlist and denylist. `--dangerously-skip-permissions` is never used. Commands are matched as single, unchained invocations without `;`, `&`, `|`, `$`, `<`, `>`, `\r`, `\n`, or backticks `` ` ``, so `git status; rm -rf x` or multiline/backtick smuggling doesn't pass as `git status`.
- **Layered task authentication:** a task must match a high-entropy secret filename prefix, be **owned by** the authenticated Drive account (enforced both in the Drive query and client-side via `owners(me)`), pass strict `fileId` validation (`/^[A-Za-z0-9_-]+$/`), and clear the execution mode gate (`dry-run`, `approve`, or `auto`).
- **Pre-execute checkpointing & atomic state:** tasks are keyed by Drive `(fileId, modifiedTime)`, sorted FIFO (oldest-first), isolated per task so one failing doc never blocks others, and checkpointed atomically (`0o600` temp file + rename) *after* non-empty content downloads succeed and *immediately before* execution or approval queueing—with a `modifiedTime` watermark keeping polls O(new tasks).
- **Resilient daemon lifecycle & observability:** Drive API pagination (`orderBy: "modifiedTime desc"`), 30 s HTTP timeouts with bounded exponential backoff + jitter (honoring `Retry-After`) and reactive 401 token refresh, full child process-tree termination on timeout or `SIGINT`/`SIGTERM` (`taskkill /T /F` on Windows, process-group `SIGTERM`/`SIGKILL` on POSIX), secret-redacted logging to `data/bridge.log`, and a `data/health.json` heartbeat inspected via `status`.
- **Zero dependencies:** Node.js 18+ standard library only (`fetch`, `crypto`, `child_process`, `node:test`). OAuth uses loopback redirect plus PKCE with a 5-minute callback timeout.

See [ARCHITECTURE.md](ARCHITECTURE.md) for the design rationale and threat model.

## Quick start

Prerequisites: Node.js 18+, the [Antigravity CLI](https://antigravity.google) (`agy`), and a Google account.

1. **Google OAuth client:** in Google Cloud Console, enable the **Google Drive API**. Configure the OAuth consent screen (External, add yourself as a test user, and set publishing status to *In production* so refresh tokens don't expire after 7 days). Create an OAuth client ID of type **Desktop app** and save the JSON as `credentials.json` in the repo root.
2. **Config:**
   ```powershell
   node src/bridge.mjs gensecret          # prints a random 144-bit prefix secret
   copy config.example.json config.json   # paste the secret, adjust paths/allowlist
   ```
3. **Authorize and test:**
   ```powershell
   npm run auth                           # browser consent, stores data/token.json
   npm run once                           # one poll cycle
   npm run status                         # inspect config, auth, queue, and heartbeat
   ```
4. **Teach Gemini the protocol:** this renders the instructions with your real prefix and uploads them to Drive. Then attach that file to a Gemini chat or paste it into a Gem's instructions.
   ```powershell
   node src/bridge.mjs instructions --upload
   ```
5. **Run it in the background:**

   **Windows (Task Scheduler):**
   ```powershell
   $a = New-ScheduledTaskAction -Execute "node.exe" -Argument "src\bridge.mjs watch" -WorkingDirectory (Get-Location)
   $t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
   $s = New-ScheduledTaskSettingsSet -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew
   Register-ScheduledTask -TaskName GravityBridge -Action $a -Trigger $t -Settings $s
   ```

   **Linux (`systemd --user`):**
   Save the following unit to `~/.config/systemd/user/gravitybridge.service` (adjust paths to match your checkout and Node binary):
   ```ini
   [Unit]
   Description=GravityBridge Google Drive task poller
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/home/you/repos/gravitybridge
   ExecStart=/usr/bin/node src/bridge.mjs watch
   Restart=on-failure
   RestartSec=15
   KillSignal=SIGTERM
   TimeoutStopSec=30

   [Install]
   WantedBy=default.target
   ```
   Enable and start it:
   ```bash
   systemctl --user daemon-reload
   systemctl --user enable --now gravitybridge.service
   systemctl --user status gravitybridge.service
   ```

## Commands
Invoke subcommands via `node src/bridge.mjs <command>` or the `npm` scripts in `package.json`:

| Command | `npm` alias | Purpose |
|---|---|---|
| `watch` | `npm start` | Poll forever (default); handles `SIGINT`/`SIGTERM`, writes `data/bridge.log` and `data/health.json` |
| `once` | `npm run once` | Single poll cycle (also updates `data/health.json`) |
| `status` | `npm run status` | Print config validation status, OAuth token presence, seen/pending counts, log path, and last heartbeat/error |
| `pending` | `npm run pending` | List queued tasks awaiting approval (prints sanitized slug + `fileId`, even if `config.json` is unavailable) |
| `approve <fileId>` | — | Validate `<fileId>`, dequeue from `data/pending/`, and execute the task |
| `auth` | `npm run auth` | OAuth login (loopback + PKCE, `/favicon.ico` filtering, 5-minute listener timeout) |
| `gensecret` | — | Generate a new 144-bit base64url prefix secret |
| `instructions [--upload]` | — | Render `data/ANTIGRAVITY-BRIDGE-INSTRUCTIONS.md` from the template (and optionally upload to Drive) |

## Observability & runtime state (`data/`)
All runtime artifacts live under `data/` (gitignored) and use atomic temp-file-plus-rename writes for JSON state:

| Path | Contents |
|---|---|
| `data/bridge.log` | Timestamped daemon and CLI log (secret-redacted: logs `slug (fileId)`, never the raw prefix) |
| `data/health.json` | Poll heartbeat (`startedAt`, `pid`, `mode`, `lastPollAt`, `lastSuccessAt`, `lastError`, `consecutiveErrors`) |
| `data/state.json` | Checkpointed `{ seen: { [fileId]: modifiedTime } }` map |
| `data/token.json` | OAuth access and refresh tokens |
| `data/pending/<fileId>.json` | Queued task descriptors (`{ id, slug, content }`) when `mode` is `"approve"` |
| `data/tasks/<fileId>/` | Per-task working directory containing `task.md`, compiled `settings.json`, and full UTF-8 `output.log` |

When `uploadResults` is `true`, each completed run uploads `agbridge-result-<slug>.txt` to Drive containing `exit code: <code>` (with `(TIMED OUT after <N>m)` if killed by the watchdog) and the trailing 20,000 characters of UTF-8 output.

## Testing & CI
GravityBridge uses Node's built-in `node:test` and `node:assert/strict` with zero external dependencies. `src/bridge.mjs` guards CLI execution behind `import.meta.url` and exposes dependency-injected entrypoints so the test suite exercises the state machine offline without filesystem side effects:

```bash
npm test        # runs `node --test`
```

`test/bridge.test.mjs` covers:
- `compilePermissions`: single-command allow matching, case-insensitivity, regex passthrough, deny precedence, and rejection of chaining/redirection/substitution/newline/backtick payloads (`;`, `&&`, `||`, `|`, `$()`, `<`, `>`, `\r`, `\n`, `` ` ``).
- `poll`: `(fileId, modifiedTime)` deduplication, re-execution when `modifiedTime` advances, preserving task eligibility on transient `fetchContent` errors and mid-edit empty docs, pre-execute checkpointing, `dry-run` / `approve` / `auto` gating, invalid `fileId` skipping, and secret prefix redaction in logs and pending files.
- `findTasks`: exact prefix matching, client-side `owners(me)` enforcement, `orderBy=modifiedTime desc`, and `nextPageToken` pagination.
- `validateConfig`, `isValidFileId`, `extractSlug`, and `writeJsonAtomic`.

GitHub Actions (`.github/workflows/ci.yml`) runs `node --test` with `contents: read` permissions across Node 18, 20, 22, and 24 on both `ubuntu-latest` and `windows-latest`.

## Configuration (`config.json`)
Configuration is validated fail-fast at startup (`mode` in `dry-run`/`approve`/`auto`, non-empty `executor` string array, finite positive `pollSeconds` and `timeoutMinutes`, and a valid `>=16` base64url `secret`).

| Key | Meaning |
|---|---|
| `secret` | Filename prefix secret, base64url, at least 16 chars. Task files must be named `agbridge-<secret>-<slug>`. |
| `mode` | `dry-run` (log only), `approve` (queue for manual approval, the default) or `auto` |
| `pollSeconds` | Positive poll interval in seconds (default `60`). One small Drive list call per cycle, far below the API quota. |
| `executor` | Non-empty command array. Placeholders: `{prompt}`, `{prompt_file}`, `{dir}`, `{settings}`, `{add_dirs}` |
| `addDirs` | Extra workspace directories expanded into `--add-dir <path>` pairs via `{add_dirs}` |
| `permissions` | `allow` / `deny` rules in `action(target)` form, compiled and written to a per-task `settings.json` |
| `promptPreamble` | Text prepended to every task. Used to steer the agent toward allowlist-friendly commands. |
| `uploadResults`, `timeoutMinutes`, `workRoot` | Result upload toggle, positive run timeout in minutes (default `60`), per-task working directory root (default `data/tasks`) |

### Permission rules on Windows
In this version of `agy` on Windows, plain `command(git status)` prefix rules don't match, but `regex:` rules do. The bridge compiles your readable rules at launch:
- **allow** `command(x)` becomes ``(?i)^x(?:[ \t][^;&|$<>\r\n`]*)?$``: case-insensitive command plus single-line arguments separated by space/tab (`[ \t]`, not `\s`), with no chaining, piping, substitution, redirection, newlines, or backticks.
- **deny** `command(x)` becomes a case-insensitive match for `x` (including `.exe` and `/`- or `\`-qualified paths) *anywhere* in the input, including after `;`, `&`, `|`, `(`, whitespace, newlines, or backticks.

Deny rules are evaluated before allow rules. Avoid allowlisting unrestricted shell file readers (such as `Get-Content` or `Select-String`) that could bypass `read_file` denylists for `config.json`, `credentials.json`, or `.ssh`. In headless mode, any tool call that isn't allowed aborts the run, so scope rules deliberately for the commands your tasks need.

## Example tasks
- *"After the nightly job finishes, run GPU diagnostics and report temperature, VRAM and power."*
- *"In repo X, check `git status`, run the test suite, and summarize failures."*
- *"Draft README and architecture docs for this repo. Don't commit."*
- *"Kick off the `JobFinder` scheduled task now."*

## Limitations
- Polling latency: up to `pollSeconds` plus agent runtime.
- Tasks run sequentially on one machine.
- Allowing interpreters (`node`, `python`, `npm run`) effectively allows whatever those scripts do. Scope them deliberately.
- The prefix secret is a capability, not a cryptographic signature. Anyone who can create files you *own* and who knows the prefix can queue tasks. See the threat model in [ARCHITECTURE.md](ARCHITECTURE.md).

## License
[MIT](LICENSE)
