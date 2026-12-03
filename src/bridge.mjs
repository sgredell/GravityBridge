// GravityBridge: watches Google Drive for secret-named task files written by
// Gemini and runs them locally through Antigravity. Zero dependencies (Node 18+).
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), "..");
const DATA = path.join(ROOT, "data");
const P = {
  config: path.join(ROOT, "config.json"),
  creds: path.join(ROOT, "credentials.json"),
  token: path.join(DATA, "token.json"),
  state: path.join(DATA, "state.json"),
  pending: path.join(DATA, "pending"),
  log: path.join(DATA, "bridge.log"),
  health: path.join(DATA, "health.json"),
};

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
].join(" ");
const VALID_MODES = new Set(["dry-run", "approve", "auto"]);
const HTTP_TIMEOUT_MS = 30_000;
const HTTP_MAX_RETRIES = 3;
const HTTP_RETRY_BASE_MS = 500;
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;
const GDOC = "application/vnd.google-apps.document";

let activeLogFile = null;

export function ensureDirs(enableFileLog = true) {
  fs.mkdirSync(P.pending, { recursive: true });
  if (enableFileLog) activeLogFile = P.log;
}

function formatLogLine(...args) {
  const msg = args
    .map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a)))
    .join(" ");
  return `${new Date().toISOString()} ${msg}`;
}

function log(...args) {
  const line = formatLogLine(...args);
  console.log(line);
  if (activeLogFile) {
    try {
      fs.appendFileSync(activeLogFile, line + "\n", "utf8");
    } catch {
      // Never crash the daemon due to a log-file write failure.
    }
  }
}

function readJson(filePath, fallback) {
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : fallback;
}

export function writeJsonAtomic(filePath, value, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: "utf8", mode });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

export function isValidFileId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_-]+$/.test(id);
}

export function extractSlug(name, secret, fallbackId = "") {
  let stripped = typeof name === "string" ? name : "";
  if (secret) {
    stripped = stripped.replaceAll(`agbridge-${secret}`, "").replaceAll(secret, "");
  }
  const cleaned = stripped
    .replace(/^[-_\s]+/, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return cleaned || fallbackId || "task";
}

export function validateConfig(raw, defaultWorkRoot = path.join(DATA, "tasks")) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid config: expected a JSON object");
  }
  // base64url-only also keeps the secret safe to embed in the Drive query string.
  if (typeof raw.secret !== "string" || !/^[A-Za-z0-9_-]{16,}$/.test(raw.secret)) {
    throw new Error(
      "Set a random `secret` (>=16 base64url chars) in config.json (node src/bridge.mjs gensecret)"
    );
  }
  const cfg = {
    mode: "approve",
    pollSeconds: 60,
    timeoutMinutes: 60,
    workRoot: defaultWorkRoot,
    ...raw,
  };
  if (!VALID_MODES.has(cfg.mode)) {
    throw new Error(
      `Invalid config: \`mode\` must be one of dry-run, approve, auto (got ${JSON.stringify(cfg.mode)})`
    );
  }
  if (
    !Array.isArray(cfg.executor) ||
    cfg.executor.length === 0 ||
    !cfg.executor.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("Invalid config: `executor` must be a non-empty array of non-empty strings");
  }
  if (typeof cfg.pollSeconds !== "number" || !Number.isFinite(cfg.pollSeconds) || cfg.pollSeconds <= 0) {
    throw new Error(
      `Invalid config: \`pollSeconds\` must be a positive number (got ${JSON.stringify(cfg.pollSeconds)})`
    );
  }
  if (
    typeof cfg.timeoutMinutes !== "number" ||
    !Number.isFinite(cfg.timeoutMinutes) ||
    cfg.timeoutMinutes <= 0
  ) {
    throw new Error(
      `Invalid config: \`timeoutMinutes\` must be a positive number (got ${JSON.stringify(cfg.timeoutMinutes)})`
    );
  }
  return cfg;
}

