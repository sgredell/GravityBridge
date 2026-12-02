# Architecture

## Problem
Mobile AI assistants are good at capturing intent ("when the nightly job finishes, check the GPU stats"), but they can't act on a home workstation. The usual fixes, such as port forwarding, ngrok or Cloudflare tunnels, or a self-hosted webhook, all expose an inbound endpoint on a machine that holds source code, credentials and a GPU. Many residential connections (CGNAT, 5G home internet) can't accept inbound connections at all.

## Approach: Drive as a durable, authenticated message queue
Gemini can already write to Google Drive, and Drive has strong authentication, durability and mobile access. GravityBridge uses it as a queue:

```mermaid
sequenceDiagram
    participant G as Gemini (phone)
    participant D as Google Drive
    participant B as GravityBridge
    participant A as agy (headless)
    G->>D: create "agbridge-PREFIX-slug" (task prompt)
    loop every pollSeconds
        B->>D: files.list name contains PREFIX, owner = me
    end
    B->>B: verify exact prefix, dedupe (fileId, modifiedTime)
    B->>B: mode gate (dry-run / approve / auto)
    B->>A: spawn with per-task settings.json allowlist
    A-->>B: stdout/stderr (tail 20 KB)
    B->>D: upload "agbridge-result-slug.txt"
    G->>D: read result
```

## Components (`src/bridge.mjs`)
| Part | Notes |
|---|---|
| OAuth | Desktop loopback redirect on `127.0.0.1:<random port>` with PKCE (S256) and a `state` check. The refresh token is stored in `data/token.json`. Scopes: `drive.readonly` to discover tasks, `drive.file` to create results. |
| Discovery | `files.list` with `name contains '<prefix>' and 'me' in owners and trashed=false`, then re-checked client-side with `startsWith`, because Drive `contains` matches on tokens. |
| Content | Google Docs are exported as `text/plain`. Other files are downloaded raw. |
| Dedup | `data/state.json` maps `fileId → modifiedTime`. Editing a task doc re-queues it. |
| Execution | `child_process.spawn(..., { shell: false })` in `data/tasks/<fileId>/`, with a timeout kill, output tee'd to `output.log`, and the tail uploaded. |
| Permissions | The `allow`/`deny` rules in config are compiled to anchored regexes and written to a per-task `settings.json` passed through `agy --settings`. Global agent settings are never changed. |

## Design decisions
**Polling instead of push.** Drive push notifications need a public HTTPS endpoint, which is exactly what this project avoids. A 60 s poll costs one tiny list request per minute, about 1,440 a day, far below Drive's quota. One long-lived watcher process also avoids per-minute process start-up.

**At-most-once over at-least-once.** A task is marked as seen *before* it runs. If the machine crashes mid-task, the task isn't replayed. A dropped task is a minor annoyance, but a replayed `git commit` or job trigger is a correctness bug. To re-run a task, edit the doc, which changes `modifiedTime`, or create a new one.

**Allowlist instead of `--dangerously-skip-permissions`.** Headless runs can't prompt, so the choices are "deny everything", "allow everything" or a precise allowlist. Allow rules match a *single* command with no `; & | $ < >`, so a permitted prefix can't smuggle in a second command. Deny rules match anywhere in the line and are evaluated first. The agent is told the rules in a preamble so it doesn't waste a run on a denied command.

**`shell: false` everywhere.** Task text reaches `agy` as one argv element and is never interpreted by a shell.

**No dependencies.** The supply-chain surface is Node itself, which matters for a daemon that holds a Drive refresh token.

## Threat model
| Threat | Mitigation |
|---|---|
| Someone shares a malicious doc with you | Only files **owned** by the authenticated account are considered. Shared files fail `'me' in owners`. |
| Accidental trigger by a normal doc | 144-bit random prefix. Collisions are effectively impossible. |
| Prompt injection inside a task (e.g. "push to main", "read ~/.ssh") | Deny rules on `git push`/`reset`/`clean`, deletion, network tools, nested shells, scheduled-task registration, the credential files, and the bridge's own `src/` and `config.json`, so the agent can't widen its own allowlist. |
| Command chaining past the allowlist | Allow regexes reject `; & | $ < >`. Deny regexes catch chained forms. |
| Leaked prefix | Rotate it with `gensecret`, then `instructions --upload`. An attacker still needs write access to *your* Drive as owner. |
| Leaked OAuth token | `data/` is gitignored. Revoke at myaccount.google.com/permissions. |
| Runaway task | `timeoutMinutes` kill, plus `--print-timeout` on `agy`. |

**Residual risk.** Allowlisted interpreters (`node`, `python`, `npm run`) can do anything their scripts do. The prefix is a capability and anyone holding it plus owner-level Drive write access can queue work. For untrusted settings, use `approve` mode.

## Secret hygiene
| Item | Location | In git? |
|---|---|---|
| Prefix secret | `config.json` | No (gitignored) |
| OAuth client | `credentials.json` | No |
| Refresh token | `data/token.json` | No |
| Task prompts, logs, rendered Gemini instructions | `data/` | No |
| Secret *generator* (`crypto.randomBytes(18)` → base64url) | `src/bridge.mjs` | Yes. Security comes from the random value, not from hiding the algorithm. |

The Gemini instructions live in git as `gemini-instructions.template.md` with a `{{TASK_PREFIX}}` placeholder. The real prefix is only substituted into the gitignored `data/` copy that gets uploaded to Drive.
