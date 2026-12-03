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
        B->>D: files.list (orderBy modifiedTime desc, paginated, owners(me))
    end
    B->>B: verify exact prefix, owners(me), fileId, dedupe (fileId, modifiedTime)
    B->>D: fetch non-empty task content (30s timeout, Retry-After backoff, 401 refresh)
    B->>B: atomic pre-execute checkpoint (state.json) + mode gate (dry-run / approve / auto)
    B->>A: spawn (shell:false) with per-task settings.json allowlist
    A-->>B: UTF-8 stdout/stderr (tail 20 KB) + tree-kill timeout guard
    B->>D: upload "agbridge-result-slug.txt" (UTF-8 multipart)
    B->>B: atomic heartbeat update (health.json) + redacted log (bridge.log)
    G->>D: read result
```

## Components (`src/bridge.mjs`)
| Part | Notes |
|---|---|
| Config & CLI | Fail-fast `validateConfig()` checks `secret` (`>=16` base64url chars), `mode` (`dry-run`/`approve`/`auto`), non-empty `executor` string array, and positive finite `pollSeconds` and `timeoutMinutes`. CLI execution is guarded via `import.meta.url` and directory setup is deferred to `ensureDirs()` so exported functions (`compilePermissions`, `poll`, `findTasks`, `extractSlug`, `validateConfig`, `writeJsonAtomic`, `isValidFileId`, `ensureDirs`) import cleanly in `node:test`. |
| OAuth | Desktop loopback redirect on `127.0.0.1:<random port>` with PKCE (S256), `error`/`state`/`code` validation prior to HTTP response, `/favicon.ico` filtering (`204`), server cleanup in `finally`, and a 5-minute listener timeout. Refresh tokens are persisted atomically to `data/token.json`. Scopes: `drive.readonly` to discover tasks, `drive.file` to create results. |
| HTTP Resilience | `drive()` and `tokenRequest()` apply `AbortSignal.timeout(30_000)` and up to 3 bounded retries on `429`, `5xx`, and network errors, honoring `Retry-After` (capped at 30 s) or `500 ms * 2^attempt + jitter`. `drive()` also performs 1 reactive token refresh + retry on `401`. |
| Discovery | `files.list` with `name contains '<prefix>' and 'me' in owners and trashed=false`, optional `modifiedTime > '<watermark - 5m>'` windowing, `orderBy=modifiedTime desc`, and `nextPageToken` pagination (with a seen-token cycle guard). Client-side checks enforce exact `startsWith`, `owners.some(o => o.me === true)`, and strict `isValidFileId()` (`/^[A-Za-z0-9_-]+$/`). |
| Content & Results | Google Docs export as `text/plain`; other files download raw via `alt=media`. Result uploads use multipart requests with explicit `; charset=utf-8` headers, prefixed with `exit code: <code>` (plus `(TIMED OUT after <N>m)` when killed by the timeout watchdog) and the trailing 20,000 characters of output. |
| Dedup & Atomic State | `data/state.json` maps `fileId -> modifiedTime` plus `watermark` (the latest clean `modifiedTime`). `writeJsonAtomic()` writes to a `0o600` sibling `${filePath}.${pid}.tmp` (cleaning up on write failure) and atomically renames over the target (`state.json`, `token.json`, `settings.json`, `pending/*.json`, `health.json`). Editing a task doc advances `modifiedTime` and re-queues it. |
| Execution | Tasks run FIFO (oldest-first) with per-task error isolation. `child_process.spawn(..., { shell: false })` runs in `data/tasks/<fileId>/` with `setEncoding("utf8")`, `output.log` teeing, `out.end()` guaranteed on `error`/`close`, exit code `124` fallback on timeout, and full process-tree termination on timeout or `AbortSignal` (`taskkill /pid <pid> /T /F` on Windows; detached process-group `SIGTERM` with 5 s `SIGKILL` escalation on POSIX). |
| Permissions | Readable `command(x)` rules in config are compiled via `compilePermissions()` into case-insensitive anchored regexes blocking `; & | $ < > \r \n` and backticks `` ` ``, then written atomically to a per-task `settings.json` passed through `agy --settings`. Global agent settings are never modified. |
| Operability | `watch` handles `SIGINT`/`SIGTERM` cleanly (waking any in-progress poll sleep immediately), writes timestamped secret-redacted logs (`slug (fileId)`) to stdout and `data/bridge.log` (swallowing log I/O errors so logging never crashes the daemon), and maintains `data/health.json` (`startedAt`, `pid`, `mode`, `lastPollAt`, `lastSuccessAt`, `lastError`, `consecutiveErrors`) inspected via `status`. |

## Design decisions
**Polling instead of push.** Drive push notifications need a public HTTPS endpoint, which is exactly what this project avoids. A 60 s poll costs one small list request per minute, about 1,440 a day, far below Drive's quota. One long-lived watcher process also avoids per-minute process start-up.

**Pre-execute checkpointing, FIFO ordering & `modifiedTime` watermark.** `poll()` sorts discovered tasks oldest-first (FIFO) and isolates each task's download and execution in its own `try/catch` so one unexportable doc never blocks valid tasks behind it. Each task's `(fileId, modifiedTime)` is checkpointed to `state.json` *after* `fetchContent()` succeeds with non-empty text and *immediately before* `execute()` or approval queueing. On clean polls, `state.watermark` advances so subsequent polls query `modifiedTime > watermark - 5m`, keeping API usage O(new tasks) without widening OAuth scopes to delete Drive files. To re-run a task, edit the doc (advancing `modifiedTime`) or create a new one.

**Atomic JSON persistence.** State, tokens, per-task settings, pending task descriptors, and health heartbeats are written to a sibling `${filePath}.${pid}.tmp` file and renamed over the target so a crash or power loss mid-write never leaves truncated JSON in `state.json` or `token.json`.

**Process-tree termination & UTF-8 stream safety.** On Windows, `child.kill()` terminates only the direct child process, leaving grandchild tools alive and holding stdio pipes open so `close` never fires. GravityBridge uses `taskkill /pid <pid> /T /F` on Windows and detached process-group signaling (`-pid` `SIGTERM`, escalating to `SIGKILL` after 5 s) on POSIX. Child `stdout`/`stderr` streams decode as UTF-8 (`setEncoding("utf8")`) so multi-byte characters split across chunk boundaries are never corrupted.

**Allowlist instead of `--dangerously-skip-permissions`.** Headless runs can't prompt, so the choices are "deny everything", "allow everything", or a precise allowlist. Allow rules match a *single* command using `[ \t]` (not `\s`) before arguments and rejecting `; & | $ < > \r \n` and backticks `` ` ``, so a permitted prefix cannot smuggle in a second command via chaining, multiline newlines, or command substitution. Deny rules match anywhere in the input and are evaluated first. Unrestricted shell file readers (`Get-Content`, `Select-String`) are excluded from `config.example.json` so they cannot bypass `read_file` denylists.

**`shell: false` everywhere.** Task text reaches `agy` as one argv element and is never interpreted by a shell.

**Zero dependencies & offline testability.** The supply-chain surface is Node itself, which matters for a daemon holding a Drive refresh token. `poll(cfg, deps)` and `findTasks(cfg, driveFn)` accept lightweight dependency injection so `test/bridge.test.mjs` (`node:test` + `node:assert/strict`) deterministically tests permission compilation, state transitions, pagination, retries/error recovery, and secret redaction across Node 18, 20, and 22 on Linux and Windows in GitHub Actions.

## Threat model
| Threat | Mitigation |
|---|---|
| Someone shares a malicious doc with you | Only files **owned** by the authenticated account are considered (`'me' in owners` in Drive query plus client-side `owners(me)` verification). |
| Accidental trigger by a normal doc | 144-bit random prefix plus exact client-side `startsWith` match. Collisions are effectively impossible. |
| Path traversal via malformed Drive `fileId` | Strict `/^[A-Za-z0-9_-]+$/` validation before building pending/`workRoot` paths, calling `fs.unlinkSync`, or constructing Drive URLs. |
| Prompt injection inside a task (e.g. "push to main", "read ~/.ssh") | Deny rules on `git push`/`reset`/`clean`, deletion, network tools, nested shells, scheduled-task registration, credential files, and the bridge's own `src/` and `config.json`. Unrestricted shell file readers (`Get-Content`, `Select-String`) are not allowlisted. |
| Command chaining, multiline, or backtick smuggling | Allow regexes reject `; & | $ < > \r \n` and `` ` `` (using `[ \t]` rather than `\s` after the command prefix). Deny regexes catch chained, multiline, and backtick-wrapped forms. |
| Secret prefix leakage in logs, result names, or pending queue | `extractSlug()` strips `agbridge-<secret>` and any secondary occurrence of `<secret>` (`replaceAll`), sanitizing to `[A-Za-z0-9._-]`. Logs and `data/pending/*.json` store/print only `slug` + `fileId`. |
| Leaked prefix | Rotate it with `gensecret`, then `instructions --upload`. An attacker still needs write access to *your* Drive as owner. |
| Leaked OAuth token | `data/` is gitignored. Revoke at myaccount.google.com/permissions. |
| Runaway task or orphaned grandchild processes | `timeoutMinutes` triggers full process-tree termination (`taskkill /T /F` on Windows; process-group `SIGTERM`/`SIGKILL` on POSIX), alongside `--print-timeout` on `agy`. |

**Residual risk.** Allowlisted interpreters (`node`, `python`, `npm run`) can do anything their scripts do. The prefix is a capability and anyone holding it plus owner-level Drive write access can queue work. For untrusted settings, use `approve` mode.

## Secret hygiene
| Item | Location | In git? |
|---|---|---|
| Prefix secret | `config.json` | No (gitignored) |
| OAuth client | `credentials.json` | No |
| Refresh token | `data/token.json` | No |
| Task prompts, logs (`bridge.log`), heartbeat (`health.json`), pending queue, rendered Gemini instructions | `data/` | No |
| Secret *generator* (`crypto.randomBytes(18)` -> base64url) | `src/bridge.mjs` | Yes. Security comes from the random value, not from hiding the algorithm. |

The Gemini instructions live in git as `gemini-instructions.template.md` with a `{{TASK_PREFIX}}` placeholder. The real prefix is only substituted into the gitignored `data/` copy that gets uploaded to Drive.
