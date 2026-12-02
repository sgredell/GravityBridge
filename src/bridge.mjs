// GravityBridge: watches Google Drive for secret-named task files written by
// Gemini and runs them locally through Antigravity. Zero dependencies (Node 18+).
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DATA = path.join(ROOT, "data");
const P = {
  config: path.join(ROOT, "config.json"),
  creds: path.join(ROOT, "credentials.json"),
  token: path.join(DATA, "token.json"),
  state: path.join(DATA, "state.json"),
  pending: path.join(DATA, "pending"),
};
fs.mkdirSync(P.pending, { recursive: true });

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/drive.file",
].join(" ");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const readJson = (f, d) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : d);
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

function config() {
  const c = readJson(P.config);
  if (!c) throw new Error("config.json missing; copy config.example.json and edit it");
  // base64url-only also keeps the secret safe to embed in the Drive query string.
  if (!/^[A-Za-z0-9_-]{16,}$/.test(c.secret || ""))
    throw new Error("Set a random `secret` (>=16 base64url chars) in config.json (node src/bridge.mjs gensecret)");
  return { mode: "approve", pollSeconds: 60, timeoutMinutes: 60, workRoot: path.join(DATA, "tasks"), ...c };
}

// ---------- OAuth (loopback + PKCE) ----------
function oauthClient() {
  const j = readJson(P.creds);
  if (!j) throw new Error("credentials.json missing (Google Cloud 'Desktop app' OAuth client JSON)");
  return j.installed || j.web;
}
const b64 = (b) => b.toString("base64url");

async function authLogin() {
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
      client_id: cl.client_id, redirect_uri: redirect, response_type: "code", scope: SCOPES,
      code_challenge: challenge, code_challenge_method: "S256", access_type: "offline",
      prompt: "consent", state,
    });
  console.log("Open this URL in your browser:\n\n" + url + "\n");
  const code = await new Promise((resolve, reject) => {
    server.on("request", (req, res) => {
      const q = new URL(req.url, redirect).searchParams;
      res.end("GravityBridge authorized. You can close this tab.");
      if (q.get("state") !== state) return reject(new Error("state mismatch"));
      q.get("code") ? resolve(q.get("code")) : reject(new Error(q.get("error")));
    });
  });
  server.close();
  const t = await tokenRequest({
    code, code_verifier: verifier, redirect_uri: redirect, grant_type: "authorization_code",
  });
  t.expires_at = Date.now() + t.expires_in * 1000;
  writeJson(P.token, t);
  log("Authorized. Token saved to", P.token);
}

async function tokenRequest(extra) {
  const cl = oauthClient();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cl.client_id, client_secret: cl.client_secret, ...extra }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("token error: " + JSON.stringify(j));
  return j;
}

async function accessToken() {
  const t = readJson(P.token);
  if (!t) throw new Error("Not authorized. Run: node src/bridge.mjs auth");
  if (t.expires_at - 60000 > Date.now()) return t.access_token;
  const n = await tokenRequest({ refresh_token: t.refresh_token, grant_type: "refresh_token" });
  const merged = { ...t, ...n, expires_at: Date.now() + n.expires_in * 1000 };
  writeJson(P.token, merged);
  return merged.access_token;
}

async function drive(pathAndQuery, init = {}, raw = false) {
  const r = await fetch("https://www.googleapis.com" + pathAndQuery, {
    ...init,
    headers: { Authorization: "Bearer " + (await accessToken()), ...(init.headers || {}) },
  });
  if (!r.ok) throw new Error(`Drive ${r.status}: ${await r.text()}`);
  return raw ? r : r.json();
}

// ---------- Drive task discovery ----------
const GDOC = "application/vnd.google-apps.document";
async function findTasks(cfg) {
  const prefix = `agbridge-${cfg.secret}`;
  const q = `name contains '${prefix}' and trashed=false and 'me' in owners`;
  const res = await drive(
    "/drive/v3/files?" +
      new URLSearchParams({ q, fields: "files(id,name,mimeType,modifiedTime,owners(emailAddress))", pageSize: "50" })
  );
  // 'contains' matches token prefixes; enforce exact prefix and ownership client-side too.
  return res.files.filter((f) => f.name.startsWith(prefix));
}

async function fetchContent(f) {
  const url =
    f.mimeType === GDOC
      ? `/drive/v3/files/${f.id}/export?mimeType=text/plain`
      : `/drive/v3/files/${f.id}?alt=media`;
  return (await drive(url, {}, true)).text();
}

