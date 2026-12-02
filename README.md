# GravityBridge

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
- **Least-privilege headless execution:** every run gets a per-task permission allowlist and denylist. `--dangerously-skip-permissions` is never used. Commands are matched as single, unchained invocations, so `git status; rm -rf x` doesn't pass as `git status`.
- **Layered task authentication:** a task must match a high-entropy secret filename prefix, be **owned by** the authenticated Drive account, and pass the execution mode gate (`dry-run`, `approve` or `auto`).
- **At-most-once delivery:** tasks are keyed by Drive file ID and revision time, and marked as seen *before* execution, so a crash never replays a side-effecting task.
- **No dependencies:** one ~260-line Node.js file using only the standard library (`fetch`, `crypto`, `child_process`). OAuth uses loopback redirect plus PKCE.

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
   node src/bridge.mjs auth               # browser consent, stores data/token.json
   node src/bridge.mjs once               # one poll cycle
   ```
4. **Teach Gemini the protocol:** this renders the instructions with your real prefix and uploads them to Drive. Then attach that file to a Gemini chat or paste it into a Gem's instructions.
   ```powershell
   node src/bridge.mjs instructions --upload
   ```
5. **Run it in the background (Windows):**
   ```powershell
   $a = New-ScheduledTaskAction -Execute "node.exe" -Argument "src\bridge.mjs watch" -WorkingDirectory (Get-Location)
   $t = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
   $s = New-ScheduledTaskSettingsSet -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit 0 -MultipleInstances IgnoreNew
   Register-ScheduledTask -TaskName GravityBridge -Action $a -Trigger $t -Settings $s
   ```

## Commands
| Command | Purpose |
|---|---|
| `watch` | Poll forever (default) |
| `once` | Single poll cycle |
| `pending` / `approve <fileId>` | Review and run queued tasks in `approve` mode |
| `auth` | OAuth login (loopback + PKCE) |
| `gensecret` | Generate a new prefix secret |
| `instructions [--upload]` | Render the Gemini protocol doc from the template |

## Configuration (`config.json`)
| Key | Meaning |
|---|---|
| `secret` | Filename prefix secret, base64url, at least 16 chars. Task files must be named `agbridge-<secret>-<slug>`. |
| `mode` | `dry-run` (log only), `approve` (queue for manual approval, the default) or `auto` |
| `pollSeconds` | Poll interval (default 60). One small Drive list call per cycle, far below the API quota. |
| `executor` | Command array. Placeholders: `{prompt}`, `{prompt_file}`, `{dir}`, `{settings}`, `{add_dirs}` |
| `addDirs` | Extra workspace directories the agent may operate on |
| `permissions` | `allow` / `deny` rules in `action(target)` form, written to a per-task `settings.json` |
| `promptPreamble` | Text prepended to every task. Used to steer the agent toward allowlist-friendly commands. |
| `uploadResults`, `timeoutMinutes`, `workRoot` | Result upload toggle, run timeout, per-task working directory root |

### Permission rules on Windows
In this version of `agy` on Windows, plain `command(git status)` prefix rules don't match, but `regex:` rules do. The bridge compiles your readable rules at launch:
- **allow** `command(x)` becomes `^x(\s[^;&|$<>]*)?$`: the command plus arguments, with no chaining, piping, substitution or redirection.
- **deny** `command(x)` becomes a match for `x` *anywhere* in the line, including after `;`, `&` or `|`.

Deny rules are evaluated before allow rules. In headless mode, any tool call that isn't allowed aborts the run, so add rules for the commands your tasks need.

## Example tasks
- *"After the nightly job finishes, run GPU diagnostics and report temperature, VRAM and power."*
- *"In repo X, check `git status`, run the test suite, and summarize failures."*
- *"Draft README and architecture docs for this repo. Don't commit."*
- *"Kick off the `JobFinder` scheduled task now."*

## Limitations
- Polling latency: up to `pollSeconds` plus agent runtime.
- Tasks run sequentially on one machine.
- Allowing interpreters (`node`, `python`, `npm run`) effectively allows whatever those scripts do. Scope them deliberately.
- The prefix secret is a capability, not a cryptographic signature. Anyone who can create files you *own* and who knows the prefix can queue tasks. See the threat model.

## License
[MIT](LICENSE)