function config() {
  const c = readJson(P.config);
  if (!c) throw new Error("config.json missing; copy config.example.json and edit it");
  return validateConfig(c);
}

// ---------- HTTP resilience helpers ----------
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function retryDelayMs(attempt, retryAfterHeader) {
  if (retryAfterHeader) {
    const secs = Number(retryAfterHeader);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
  }
  const exp = HTTP_RETRY_BASE_MS * 2 ** attempt;
  const jitter = Math.floor(Math.random() * HTTP_RETRY_BASE_MS);
  return exp + jitter;
}

// ---------- OAuth (loopback + PKCE) ----------
function oauthClient() {
  const j = readJson(P.creds);
  if (!j) throw new Error("credentials.json missing (Google Cloud 'Desktop app' OAuth client JSON)");
  return j.installed || j.web;
}
const b64 = (b) => b.toString("base64url");

async function authLogin() {
  ensureDirs(true);
  const cl = oauthClient();
  const verifier = b64(crypto.randomBytes(32));
  const challenge = b64(crypto.createHash("sha256").update(verifier).digest());
  const state = b64(crypto.randomBytes(8));
  const server = http.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const redirect = `http://127.0.0.1:${server.address().port}`;
  const url =
    "https://accounts.google.com/o/oauth2/v2/auth?" +
    new URLSearchParams({
      client_id: cl.client_id,
      redirect_uri: redirect,
      response_type: "code",
      scope: SCOPES,
      code_challenge: challenge,
      code_challenge_method: "S256",
      access_type: "offline",
      prompt: "consent",
      state,
    });
  console.log("Open this URL in your browser:\n\n" + url + "\n");
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(authTimer);
        fn(val);
      };
      const authTimer = setTimeout(() => {
        finish(reject, new Error("OAuth login timed out after 5 minutes"));
      }, AUTH_TIMEOUT_MS);

      server.on("request", (req, res) => {
        const parsed = new URL(req.url || "/", redirect);
        if (parsed.pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        const q = parsed.searchParams;
        const err = q.get("error");
        if (err) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`GravityBridge authorization failed (${err}). You can close this tab.`);
          return finish(reject, new Error(`OAuth error: ${err}`));
        }
        if (q.get("state") !== state) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("GravityBridge authorization failed (state mismatch). You can close this tab.");
          return finish(reject, new Error("state mismatch"));
        }
        const authCode = q.get("code");
        if (!authCode) {
          res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("GravityBridge authorization failed (missing code). You can close this tab.");
          return finish(reject, new Error("missing authorization code"));
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("GravityBridge authorized. You can close this tab.");
        finish(resolve, authCode);
      });
    });
  } finally {
    server.close();
  }
  const t = await tokenRequest({
    code,
    code_verifier: verifier,
    redirect_uri: redirect,
    grant_type: "authorization_code",
  });
  t.expires_at = Date.now() + t.expires_in * 1000;
  writeJsonAtomic(P.token, t);
  log("Authorized. Token saved to", P.token);
}

async function tokenRequest(extra) {
  const cl = oauthClient();
  const body = new URLSearchParams({
    client_id: cl.client_id,
    client_secret: cl.client_secret,
    ...extra,
  });
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt < HTTP_MAX_RETRIES) {
        await sleep(retryDelayMs(attempt));
        continue;
      }
      throw err;
    }
    if (isRetryableStatus(r.status) && attempt < HTTP_MAX_RETRIES) {
      const retryAfter = r.headers.get("retry-after");
      await r.body?.cancel().catch(() => {});
      await sleep(retryDelayMs(attempt, retryAfter));
      continue;
    }
    const text = await r.text();
    let j;
    try {
      j = JSON.parse(text);
    } catch {
      j = text;
    }
    if (!r.ok) throw new Error(`token error (${r.status}): ${typeof j === "string" ? j : JSON.stringify(j)}`);
    return j;
  }
}