async function uploadResult(name, text) {
  const boundary = "gb" + crypto.randomBytes(6).toString("hex");
  const body =
    `--${boundary}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name, mimeType: "text/plain" })}\r\n` +
    `--${boundary}\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--`;
  await drive("/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
}

// ---------- Execution ----------
// On Windows agy's plain `command(x)` prefix rules don't match, but `regex:` rules do (verified).
// Config stays human-readable; we compile `command(x)` here:
//  allow -> exact command (+ args) with NO chaining/redirect chars (; & | $ < >), so `git status; rm x` fails
//  deny  -> matches the command anywhere in the line, including after chaining operators
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function compilePermissions(p) {
  const conv = (rules, deny) =>
    (rules || []).map((r) => {
      const m = /^command\((.*)\)$/s.exec(r);
      if (!m || m[1].startsWith("regex:")) return r;
      const x = esc(m[1]);
      return deny
        ? `command(regex:(?i)^[\\s\\S]*(?:^|[\\s;&|(])${x}(?:\\s[\\s\\S]*)?$)`
        : `command(regex:(?i)^${x}(?:\\s[^;&|$<>]*)?$)`;
    });
  return { ...p, allow: conv(p.allow, false), deny: conv(p.deny, true) };
}
function runExecutor(cfg, id, prompt) {
  const dir = path.join(cfg.workRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const promptFile = path.join(dir, "task.md");
  prompt = (cfg.promptPreamble ? cfg.promptPreamble + "\n\n---\n\n" : "") + prompt;
  fs.writeFileSync(promptFile, prompt);
  // {settings} -> path to a per-task settings.json holding the permission whitelist (never saved globally)
  // {add_dirs} -> expands to one `--add-dir X` pair per entry in cfg.addDirs
  const settings = path.join(dir, "settings.json");
  fs.writeFileSync(settings, JSON.stringify({ permissions: compilePermissions(cfg.permissions || {}) }));
  const [cmd, ...args] = cfg.executor
    .flatMap((a) => (a === "{add_dirs}" ? (cfg.addDirs || []).flatMap((d) => ["--add-dir", d]) : [a]))
    .map((a) =>
      a.replaceAll("{prompt}", prompt).replaceAll("{prompt_file}", promptFile)
        .replaceAll("{dir}", dir).replaceAll("{settings}", settings)
    );
  return new Promise((resolve) => {
    const out = fs.createWriteStream(path.join(dir, "output.log"));
    // shell:false so task text can never be interpreted by a shell.
    const p = spawn(cmd, args, { cwd: dir, shell: false, windowsHide: true });
    let buf = "";
    const cap = (d) => { buf = (buf + d).slice(-20000); out.write(d); };
    p.stdout.on("data", cap); p.stderr.on("data", cap);
    const timer = setTimeout(() => p.kill(), (cfg.timeoutMinutes || 60) * 60000);
    p.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, text: "spawn error: " + e.message }); });
    p.on("close", (code) => { clearTimeout(timer); out.end(); resolve({ code, text: buf }); });
  });
}

async function execute(cfg, task) {
  log("Running task", task.name);
  const r = await runExecutor(cfg, task.id, task.content);
  log("Task finished", task.name, "exit", r.code);
  if (cfg.uploadResults) {
    try {
      // Name results by slug only, so the secret prefix never leaks into result file names.
      const slug = task.name.replace(`agbridge-${cfg.secret}`, "").replace(/^[-_\s]+/, "").slice(0, 60) || task.id;
      await uploadResult(`agbridge-result-${slug}.txt`, `exit code: ${r.code}\n\n${r.text}`);
    } catch (e) { log("result upload failed:", e.message); }
  }
}

// ---------- Main loop ----------
const pendingFile = (id) => path.join(P.pending, id + ".json");

async function poll(cfg) {
  const state = readJson(P.state, { seen: {} });
  for (const f of await findTasks(cfg)) {
    if (state.seen[f.id] === f.modifiedTime) continue;
    state.seen[f.id] = f.modifiedTime;
    writeJson(P.state, state);
    const content = (await fetchContent(f)).trim();
    if (!content) continue;
    const task = { id: f.id, name: f.name, content };
    if (cfg.mode === "auto") await execute(cfg, task);
    else if (cfg.mode === "approve") {
      writeJson(pendingFile(f.id), task);
      log("Pending approval:", f.name, `(node src/bridge.mjs approve ${f.id})`);
    } else log("[dry-run]", f.name, "\n" + content);
  }
}

const [, , cmd = "watch", arg] = process.argv;
try {
  if (cmd === "gensecret") console.log(b64(crypto.randomBytes(18)));
  else if (cmd === "auth") await authLogin();
  else if (cmd === "once") await poll(config());
  else if (cmd === "instructions") {
    // Render the Gemini instructions with the real prefix (kept out of git), optionally upload to Drive.
    const cfg = config();
    const text = fs.readFileSync(path.join(ROOT, "gemini-instructions.template.md"), "utf8")
      .replaceAll("{{TASK_PREFIX}}", `agbridge-${cfg.secret}`);
    const out = path.join(DATA, "ANTIGRAVITY-BRIDGE-INSTRUCTIONS.md");
    fs.writeFileSync(out, text);
    log("Rendered", out);
    if (arg === "--upload") { await uploadResult("ANTIGRAVITY-BRIDGE-INSTRUCTIONS.md", text); log("Uploaded to Drive"); }
  }
  else if (cmd === "pending") {
    for (const f of fs.readdirSync(P.pending)) {
      const t = readJson(path.join(P.pending, f));
      console.log(`\n== ${t.id}  ${t.name}\n${t.content}`);
    }
  } else if (cmd === "approve") {
    const t = readJson(pendingFile(arg));
    if (!t) throw new Error("no such pending task: " + arg);
    fs.unlinkSync(pendingFile(arg));
    await execute(config(), t);
  } else if (cmd === "watch") {
    const cfg = config();
    log(`Watching Drive every ${cfg.pollSeconds}s, mode=${cfg.mode}`);
    for (;;) {
      try { await poll(cfg); } catch (e) { log("poll error:", e.message); }
      await new Promise((r) => setTimeout(r, cfg.pollSeconds * 1000));
    }
  } else throw new Error("unknown command " + cmd);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

