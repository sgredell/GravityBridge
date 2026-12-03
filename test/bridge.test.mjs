import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  compilePermissions,
  poll,
  findTasks,
  extractSlug,
  validateConfig,
  writeJsonAtomic,
  isValidFileId,
} from "../src/bridge.mjs";

const TEST_SECRET = "AbCdEfGhIjKlMnOpQrStUvWx";

function toRegExp(rule) {
  const m = /^command\(regex:(.*)\)$/s.exec(rule);
  assert.ok(m, `Expected compiled command(regex:...) rule, got: ${rule}`);
  let pattern = m[1];
  let flags = "";
  if (pattern.startsWith("(?i)")) {
    pattern = pattern.slice(4);
    flags += "i";
  }
  return new RegExp(pattern, flags);
}

function isCommandAllowed(compiled, cmd) {
  const denied = (compiled.deny || [])
    .filter((r) => r.startsWith("command(regex:"))
    .some((r) => toRegExp(r).test(cmd));
  if (denied) return false;
  return (compiled.allow || [])
    .filter((r) => r.startsWith("command(regex:"))
    .some((r) => toRegExp(r).test(cmd));
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gravitybridge-test-"));
}

test("compilePermissions: single-command allow, case-insensitivity, and passthrough", () => {
  const compiled = compilePermissions({
    allow: [
      "read_file(C:\\repos\\)",
      "command(git status)",
      "command(regex:(?i)^custom-ok$)",
    ],
    deny: ["write_file(C:\\repos\\secret)", "command(git push)", "command(rm)"],
  });

  // Non-command and already-regex rules pass through unmodified.
  assert.equal(compiled.allow[0], "read_file(C:\\repos\\)");
  assert.equal(compiled.allow[2], "command(regex:(?i)^custom-ok$)");
  assert.equal(compiled.deny[0], "write_file(C:\\repos\\secret)");

  // Single-command allow matching and case-insensitivity.
  assert.equal(isCommandAllowed(compiled, "git status"), true);
  assert.equal(isCommandAllowed(compiled, "git status -s --porcelain"), true);
  assert.equal(isCommandAllowed(compiled, "GIT STATUS --short"), true);
  assert.equal(isCommandAllowed(compiled, "git status\t-s"), true);

  // Prefix boundary must hold.
  assert.equal(isCommandAllowed(compiled, "git statusfoo"), false);
  assert.equal(isCommandAllowed(compiled, "git diff"), false);
});

test("compilePermissions: deny precedence over allow", () => {
  const compiled = compilePermissions({
    allow: ["command(git)"],
    deny: ["command(git push)", "command(rm)"],
  });

  assert.equal(isCommandAllowed(compiled, "git status"), true);
  assert.equal(isCommandAllowed(compiled, "git push"), false);
  assert.equal(isCommandAllowed(compiled, "GIT PUSH origin main"), false);
  assert.equal(isCommandAllowed(compiled, "git status; rm -rf /"), false);

  // Deny regex matches chained, backtick-invoked, .exe, and path-qualified denied commands.
  const rmDeny = toRegExp(compiled.deny[1]);
  assert.equal(rmDeny.test("rm -rf /"), true);
  assert.equal(rmDeny.test("git status;rm foo"), true);
  assert.equal(rmDeny.test("git status && RM foo"), true);
  assert.equal(rmDeny.test("echo `rm foo`"), true);
  assert.equal(rmDeny.test("git status\nrm foo"), true);
  assert.equal(rmDeny.test("/bin/rm -rf /tmp/x"), true);
  assert.equal(rmDeny.test("C:\\tools\\rm.exe foo"), true);
  assert.equal(rmDeny.test("format"), false);
});

test("compilePermissions: rejects chaining, redirection, substitution, newlines, and backticks", () => {
  const compiled = compilePermissions({
    allow: ["command(git status)"],
    deny: [],
  });

  const smugglingPayloads = [
    "git status; whoami",
    "git status && whoami",
    "git status || whoami",
    "git status | cat",
    "git status $(whoami)",
    "git status < /etc/passwd",
    "git status > out.txt",
    "git status\nwhoami",
    "git status -s\nwhoami",
    "git status\rwhoami",
    "git status -s\r\nwhoami",
    "git status `whoami`",
  ];

  for (const payload of smugglingPayloads) {
    assert.equal(
      isCommandAllowed(compiled, payload),
      false,
      `Expected payload to be rejected: ${JSON.stringify(payload)}`
    );
  }
});