async function accessToken(forceRefresh = false) {
  const t = readJson(P.token);
  if (!t) throw new Error("Not authorized. Run: node src/bridge.mjs auth");
  if (!forceRefresh && t.expires_at - 60000 > Date.now()) return t.access_token;
  const n = await tokenRequest({ refresh_token: t.refresh_token, grant_type: "refresh_token" });
  const merged = { ...t, ...n, expires_at: Date.now() + n.expires_in * 1000 };
  writeJsonAtomic(P.token, merged);
  return merged.access_token;
}

async function drive(pathAndQuery, init = {}, raw = false) {
  let refreshed = false;
  let token = await accessToken(false);
  for (let attempt = 0; ; ) {
    let r;
    try {
      r = await fetch("https://www.googleapis.com" + pathAndQuery, {
        ...init,
        headers: { ...(init.headers || {}), Authorization: "Bearer " + token },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
    } catch (err) {
      if (attempt < HTTP_MAX_RETRIES) {
        await sleep(retryDelayMs(attempt));
        attempt++;
        continue;
      }
      throw err;
    }
    if (r.status === 401 && !refreshed) {
      await r.body?.cancel().catch(() => {});
      refreshed = true;
      token = await accessToken(true);
      continue;
    }
    if (isRetryableStatus(r.status) && attempt < HTTP_MAX_RETRIES) {
      const retryAfter = r.headers.get("retry-after");
      await r.body?.cancel().catch(() => {});
      await sleep(retryDelayMs(attempt, retryAfter));
      attempt++;
      continue;
    }
    if (!r.ok) throw new Error(`Drive ${r.status}: ${await r.text()}`);
    return raw ? r : r.json();
  }
}

// ---------- Drive task discovery ----------
export async function findTasks(cfg, driveFn = drive, options = {}) {
  const prefix = `agbridge-${cfg.secret}`;
  let q = `name contains '${prefix}' and trashed=false and 'me' in owners`;
  if (typeof options.since === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(options.since)) {
    q += ` and modifiedTime > '${options.since}'`;
  }
  const files = [];
  const seenTokens = new Set();
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      q,
      fields: "nextPageToken,files(id,name,mimeType,modifiedTime,owners(me))",
      orderBy: "modifiedTime desc",
      pageSize: "50",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await driveFn("/drive/v3/files?" + params);
    // 'contains' matches token prefixes; enforce exact prefix and ownership client-side too.
    for (const f of res.files || []) {
      if (
        typeof f.name === "string" &&
        f.name.startsWith(prefix) &&
        Array.isArray(f.owners) &&
        f.owners.some((o) => o && o.me === true)
      ) {
        files.push(f);
      }
    }
    pageToken = res.nextPageToken || "";
    if (pageToken) {
      if (seenTokens.has(pageToken)) break;
      seenTokens.add(pageToken);
    }
  } while (pageToken);
  return files;
}

async function fetchContent(f, driveFn = drive) {
  if (!isValidFileId(f.id)) throw new Error(`Invalid fileId: ${String(f.id)}`);
  const url =
    f.mimeType === GDOC
      ? `/drive/v3/files/${f.id}/export?mimeType=text/plain`
      : `/drive/v3/files/${f.id}?alt=media`;
  return (await driveFn(url, {}, true)).text();
}

async function uploadResult(name, text, driveFn = drive) {
  const boundary = "gb" + crypto.randomBytes(6).toString("hex");
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify({
      name,
      mimeType: "text/plain",
    })}\r\n` +
    `--${boundary}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n--${boundary}--`;
  await driveFn("/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
}

// ---------- Execution ----------
// On Windows agy's plain `command(x)` prefix rules don't match, but `regex:` rules do (verified).
// Config stays human-readable; we compile `command(x)` here:
//  allow -> exact command (+ args) with NO chaining/redirect/newline/backtick chars (; & | $ < > \r \n `)
//  deny  -> matches the command anywhere in the line, including after chaining operators or backticks
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function compilePermissions(p) {
  const base = p || {};
  const conv = (rules, deny) =>
    (rules || []).map((r) => {
      const m = /^command\((.*)\)$/s.exec(r);
      if (!m || m[1].startsWith("regex:")) return r;
      const x = esc(m[1]);
      return deny
        ? `command(regex:(?i)^[\\s\\S]*(?:^|[\\s;&|(\`/\\\\])${x}(?:\\.exe)?(?:[\\s\`;|&)][\\s\\S]*)?$)`
        : `command(regex:(?i)^${x}(?:[ \\t][^;&|$<>\\r\\n\`]*)?$)`;
    });
  return { ...base, allow: conv(base.allow, false), deny: conv(base.deny, true) };
}

