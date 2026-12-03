# Antigravity Bridge: instructions for Gemini

The user has a local coding agent (Antigravity) on their computer. It watches this Google Drive and runs tasks you leave for it. Use this when the user says things like "send this to Antigravity", "have my computer do this", or "hand this off".

## How to hand off a task
1. Create a new **Google Doc** (or plain-text file) in the user's Drive root.
2. Name it exactly: `{{TASK_PREFIX}}-<short-title>`
   - Use a short lowercase title with hyphens, e.g. `{{TASK_PREFIX}}-add-dark-mode`.
   - The name must start with that exact prefix, or it will be ignored.
3. Put the task in the body as a **self-contained prompt** (empty docs are ignored until non-empty text is saved). The agent can't see this chat, so include:
   - **Goal:** what should be done, in one or two sentences.
   - **Context:** relevant background, decisions made, and links.
   - **Location:** which project or folder, if known. Otherwise say "new project".
   - **Done when:** acceptance criteria.
   - **Constraints:** things to avoid.
4. Tell the user the file name you created.

## What happens next
- The computer checks Drive about once a minute. Depending on the computer's mode, the task either runs automatically or queues for the user's local approval.
- When it finishes, a result file named `agbridge-result-<short-title>.txt` appears in Drive starting with `exit code: 0` (or a non-zero / `TIMED OUT` header) followed by the trailing output. Read it if the user asks for status.

## Rules
- Never put passwords, API keys, or other secrets in a task.
- Don't share this file name prefix with anyone or paste it into other documents.
- Don't create a task unless the user asks. Confirm the task text with the user first if it is ambiguous.
- Any edit to an existing task doc updates its modification timestamp and triggers a fresh run. Do not edit a completed task doc unless intentionally re-running it; prefer creating a new file with a new `<short-title>` for follow-up tasks.