test("poll: deduplicates unchanged modifiedTime and re-executes when modifiedTime advances", async () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "state.json");
    const pendingDir = path.join(tmp, "pending");
    const cfg = { secret: TEST_SECRET, mode: "auto", executor: ["agy"] };

    let modifiedTime = "2026-01-01T00:00:00.000Z";
    let fetchCalls = 0;
    const executed = [];

    const deps = {
      stateFile,
      pendingDir,
      log: () => {},
      findTasks: async () => [
        {
          id: "file_abc123",
          name: `agbridge-${TEST_SECRET}-check-gpu`,
          mimeType: "text/plain",
          modifiedTime,
        },
      ],
      fetchContent: async () => {
        fetchCalls++;
        return "Check GPU temperature";
      },
      execute: async (_cfg, task) => {
        // Verify pre-execute checkpoint is already persisted on disk.
        const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
        assert.equal(saved.seen[task.id], modifiedTime);
        executed.push(task);
      },
    };

    // First poll: runs task.
    await poll(cfg, deps);
    assert.equal(fetchCalls, 1);
    assert.equal(executed.length, 1);
    assert.equal(executed[0].slug, "check-gpu");

    // Second poll with same modifiedTime: skipped without fetching content.
    await poll(cfg, deps);
    assert.equal(fetchCalls, 1);
    assert.equal(executed.length, 1);

    // Third poll with newer modifiedTime: re-executes.
    modifiedTime = "2026-01-01T00:05:00.000Z";
    await poll(cfg, deps);
    assert.equal(fetchCalls, 2);
    assert.equal(executed.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("poll: preserves task eligibility on transient fetchContent error and empty doc", async () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "state.json");
    const pendingDir = path.join(tmp, "pending");
    const cfg = { secret: TEST_SECRET, mode: "auto", executor: ["agy"] };
    const file = {
      id: "file_transient_1",
      name: `agbridge-${TEST_SECRET}-retry-me`,
      mimeType: "text/plain",
      modifiedTime: "2026-01-01T01:00:00.000Z",
    };

    const executed = [];
    let attempt = 0;
    const deps = {
      stateFile,
      pendingDir,
      log: () => {},
      findTasks: async () => [file],
      fetchContent: async () => {
        attempt++;
        if (attempt === 1) throw new Error("Drive 503: temporary outage");
        if (attempt === 2) return "   \n\t  "; // mid-edit empty doc
        return "Run full diagnostics";
      },
      execute: async (_cfg, task) => executed.push(task),
    };

    // Attempt 1: transient fetch error -> rejects, no premature state.seen write.
    await assert.rejects(() => poll(cfg, deps), /503/);
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(executed.length, 0);

    // Attempt 2: empty doc -> ignored, still no state.seen write.
    await poll(cfg, deps);
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(executed.length, 0);

    // Attempt 3: valid content -> executes and persists state.seen.
    await poll(cfg, deps);
    assert.equal(executed.length, 1);
    const saved = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(saved.seen[file.id], file.modifiedTime);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("poll: enforces dry-run vs approve vs auto gating and redacts secret prefix from logs", async () => {
  const tmp = makeTempDir();
  try {
    const file = {
      id: "file_mode_1",
      name: `agbridge-${TEST_SECRET}-deploy-docs`,
      mimeType: "text/plain",
      modifiedTime: "2026-01-01T02:00:00.000Z",
    };

    // dry-run mode
    {
      const stateFile = path.join(tmp, "state-dry.json");
      const pendingDir = path.join(tmp, "pending-dry");
      const logs = [];
      let execCount = 0;
      await poll(
        { secret: TEST_SECRET, mode: "dry-run", executor: ["agy"] },
        {
          stateFile,
          pendingDir,
          log: (...a) => logs.push(a.join(" ")),
          findTasks: async () => [file],
          fetchContent: async () => "Dry-run task body",
          execute: async () => {
            execCount++;
          },
        }
      );
      assert.equal(execCount, 0);
      assert.equal(fs.existsSync(pendingDir), false);
      assert.equal(logs.length, 1);
      assert.match(logs[0], /\[dry-run\] deploy-docs \(file_mode_1\)/);
      assert.equal(logs[0].includes(TEST_SECRET), false);
    }

    // approve mode
    {
      const stateFile = path.join(tmp, "state-approve.json");
      const pendingDir = path.join(tmp, "pending-approve");
      const logs = [];
      let execCount = 0;
      await poll(
        { secret: TEST_SECRET, mode: "approve", executor: ["agy"] },
        {
          stateFile,
          pendingDir,
          log: (...a) => logs.push(a.join(" ")),
          findTasks: async () => [file],
          fetchContent: async () => "Approval task body",
          execute: async () => {
            execCount++;
          },
        }
      );
      assert.equal(execCount, 0);
      const pendingPath = path.join(pendingDir, `${file.id}.json`);
      assert.equal(fs.existsSync(pendingPath), true);
      const pendingTask = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      assert.deepEqual(pendingTask, {
        id: file.id,
        slug: "deploy-docs",
        content: "Approval task body",
      });
      assert.equal(JSON.stringify(pendingTask).includes(TEST_SECRET), false);
      assert.equal(logs.some((l) => l.includes(TEST_SECRET)), false);
      assert.match(logs[0], /Pending approval: deploy-docs \(file_mode_1\)/);
    }

    // auto mode
    {
      const stateFile = path.join(tmp, "state-auto.json");
      const pendingDir = path.join(tmp, "pending-auto");
      const executed = [];
      await poll(
        { secret: TEST_SECRET, mode: "auto", executor: ["agy"] },
        {
          stateFile,
          pendingDir,
          log: () => {},
          findTasks: async () => [file],
          fetchContent: async () => "Auto task body",
          execute: async (_cfg, task) => executed.push(task),
        }
      );
      assert.equal(executed.length, 1);
      assert.equal(executed[0].id, file.id);
      assert.equal(executed[0].slug, "deploy-docs");
      assert.equal(fs.existsSync(pendingDir), false);
    }

    // invalid fileId skipped safely
    {
      const stateFile = path.join(tmp, "state-badid.json");
      const pendingDir = path.join(tmp, "pending-badid");
      let fetchCalls = 0;
      let execCalls = 0;
      await poll(
        { secret: TEST_SECRET, mode: "auto", executor: ["agy"] },
        {
          stateFile,
          pendingDir,
          log: () => {},
          findTasks: async () => [
            {
              id: "../escape",
              name: `agbridge-${TEST_SECRET}-bad-id`,
              mimeType: "text/plain",
              modifiedTime: "2026-01-01T02:00:00.000Z",
            },
          ],
          fetchContent: async () => {
            fetchCalls++;
            return "Should never run";
          },
          execute: async () => {
            execCalls++;
          },
        }
      );
      assert.equal(fetchCalls, 0);
      assert.equal(execCalls, 0);
      assert.equal(fs.existsSync(stateFile), false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("findTasks: enforces exact prefix, client-side owners(me), ordering, and pagination", async () => {
  const calls = [];
  const pages = [
    {
      nextPageToken: "page-2-token",
      files: [
        {
          id: "id_exact_owner",
          name: `agbridge-${TEST_SECRET}-first`,
          mimeType: "text/plain",
          modifiedTime: "2026-01-02T00:00:00.000Z",
          owners: [{ me: true }],
        },
        {
          id: "id_mid_prefix",
          name: `notes-agbridge-${TEST_SECRET}-not-prefix`,
          mimeType: "text/plain",
          modifiedTime: "2026-01-02T00:00:00.000Z",
          owners: [{ me: true }],
        },
        {
          id: "id_not_owner",
          name: `agbridge-${TEST_SECRET}-shared-by-other`,
          mimeType: "text/plain",
          modifiedTime: "2026-01-02T00:00:00.000Z",
          owners: [{ me: false }],
        },
        {
          id: "id_no_owners",
          name: `agbridge-${TEST_SECRET}-missing-owners`,
          mimeType: "text/plain",
          modifiedTime: "2026-01-02T00:00:00.000Z",
        },
      ],
    },
    {
      files: [
        {
          id: "id_page2_owner",
          name: `agbridge-${TEST_SECRET}-second`,
          mimeType: "text/plain",
          modifiedTime: "2026-01-01T00:00:00.000Z",
          owners: [{ me: true }],
        },
      ],
    },
  ];

  const driveFn = async (url) => {
    calls.push(url);
    return pages[calls.length - 1];
  };

  const results = await findTasks({ secret: TEST_SECRET }, driveFn);
  assert.equal(calls.length, 2);

  const firstParams = new URL("https://www.googleapis.com" + calls[0]).searchParams;
  assert.equal(firstParams.get("orderBy"), "modifiedTime desc");
  assert.match(firstParams.get("fields") || "", /owners\(me\)/);
  assert.match(firstParams.get("fields") || "", /nextPageToken/);
  assert.equal(firstParams.get("pageToken"), null);

  const secondParams = new URL("https://www.googleapis.com" + calls[1]).searchParams;
  assert.equal(secondParams.get("pageToken"), "page-2-token");

  assert.deepEqual(
    results.map((f) => f.id),
    ["id_exact_owner", "id_page2_owner"]
  );

  // When options.since is provided, findTasks adds modifiedTime > '...' to q.
  const sinceCalls = [];
  await findTasks(
    { secret: TEST_SECRET },
    async (url) => {
      sinceCalls.push(url);
      return { files: [] };
    },
    { since: "2026-01-01T00:00:00.000Z" }
  );
  const sinceQ = new URL("https://www.googleapis.com" + sinceCalls[0]).searchParams.get("q") || "";
  assert.match(sinceQ, /modifiedTime > '2026-01-01T00:00:00\.000Z'/);
});

test("poll: executes in FIFO order, isolates poison-pill fetch errors, and advances watermark", async () => {
  const tmp = makeTempDir();
  try {
    const stateFile = path.join(tmp, "state.json");
    const pendingDir = path.join(tmp, "pending");
    const cfg = { secret: TEST_SECRET, mode: "auto", executor: ["agy"] };

    const seenSinceArgs = [];
    const executed = [];

    // Return newest-first (as Drive orderBy=modifiedTime desc does) with a poison-pill in the middle.
    const files = [
      {
        id: "task_third",
        name: `agbridge-${TEST_SECRET}-third`,
        mimeType: "text/plain",
        modifiedTime: "2026-01-01T10:02:00.000Z",
        owners: [{ me: true }],
      },
      {
        id: "task_poison",
        name: `agbridge-${TEST_SECRET}-too-big`,
        mimeType: "application/vnd.google-apps.document",
        modifiedTime: "2026-01-01T10:01:00.000Z",
        owners: [{ me: true }],
      },
      {
        id: "task_first",
        name: `agbridge-${TEST_SECRET}-first`,
        mimeType: "text/plain",
        modifiedTime: "2026-01-01T10:00:00.000Z",
        owners: [{ me: true }],
      },
    ];

    let failPoison = true;
    const deps = {
      stateFile,
      pendingDir,
      log: () => {},
      findTasks: async (c, _driveFn, opts) => {
        seenSinceArgs.push(opts?.since);
        return findTasks(c, async () => ({ files }), opts);
      },
      fetchContent: async (f) => {
        if (f.id === "task_poison" && failPoison) {
          throw new Error("Drive 403: exportSizeLimitExceeded");
        }
        return `Body for ${f.id}`;
      },
      execute: async (_cfg, task) => executed.push(task.id),
    };

    // First poll: task_first and task_third run in FIFO order despite task_poison failing;
    // watermark does not advance while errors occurred.
    await assert.rejects(() => poll(cfg, deps), /exportSizeLimitExceeded/);
    assert.deepEqual(executed, ["task_first", "task_third"]);
    const afterFirst = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(afterFirst.watermark, undefined);
    assert.equal(seenSinceArgs[0], undefined);

    // Second poll: poison-pill resolves; watermark advances to latest modifiedTime.
    failPoison = false;
    await poll(cfg, deps);
    assert.deepEqual(executed, ["task_first", "task_third", "task_poison"]);
    const afterSecond = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(afterSecond.watermark, "2026-01-01T10:02:00.000Z");

    // Third poll: passes since = watermark - 5m skew to findTasks.
    await poll(cfg, deps);
    assert.equal(seenSinceArgs[2], "2026-01-01T09:57:00.000Z");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("validateConfig: accepts valid configs and fails fast on invalid values", () => {
  const valid = validateConfig({
    secret: TEST_SECRET,
    executor: ["agy", "-p", "{prompt}"],
  });
  assert.equal(valid.mode, "approve");
  assert.equal(valid.pollSeconds, 60);
  assert.equal(valid.timeoutMinutes, 60);

  for (const mode of ["dry-run", "approve", "auto"]) {
    const c = validateConfig({
      secret: TEST_SECRET,
      mode,
      executor: ["agy"],
      pollSeconds: 30,
      timeoutMinutes: 15,
    });
    assert.equal(c.mode, mode);
  }

  assert.throws(() => validateConfig(null), /JSON object/);
  assert.throws(() => validateConfig({ secret: "short", executor: ["agy"] }), /secret/);
  assert.throws(() => validateConfig({ secret: "bad'quote_1234567890", executor: ["agy"] }), /secret/);
  assert.throws(
    () => validateConfig({ secret: TEST_SECRET, mode: "invalid", executor: ["agy"] }),
    /mode/
  );
  assert.throws(() => validateConfig({ secret: TEST_SECRET, executor: [] }), /executor/);
  assert.throws(() => validateConfig({ secret: TEST_SECRET, executor: "agy" }), /executor/);
  assert.throws(
    () => validateConfig({ secret: TEST_SECRET, executor: ["agy"], pollSeconds: 0 }),
    /pollSeconds/
  );
  assert.throws(
    () => validateConfig({ secret: TEST_SECRET, executor: ["agy"], pollSeconds: -10 }),
    /pollSeconds/
  );
  assert.throws(
    () => validateConfig({ secret: TEST_SECRET, executor: ["agy"], timeoutMinutes: 0 }),
    /timeoutMinutes/
  );
  assert.throws(
    () => validateConfig({ secret: TEST_SECRET, executor: ["agy"], timeoutMinutes: -5 }),
    /timeoutMinutes/
  );
});

test("isValidFileId: accepts Drive IDs and rejects path traversal / unsafe strings", () => {
  assert.equal(isValidFileId("1aBcD_efG-1234567890_ZyXwVuTsRqPo"), true);
  assert.equal(isValidFileId("abc123_XYZ-9"), true);

  const badIds = [
    "",
    "../foo",
    "..\\foo",
    "foo/bar",
    "foo\\bar",
    "foo.json",
    "file id",
    "id;rm",
    null,
    undefined,
    12345,
  ];
  for (const id of badIds) {
    assert.equal(isValidFileId(id), false, `Expected invalid fileId: ${String(id)}`);
  }
});

test("extractSlug: strips secret prefix and never leaks secret", () => {
  assert.equal(extractSlug(`agbridge-${TEST_SECRET}-fix-tests`, TEST_SECRET, "id1"), "fix-tests");
  assert.equal(extractSlug(`agbridge-${TEST_SECRET}`, TEST_SECRET, "id1"), "id1");
  const repeated = extractSlug(
    `agbridge-${TEST_SECRET}-run-${TEST_SECRET}-now`,
    TEST_SECRET,
    "id2"
  );
  assert.equal(repeated.includes(TEST_SECRET), false);
});

test("writeJsonAtomic: writes valid JSON cleanly without leaving temp files", () => {
  const tmp = makeTempDir();
  try {
    const target = path.join(tmp, "nested", "state.json");
    writeJsonAtomic(target, { seen: { a: "1" } });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { seen: { a: "1" } });

    writeJsonAtomic(target, { seen: { a: "2", b: "3" } });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { seen: { a: "2", b: "3" } });

    const leftover = fs.readdirSync(path.dirname(target)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftover, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