function killProcessTree(p) {
  if (!p.pid) return null;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/pid", String(p.pid), "/T", "/F"], {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    killer.on("error", () => {
      try {
        p.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    });
    return null;
  }
  try {
    process.kill(-p.pid, "SIGTERM");
  } catch {
    try {
      p.kill("SIGTERM");
    } catch {
      // Ignore if already exited.
    }
  }
  const escalation = setTimeout(() => {
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {
      try {
        p.kill("SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }, 5_000);
  escalation.unref?.();
  return escalation;
}

function runExecutor(cfg, id, prompt, signal) {
  if (!isValidFileId(id)) throw new Error(`Invalid fileId: ${String(id)}`);
  const dir = path.join(cfg.workRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, "task.md");
  prompt = (cfg.promptPreamble ? cfg.promptPreamble + "\n\n---\n\n" : "") + prompt;
  fs.writeFileSync(promptFile, prompt, "utf8");
  // {settings} -> path to a per-task settings.json holding the permission whitelist (never saved globally)
  // {add_dirs} -> expands to one `--add-dir X` pair per entry in cfg.addDirs
  const settings = path.join(dir, "settings.json");
  writeJsonAtomic(settings, { permissions: compilePermissions(cfg.permissions || {}) });
  const [cmd, ...args] = cfg.executor
    .flatMap((a) => (a === "{add_dirs}" ? (cfg.addDirs || []).flatMap((d) => ["--add-dir", d]) : [a]))
    .map((a) =>
      a
        .replaceAll("{prompt}", prompt)
        .replaceAll("{prompt_file}", promptFile)
        .replaceAll("{dir}", dir)
        .replaceAll("{settings}", settings)
    );
  return new Promise((resolve) => {
    const out = fs.createWriteStream(path.join(dir, "output.log"), { encoding: "utf8" });
    // shell:false so task text can never be interpreted by a shell.
    const p = spawn(cmd, args, {
      cwd: dir,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    if (p.stdout) p.stdout.setEncoding("utf8");
    if (p.stderr) p.stderr.setEncoding("utf8");
    let buf = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killEscalationTimer = null;
    const cap = (d) => {
      buf = (buf + d).slice(-20000);
      out.write(d);
    };
    p.stdout?.on("data", cap);
    p.stderr?.on("data", cap);

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      cap("\n[GravityBridge] Shutdown requested; terminating process tree.\n");
      killEscalationTimer = killProcessTree(p);
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (signal) signal.removeEventListener("abort", onAbort);
      out.end();
      resolve(result);
    };

    const timeoutMinutes = cfg.timeoutMinutes || 60;
    const timer = setTimeout(() => {
      timedOut = true;
      cap(`\n[GravityBridge] Task timed out after ${timeoutMinutes} minute(s); terminating process tree.\n`);
      killEscalationTimer = killProcessTree(p);
    }, timeoutMinutes * 60_000);

    p.on("error", (e) => {
      finish({ code: -1, timedOut, text: "spawn error: " + e.message });
    });
    p.on("close", (code, signal) => {
      const note = timedOut
        ? `[TIMED OUT after ${timeoutMinutes}m]`
        : signal
          ? `[terminated by ${signal}]`
          : "";
      const text = note && !buf.includes(note) ? `${buf}\n${note}`.trim() : buf;
      finish({ code: code ?? (timedOut ? 124 : -1), timedOut, text });
    });
  });
}

async function execute(cfg, task, signal) {
  const slug = task.slug || extractSlug(task.name || "", cfg.secret, task.id);
  log("Running task", `${slug} (${task.id})`);
  const r = await runExecutor(cfg, task.id, task.content, signal);
  log("Task finished", `${slug} (${task.id})`, "exit", r.code, r.timedOut ? "(timed out)" : "");
  if (cfg.uploadResults) {
    try {
      const header = r.timedOut
        ? `exit code: ${r.code} (TIMED OUT after ${cfg.timeoutMinutes || 60}m)`
        : `exit code: ${r.code}`;
      await uploadResult(`agbridge-result-${slug}.txt`, `${header}\n\n${r.text}`);
    } catch (e) {
      log("result upload failed:", e.message);
    }
  }
}

// ---------- Main loop & health ----------
function pendingFile(id, pendingDir = P.pending) {
  if (!isValidFileId(id)) throw new Error(`Invalid fileId: ${String(id)}`);
  return path.join(pendingDir, `${id}.json`);
}

function updateHealth(patch) {
  const prev = readJson(P.health, {
    lastPollAt: null,
    lastSuccessAt: null,
    lastError: null,
    consecutiveErrors: 0,
  });
  const next = { ...prev, ...patch };
  writeJsonAtomic(P.health, next);
  return next;
}

const WATERMARK_SKEW_MS = 5 * 60 * 1000;

export async function poll(cfg, deps = {}) {
  const {
    findTasks: findTasksFn = findTasks,
    fetchContent: fetchContentFn = fetchContent,
    execute: executeFn = execute,
    readJson: readJsonFn = readJson,
    writeJson: writeJsonFn = writeJsonAtomic,
    stateFile = P.state,
    pendingDir = P.pending,
    log: logFn = log,
    signal,
  } = deps;

  const state = readJsonFn(stateFile, { seen: {} }) || { seen: {} };
  if (!state.seen || typeof state.seen !== "object") state.seen = {};

  let since;
  if (typeof state.watermark === "string") {
    const ms = Date.parse(state.watermark);
    if (Number.isFinite(ms)) since = new Date(Math.max(0, ms - WATERMARK_SKEW_MS)).toISOString();
  }

  const files = await findTasksFn(cfg, undefined, since ? { since } : {});
  // Process oldest-first (FIFO) so tasks queued within the same poll window run in order.
  const ordered = [...files].sort((a, b) =>
    String(a.modifiedTime || "").localeCompare(String(b.modifiedTime || ""))
  );
  const processed = [];
  const errors = [];
  let maxSeenTime = typeof state.watermark === "string" ? state.watermark : "";

  for (const f of ordered) {
    if (signal?.aborted) break;
    if (!isValidFileId(f.id)) {
      logFn("Skipping task with invalid fileId:", String(f.id));
      continue;
    }
    if (state.seen[f.id] === f.modifiedTime) {
      if (f.modifiedTime && f.modifiedTime > maxSeenTime) maxSeenTime = f.modifiedTime;
      continue;
    }

    const slug = extractSlug(f.name, cfg.secret, f.id);
    let rawContent;
    try {
      // Fetch content BEFORE checkpointing so transient download errors or
      // mid-edit empty documents never permanently drop a task.
      rawContent = await fetchContentFn(f);
    } catch (err) {
      logFn("Task fetch failed:", `${slug} (${f.id})`, err?.message || String(err));
      errors.push(err);
      continue;
    }

    const content = typeof rawContent === "string" ? rawContent.trim() : "";
    if (!content) continue;

    const task = { id: f.id, slug, content };

    // Pre-execute checkpoint: mark seen immediately before side effects or queueing.
    state.seen[f.id] = f.modifiedTime;
    if (f.modifiedTime && f.modifiedTime > maxSeenTime) maxSeenTime = f.modifiedTime;
    writeJsonFn(stateFile, state);

    try {
      if (cfg.mode === "auto") {
        await executeFn(cfg, task, signal);
      } else if (cfg.mode === "approve") {
        writeJsonFn(pendingFile(f.id, pendingDir), task);
        logFn("Pending approval:", `${slug} (${f.id})`, `(node src/bridge.mjs approve ${f.id})`);
      } else {
        logFn("[dry-run]", `${slug} (${f.id})\n` + content);
      }
      processed.push(task);
    } catch (err) {
      logFn("Task execution error:", `${slug} (${f.id})`, err?.message || String(err));
      errors.push(err);
    }
  }

  if (errors.length === 0 && maxSeenTime && maxSeenTime !== state.watermark) {
    state.watermark = maxSeenTime;
    writeJsonFn(stateFile, state);
  }
  if (errors.length > 0) throw errors[0];
  return processed;
}

function printStatus() {
  let configStatus = "missing";
  try {
    const cfg = config();
    configStatus = `valid (mode=${cfg.mode}, pollSeconds=${cfg.pollSeconds}, timeoutMinutes=${cfg.timeoutMinutes})`;
  } catch (e) {
    configStatus = `invalid (${e.message})`;
  }
  const tokenPresent = fs.existsSync(P.token);
  const state = readJson(P.state, { seen: {} });
  const seenCount = Object.keys(state?.seen || {}).length;
  const pendingFiles = fs.existsSync(P.pending)
    ? fs.readdirSync(P.pending).filter((f) => f.endsWith(".json"))
    : [];
  const health = readJson(P.health, null);

  console.log("GravityBridge Status");
  console.log("--------------------");
  console.log("Config:            ", configStatus);
  console.log("OAuth token:       ", tokenPresent ? "present" : "missing");
  console.log("Seen tasks:        ", seenCount);
  console.log("Pending approvals: ", pendingFiles.length);
  console.log("Log file:          ", P.log);
  if (health) {
    console.log("Last poll:         ", health.lastPollAt || "never");
    console.log("Last success:      ", health.lastSuccessAt || "never");
    console.log("Consecutive errors:", health.consecutiveErrors ?? 0);
    console.log("Last error:        ", health.lastError || "none");
    if (health.pid) console.log("Last daemon PID:   ", health.pid);
  } else {
    console.log("Heartbeat:          none recorded yet (run `watch` or `once`)");
  }
}

async function runWatch(cfg) {
  ensureDirs(true);
  const shutdownAc = new AbortController();
  let stopping = false;
  let wakeSleep = null;

  const onSignal = (sig) => {
    if (stopping) return;
    stopping = true;
    log(`Received ${sig}; shutting down gracefully...`);
    shutdownAc.abort();
    if (wakeSleep) wakeSleep();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    updateHealth({
      startedAt: new Date().toISOString(),
      pid: process.pid,
      mode: cfg.mode,
    });
  } catch (e) {
    log("health write error:", e.message);
  }
  log(`Watching Drive every ${cfg.pollSeconds}s, mode=${cfg.mode}`);

  try {
    while (!stopping) {
      const pollStartedAt = new Date().toISOString();
      try {
        await poll(cfg, { signal: shutdownAc.signal });
        try {
          updateHealth({
            pid: process.pid,
            mode: cfg.mode,
            lastPollAt: pollStartedAt,
            lastSuccessAt: new Date().toISOString(),
            lastError: null,
            consecutiveErrors: 0,
          });
        } catch (he) {
          log("health write error:", he.message);
        }
      } catch (e) {
        log("poll error:", e.message);
        try {
          const prev = readJson(P.health, { consecutiveErrors: 0 });
          updateHealth({
            pid: process.pid,
            mode: cfg.mode,
            lastPollAt: pollStartedAt,
            lastError: e.message,
            consecutiveErrors: (prev.consecutiveErrors || 0) + 1,
          });
        } catch (he) {
          log("health write error:", he.message);
        }
      }
      if (stopping) break;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          wakeSleep = null;
          resolve();
        }, cfg.pollSeconds * 1000);
        wakeSleep = () => {
          clearTimeout(timer);
          wakeSleep = null;
          resolve();
        };
      });
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    log("GravityBridge stopped.");
  }
}

async function main(argv = process.argv) {
  const [, , cmd = "watch", arg] = argv;
  if (cmd === "gensecret") {
    console.log(b64(crypto.randomBytes(18)));
  } else if (cmd === "status") {
    printStatus();
  } else if (cmd === "auth") {
    await authLogin();
  } else if (cmd === "once") {
    ensureDirs(true);
    const cfg = config();
    const pollStartedAt = new Date().toISOString();
    try {
      await poll(cfg);
      updateHealth({
        pid: process.pid,
        mode: cfg.mode,
        lastPollAt: pollStartedAt,
        lastSuccessAt: new Date().toISOString(),
        lastError: null,
        consecutiveErrors: 0,
      });
    } catch (e) {
      const prev = readJson(P.health, { consecutiveErrors: 0 });
      updateHealth({
        pid: process.pid,
        mode: cfg.mode,
        lastPollAt: pollStartedAt,
        lastError: e.message,
        consecutiveErrors: (prev.consecutiveErrors || 0) + 1,
      });
      throw e;
    }
  } else if (cmd === "instructions") {
    // Render the Gemini instructions with the real prefix (kept out of git), optionally upload to Drive.
    ensureDirs(true);
    const cfg = config();
    const text = fs
      .readFileSync(path.join(ROOT, "gemini-instructions.template.md"), "utf8")
      .replaceAll("{{TASK_PREFIX}}", `agbridge-${cfg.secret}`);
    const out = path.join(DATA, "ANTIGRAVITY-BRIDGE-INSTRUCTIONS.md");
    fs.writeFileSync(out, text, "utf8");
    log("Rendered", out);
    if (arg === "--upload") {
      await uploadResult("ANTIGRAVITY-BRIDGE-INSTRUCTIONS.md", text);
      log("Uploaded to Drive");
    }
  } else if (cmd === "pending") {
    if (!fs.existsSync(P.pending)) {
      console.log("No pending tasks.");
      return;
    }
    const entries = fs.readdirSync(P.pending).filter((f) => f.endsWith(".json"));
    if (entries.length === 0) {
      console.log("No pending tasks.");
      return;
    }
    let secret = "";
    try {
      secret = config().secret;
    } catch {
      // Allow listing pending tasks even if config is unavailable; strip generic prefix below.
    }
    for (const f of entries) {
      const t = readJson(path.join(P.pending, f));
      const rawName = typeof t.name === "string" ? t.name.replace(/^agbridge-[A-Za-z0-9_-]+-?/, "") : "";
      const slug = t.slug || extractSlug(rawName, secret, t.id);
      console.log(`\n== ${t.id}  ${slug}\n${t.content}`);
    }
  } else if (cmd === "approve") {
    ensureDirs(true);
    if (!isValidFileId(arg)) throw new Error("Invalid fileId: " + String(arg || ""));
    const cfg = config();
    const pf = pendingFile(arg);
    const t = readJson(pf);
    if (!t) throw new Error("no such pending task: " + arg);
    fs.unlinkSync(pf);
    await execute(cfg, t);
  } else if (cmd === "watch") {
    const cfg = config();
    await runWatch(cfg);
  } else {
    throw new Error("unknown command " + cmd);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  main(process.argv).catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
