const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "../..");
const PRELOAD = path.join(ROOT, "tools", "flush-test-output.cjs");
const STALL_MESSAGE = "The test report is incomplete: nothing read stdout for 30 seconds.";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeSyntheticSuite(dir, filename, { count, prefix = "case", pad = 150, leakedTimer = true, failAt = [] }) {
  const failMap = Object.fromEntries(failAt);
  const lines = [
    'import assert from "node:assert/strict";',
    'import test from "node:test";',
    `const failures = ${JSON.stringify(failMap)};`,
  ];
  if (leakedTimer) {
    lines.push(`test("${prefix}-leaked-timer", () => { setInterval(() => {}, 1000); });`);
  }
  lines.push(
    `for (let i = 1; i <= ${count}; i++) {`,
    `  const name = \`${prefix}-\${i}-${"x".repeat(pad)}\`;`,
    "  test(name, () => {",
    "    if (failures[i]) assert.fail(failures[i]);",
    "  });",
    "}",
  );
  const file = path.join(dir, filename);
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
  return file;
}

function parseReport(stdout) {
  const [body, failureSection = ""] = stdout.split("\n✖ failing tests:\n");
  const countOf = (label) => {
    const match = new RegExp(`^ℹ ${label} (\\d+)$`, "m").exec(body);
    return match ? Number(match[1]) : null;
  };
  const caseNames = [...body.matchAll(/^[✔✖] ([\w-]+-\d+)-x+/gm)].map((m) => m[1]);
  return {
    body,
    failureSection,
    tests: countOf("tests"),
    suites: countOf("suites"),
    pass: countOf("pass"),
    fail: countOf("fail"),
    cancelled: countOf("cancelled"),
    skipped: countOf("skipped"),
    todo: countOf("todo"),
    hasDuration: /^ℹ duration_ms \d/m.test(body),
    hasFailingHeader: stdout.includes("\n✖ failing tests:\n"),
    caseNames,
    uniqueCaseNames: new Set(caseNames),
  };
}

function assertProcessGroupEmpty(pid) {
  try {
    process.kill(-pid, 0);
    assert.fail(`Process group ${pid} still has a running process`);
  } catch (error) {
    assert.equal(error.code, "ESRCH");
  }
}

function cleanEnv(extra) {
  const env = { ...process.env, ...extra, FORCE_COLOR: "0" };
  if (!extra || !Object.hasOwn(extra, "NODE_TEST_CONTEXT")) {
    delete env.NODE_TEST_CONTEXT;
  }
  delete env.NODE_OPTIONS;
  return env;
}

async function runWithPipe(args, {
  mode = "fast",
  chunkSize = 512,
  chunkDelayMs = 10,
  pauseMs = 0,
  readBeforeAction = 0,
  mergeStderr = false,
  timeoutMs = 45000,
  env = cleanEnv(),
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-pipe-"));
  const fifo = path.join(dir, "stdout.pipe");
  execFileSync("mkfifo", [fifo]);

  const rFd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  const wFd = fs.openSync(fifo, fs.constants.O_WRONLY);
  const started = Date.now();
  const child = spawn(process.execPath, args, {
    cwd: ROOT,
    detached: true,
    env,
    stdio: ["ignore", wFd, mergeStderr ? wFd : "pipe"],
  });
  fs.closeSync(wFd);

  let stderr = "";
  if (child.stderr) {
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
  }

  let closedReader = false;
  const closeReader = () => {
    if (closedReader) return;
    closedReader = true;
    try {
      fs.closeSync(rFd);
    } catch {}
  };

  let timedOut = false;
  const killer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  }, timeoutMs);

  const exitPromise = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      resolve({ code, signal, elapsedMs: Date.now() - started });
    });
  });

  const chunks = [];
  const readBytes = async (limit) => {
    let total = 0;
    const buf = Buffer.alloc(Math.max(1, chunkSize));
    while (total < limit) {
      const want = Math.min(buf.length, limit - total);
      try {
        const n = fs.readSync(rFd, buf, 0, want, null);
        if (n === 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
        total += n;
        if (chunkDelayMs > 0) await delay(chunkDelayMs);
      } catch (error) {
        if (error.code === "EAGAIN") {
          await delay(5);
          continue;
        }
        throw error;
      }
    }
    return total;
  };

  const drainAll = async () => {
    const buf = Buffer.alloc(Math.max(1, chunkSize));
    while (true) {
      try {
        const n = fs.readSync(rFd, buf, 0, buf.length, null);
        if (n === 0) break;
        chunks.push(Buffer.from(buf.subarray(0, n)));
        if (chunkDelayMs > 0) await delay(chunkDelayMs);
      } catch (error) {
        if (error.code === "EAGAIN") {
          await delay(5);
          continue;
        }
        throw error;
      }
    }
  };

  try {
    if (mode === "fast") {
      chunkSize = 65536;
      chunkDelayMs = 0;
      await drainAll();
      closeReader();
    } else if (mode === "slow") {
      if (pauseMs > 0) await delay(pauseMs);
      await drainAll();
      closeReader();
    } else if (mode === "pause-then-drain") {
      await delay(pauseMs);
      chunkSize = 65536;
      chunkDelayMs = 0;
      await drainAll();
      closeReader();
    } else if (mode === "close") {
      if (pauseMs > 0) await delay(pauseMs);
      if (readBeforeAction > 0) {
        chunkDelayMs = 0;
        await readBytes(readBeforeAction);
      }
      closeReader();
    } else if (mode === "stall") {
      if (readBeforeAction > 0) {
        chunkDelayMs = 0;
        await readBytes(readBeforeAction);
      }
      await exitPromise;
      closeReader();
    } else {
      throw new Error(`Unknown pipe mode: ${mode}`);
    }

    const exit = await exitPromise;
    await delay(30);
    assertProcessGroupEmpty(child.pid);
    return {
      ...exit,
      timedOut,
      stdout: Buffer.concat(chunks).toString("utf8"),
      stderr,
    };
  } finally {
    clearTimeout(killer);
    closeReader();
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("root test commands using --test-force-exit preload tools/flush-test-output.cjs", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const rootTest = String(pkg.scripts?.test ?? "");
  assert.match(rootTest, /--test-force-exit\b/);
  assert.match(
    rootTest,
    /--require\s+\.?\/?tools\/flush-test-output\.cjs\b/,
    "package.json scripts.test uses --test-force-exit without preloading tools/flush-test-output.cjs (#95).",
  );

  const makefile = fs.readFileSync(path.join(ROOT, "Makefile"), "utf8");
  const forceExitLines = makefile
    .split("\n")
    .filter((line) => line.includes("--test-force-exit"));
  assert.ok(forceExitLines.length > 0, "Expected Makefile test command with --test-force-exit.");
  for (const line of forceExitLines) {
    assert.match(
      line,
      /--require\s+\.?\/?tools\/flush-test-output\.cjs\b/,
      `Makefile command uses --test-force-exit without preloading tools/flush-test-output.cjs (#95): ${line.trim()}`,
    );
  }
});

test("without flush-test-output, --test-force-exit silently drops output on a slow pipe", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-old-"));
  try {
    const suite = writeSyntheticSuite(dir, "old-failure.test.mjs", {
      count: 500,
      pad: 150,
      leakedTimer: true,
      failAt: [
        [1, "OLD_FIRST_FAIL"],
        [500, "OLD_LAST_FAIL"],
      ],
    });
    const res = await runWithPipe(
      ["--test", "--test-timeout=15000", "--test-force-exit", suite],
      { mode: "slow", chunkSize: 512, chunkDelayMs: 10 },
    );
    const report = parseReport(res.stdout);
    assert.equal(res.timedOut, false);
    assert.equal(res.code, 1);
    assert.ok(
      report.tests !== 501 || !res.stdout.includes("OLD_LAST_FAIL") || !report.hasFailingHeader,
      "Expected unguarded --test-force-exit on a slow pipe to drop report output.",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("passing suite preserves exact case inventory and summary through slow and paused pipes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-pass-"));
  try {
    const suite = writeSyntheticSuite(dir, "passing.test.mjs", {
      count: 600,
      pad: 150,
      leakedTimer: true,
    });
    const args = ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, suite];

    for (const opts of [
      { mode: "slow", chunkSize: 512, chunkDelayMs: 6, env: cleanEnv({ FORCE_COLOR: "1" }) },
      { mode: "pause-then-drain", pauseMs: 1200 },
    ]) {
      const res = await runWithPipe(args, opts);
      assert.equal(res.timedOut, false);
      assert.equal(res.code, 0, res.stderr);
      assert.equal(res.stderr, "");
      const report = parseReport(res.stdout);
      assert.equal(report.tests, 601);
      assert.equal(report.pass, 601);
      assert.equal(report.fail, 0);
      assert.equal(report.cancelled, 0);
      assert.equal(report.skipped, 0);
      assert.equal(report.todo, 0);
      assert.equal(report.hasDuration, true);
      assert.equal(report.body.includes("✔ case-leaked-timer"), true);
      assert.equal(report.caseNames.length, 600);
      assert.equal(report.uniqueCaseNames.size, 600);
      for (let i = 1; i <= 600; i++) {
        assert.equal(report.uniqueCaseNames.has(`case-${i}`), true, `missing case-${i}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("failing single-file and multi-file suites preserve all results, failure details and exit status through slow pipes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-fail-"));
  try {
    const single = writeSyntheticSuite(dir, "single-fail.test.mjs", {
      count: 500,
      pad: 150,
      leakedTimer: true,
      failAt: [
        [1, "SINGLE_FIRST_FAIL"],
        [250, "SINGLE_MID_FAIL"],
        [500, "SINGLE_LAST_FAIL"],
      ],
    });
    const singleRes = await runWithPipe(
      ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, single],
      { mode: "slow", chunkSize: 512, chunkDelayMs: 10 },
    );
    assert.equal(singleRes.timedOut, false);
    assert.equal(singleRes.code, 1);
    assert.equal(singleRes.stderr, "");
    const singleReport = parseReport(singleRes.stdout);
    assert.equal(singleReport.tests, 501);
    assert.equal(singleReport.pass, 498);
    assert.equal(singleReport.fail, 3);
    assert.equal(singleReport.hasDuration, true);
    assert.equal(singleReport.hasFailingHeader, true);
    assert.equal(singleReport.caseNames.length, 500);
    assert.equal(singleReport.uniqueCaseNames.size, 500);
    for (let i = 1; i <= 500; i++) {
      assert.equal(singleReport.uniqueCaseNames.has(`case-${i}`), true, `missing case-${i}`);
    }
    for (const marker of ["SINGLE_FIRST_FAIL", "SINGLE_MID_FAIL", "SINGLE_LAST_FAIL"]) {
      assert.equal(singleReport.failureSection.includes(marker), true, `missing ${marker}`);
    }

    const multiFiles = [
      writeSyntheticSuite(dir, "m1.test.mjs", { count: 200, prefix: "m1", pad: 150, leakedTimer: true }),
      writeSyntheticSuite(dir, "m2.test.mjs", { count: 200, prefix: "m2", pad: 150, leakedTimer: true, failAt: [[100, "MULTI_FILE2_FAIL"]] }),
      writeSyntheticSuite(dir, "m3.test.mjs", { count: 200, prefix: "m3", pad: 150, leakedTimer: true }),
      writeSyntheticSuite(dir, "m4.test.mjs", { count: 200, prefix: "m4", pad: 150, leakedTimer: true, failAt: [[200, "MULTI_FILE4_FAIL"]] }),
    ];
    const multiRes = await runWithPipe(
      ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, ...multiFiles],
      { mode: "slow", chunkSize: 512, chunkDelayMs: 10 },
    );
    assert.equal(multiRes.timedOut, false);
    assert.equal(multiRes.code, 1);
    assert.equal(multiRes.stderr, "");
    const multiReport = parseReport(multiRes.stdout);
    assert.equal(multiReport.tests, 804);
    assert.equal(multiReport.pass, 802);
    assert.equal(multiReport.fail, 2);
    assert.equal(multiReport.hasDuration, true);
    assert.equal(multiReport.hasFailingHeader, true);
    assert.equal(multiReport.caseNames.length, 800);
    assert.equal(multiReport.uniqueCaseNames.size, 800);
    for (const prefix of ["m1", "m2", "m3", "m4"]) {
      assert.equal(multiReport.body.includes(`✔ ${prefix}-leaked-timer`), true, `missing ${prefix}-leaked-timer`);
      for (let i = 1; i <= 200; i++) {
        assert.equal(multiReport.uniqueCaseNames.has(`${prefix}-${i}`), true, `missing ${prefix}-${i}`);
      }
    }
    for (const marker of ["MULTI_FILE2_FAIL", "MULTI_FILE4_FAIL"]) {
      assert.equal(multiReport.failureSection.includes(marker), true, `missing ${marker}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("closed pipes fail promptly with nonzero exit on passing, failing and draining runs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-close-"));
  try {
    const passing = writeSyntheticSuite(dir, "pass.test.mjs", { count: 600, pad: 150, leakedTimer: true });
    const failing = writeSyntheticSuite(dir, "fail.test.mjs", {
      count: 600,
      pad: 150,
      leakedTimer: true,
      failAt: [[1, "CLOSE_FIRST_FAIL"], [600, "CLOSE_LAST_FAIL"]],
    });

    const cases = [
      [["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, passing], { mode: "close", readBeforeAction: 0 }, 1],
      [["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, passing], { mode: "close", readBeforeAction: 4096 }, 1],
      [["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, failing], { mode: "close", readBeforeAction: 4096 }, 1],
      [["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, passing], { mode: "close", pauseMs: 400 }, 1],
      [["--require", PRELOAD, "-e", 'process.stdout.write("A".repeat(120000)); process.exit(0);'], { mode: "close", pauseMs: 150 }, 1],
      [["--require", PRELOAD, "-e", 'process.stdout.write("A".repeat(120000)); process.exit(2);'], { mode: "close", pauseMs: 150 }, 2],
      [["--require", PRELOAD, "-e", 'process.stdout.write("A".repeat(120000)); process.stdout.destroy(); process.exit(0);'], { mode: "pause-then-drain", pauseMs: 150 }, 1],
    ];

    for (const [args, opts, expectedCode] of cases) {
      const res = await runWithPipe(args, { ...opts, timeoutMs: 10000 });
      assert.equal(res.timedOut, false);
      assert.equal(res.code, expectedCode);
      assert.ok(res.elapsedMs < 5000, `Closed pipe took ${res.elapsedMs} ms`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a forced exit stops the caller even with a large diagnostic pending", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-abort-"));
  try {
    const marker = path.join(dir, "continued");
    const suite = path.join(dir, "abort.test.cjs");
    fs.writeFileSync(suite, `
      require("node:test")("abort", () => {
        process.stdout.write("X".repeat(1000000) + "TAIL\\n");
        process.exit(1);
        require("node:fs").writeFileSync(${JSON.stringify(marker)}, "continued");
      });
    `);
    const res = await runWithPipe(["--test", "--test-force-exit", "--require", PRELOAD, suite]);
    assert.equal(res.code, 1, res.stderr);
    assert.equal(res.stdout.includes("TAIL"), true);
    assert.equal(fs.existsSync(marker), false, "caller continued after exit");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a saved stdout logger cannot append output after exit", async () => {
  const res = await runWithPipe(
    ["--require", PRELOAD, "-e", `
      const log = process.stdout.write.bind(process.stdout);
      setTimeout(() => log("LATE"), 1);
      log("X".repeat(1000000) + "TAIL");
      process.exit(0);
    `],
    { mode: "pause-then-drain", pauseMs: 200, timeoutMs: 10000 },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.includes("LATE"), false);
  assert.equal(res.stdout.endsWith("TAIL"), true);
  assert.equal(res.stdout.length, 1000004);
});

test("a throwing timer cannot change a successful exit during a paused write", async () => {
  const res = await runWithPipe(
    ["--require", PRELOAD, "-e", `
      setTimeout(() => { throw Error("late timer"); }, 1);
      process.stdout.write("X".repeat(1000000) + "TAIL");
      process.exit(0);
    `],
    { mode: "pause-then-drain", pauseMs: 200, timeoutMs: 10000 },
  );
  assert.equal(res.code, 0, res.stderr);
  assert.equal(res.stdout.endsWith("TAIL"), true);
});

test("a normal stdout.end preserves the complete report and successful status", async () => {
  const res = await runWithPipe(
    ["--require", PRELOAD, "-e", 'process.stdout.end("X".repeat(1000000) + "TAIL"); process.exit(0);'],
    { mode: "pause-then-drain", pauseMs: 200, timeoutMs: 10000 },
  );
  assert.equal(res.stdout.length, 1000004);
  assert.equal(res.stdout.endsWith("TAIL"), true);
  assert.equal(res.code, 0, res.stderr);
});

test("a forced exit writes the pending part of a corked batch and the following bytes exactly once", async () => {
  const res = await runWithPipe(
    ["--require", PRELOAD, "-e", `
      process.stdout.cork();
      process.stdout.cork();
      process.stdout.write(Buffer.from("START"));
      process.stdout.write(Buffer.from("雪".repeat(100000)));
      process.stdout.uncork();
      process.stdout.uncork();
      process.stdout.write("c3", "hex");
      process.stdout.write(Buffer.from([0xa9]));
      process.stdout.write("TAIL");
      process.exit(6);
    `],
    { mode: "pause-then-drain", pauseMs: 200, timeoutMs: 10000 },
  );
  assert.equal(res.code, 6, res.stderr);
  assert.equal(res.stdout === "START" + "雪".repeat(100000) + "éTAIL", true);
});

test("preserves exit codes, drops post-exit stdout spam, and supports file redirects", async () => {
  const exitCases = [
    ["process.exitCode = 1; process.exit()", 1],
    ["process.exitCode = 2; process.exit()", 2],
    ["process.exitCode = 1; process.exit(0)", 0],
    ["process.exit(0); process.exitCode = 2", 0],
    // Reentrant requests come from listeners. The original caller cannot resume.
    ['process.stdout.once("drain", () => { process.exitCode = 2; process.exit(); }); process.exit(0)', 2],
    ['process.stdout.once("drain", () => process.exit(1)); process.exit(0)', 1],
    ['process.stdout.once("drain", () => process.exit(0)); process.exit(2)', 2],
    ["process.exitCode = 7; process.exit(undefined)", 0],
    ["process.exitCode = 7; process.exit(null)", 0],
    ['process.exit("0")', 0],
    ['process.exit("2")', 2],
    ["process.exit()", 0],
  ];

  for (const [statement, expectedCode] of exitCases) {
    const res = await runWithPipe(
      ["--require", PRELOAD, "-e", `process.stdout.write("Z".repeat(120000)); ${statement};`],
      { mode: "pause-then-drain", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(res.timedOut, false);
    assert.equal(res.code, expectedCode, statement);
    assert.equal(res.stdout.length, 120000, statement);
  }

  const spamRes = await runWithPipe(
    [
      "--require",
      PRELOAD,
      "-e",
      'setInterval(() => process.stdout.write("SPAM".repeat(5000)), 5); process.stdout.write("START_" + "B".repeat(120000) + "_END"); process.exit(0);',
    ],
    { mode: "pause-then-drain", pauseMs: 150, timeoutMs: 10000 },
  );
  assert.equal(spamRes.timedOut, false);
  assert.equal(spamRes.code, 0);
  assert.equal(spamRes.stdout.endsWith("_END"), true);
  assert.equal(spamRes.stdout.includes("SPAM"), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-file-"));
  try {
    const outFile = path.join(dir, "out.txt");
    const fd = fs.openSync(outFile, "w");
    const child = spawn(
      process.execPath,
      [
        "--require",
        PRELOAD,
        "--require",
        PRELOAD,
        "-e",
        'delete require.cache[require.resolve(process.argv[1])]; require(process.argv[1]); process.stdout.write("FILE_OK"); process.exitCode = 2; process.exit();',
        PRELOAD,
      ],
      { cwd: ROOT, env: cleanEnv(), stdio: ["ignore", fd, "pipe"] },
    );
    fs.closeSync(fd);
    const code = await new Promise((resolve) => child.on("close", (c) => resolve(c)));
    assert.equal(code, 2);
    assert.equal(fs.readFileSync(outFile, "utf8"), "FILE_OK");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("preserves native exit validation and reentrant exit failures under --test-force-exit", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-exit-"));
  try {
    const exitInTest = path.join(dir, "exit-enoent-in-test.test.mjs");
    fs.writeFileSync(
      exitInTest,
      [
        'import fs from "node:fs/promises";',
        'import test from "node:test";',
        'test("reads missing file", async () => {',
        '  try { await fs.readFile("/nonexistent-flush-test-134"); } catch (e) { process.exit(e.code); }',
        "});",
      ].join("\n") + "\n",
    );

    const exitInMainCatch = path.join(dir, "exit-enoent-main-catch.test.mjs");
    fs.writeFileSync(
      exitInMainCatch,
      [
        'import fs from "node:fs/promises";',
        'async function main() { await fs.readFile("/nonexistent-flush-test-134"); }',
        "main().catch((e) => process.exit(e.code));",
      ].join("\n") + "\n",
    );

    const reentrantExitAfterDrain = path.join(dir, "reentrant-exit-after-drain.test.mjs");
    fs.writeFileSync(
      reentrantExitAfterDrain,
      [
        'import test from "node:test";',
        'test("reentrant exit handler fails after drain", () => {',
        '  process.on("exit", () => {',
        '    process.stdout.write("X".repeat(200000));',
        "    process.exit(5);",
        "  });",
        '  process.stdout.write("A".repeat(200000));',
        "  process.exit(0);",
        "});",
      ].join("\n") + "\n",
    );

    const drainListenerZero = path.join(dir, "drain-listener-zero.test.cjs");
    fs.writeFileSync(
      drainListenerZero,
      [
        'const test = require("node:test");',
        'test("earlier drain listener cannot downgrade exit(5)", async () => {',
        '  if (!process.stdout.write("Z".repeat(200000) + "\\n")) {',
        '    process.stdout.once("drain", () => process.exit(0));',
        "  }",
        "  process.exit(5);",
        "  await new Promise((r) => setTimeout(r, 3000));",
        "});",
      ].join("\n") + "\n",
    );

    const drainListenerImplicitZero = path.join(dir, "drain-listener-implicit-zero.test.cjs");
    fs.writeFileSync(
      drainListenerImplicitZero,
      [
        'const test = require("node:test");',
        'test("earlier drain listener exitCode=0 exit() cannot downgrade exit(5)", async () => {',
        '  if (!process.stdout.write("Z".repeat(200000) + "\\n")) {',
        '    process.stdout.once("drain", () => { process.exitCode = 0; process.exit(); });',
        "  }",
        "  process.exit(5);",
        "  await new Promise((r) => setTimeout(r, 3000));",
        "});",
      ].join("\n") + "\n",
    );

    for (const file of [exitInTest, exitInMainCatch, reentrantExitAfterDrain, drainListenerZero, drainListenerImplicitZero]) {
      const res = await runWithPipe(
        ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, file],
        { mode: "fast", timeoutMs: 15000 },
      );
      assert.equal(res.timedOut, false, path.basename(file));
      assert.equal(res.code, 1, `${path.basename(file)} exited ${res.code}`);
      const report = parseReport(res.stdout);
      assert.equal(report.pass, 0, path.basename(file));
      assert.equal(report.fail, 1, path.basename(file));
    }

    const reentrantDirect = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        'process.on("exit", () => { process.stdout.write("X".repeat(200000)); process.exit(5); }); process.stdout.write("A".repeat(200000)); process.exit(0);',
      ],
      { mode: "pause-then-drain", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(reentrantDirect.timedOut, false);
    assert.equal(reentrantDirect.code, 5);

    const reentrantFastPath = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        'process.on("exit", () => { process.stdout.write("X".repeat(200000)); process.exit(5); }); process.exit(0);',
      ],
      { mode: "fast", timeoutMs: 10000 },
    );
    assert.equal(reentrantFastPath.timedOut, false);
    assert.equal(reentrantFastPath.code, 5);

    const invalidWhileDraining = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        `process.stdout.write("A".repeat(120000));
         process.stdout.once("drain", () => {
           try { process.exit("ENOENT"); } catch (e) { process.stderr.write(e.code); }
         });
         process.exit(0);`,
      ],
      { mode: "pause-then-drain", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(invalidWhileDraining.timedOut, false);
    assert.equal(invalidWhileDraining.code, 0);
    assert.equal(invalidWhileDraining.stderr, "ERR_INVALID_ARG_TYPE");

    const drainListenerDirect = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        'if (!process.stdout.write("Z".repeat(200000) + "\\n")) process.stdout.once("drain", () => process.exit(0)); process.exit(5);',
      ],
      { mode: "pause-then-drain", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(drainListenerDirect.timedOut, false);
    assert.equal(drainListenerDirect.code, 5);

    const drainListenerEscalate = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        'if (!process.stdout.write("Z".repeat(200000) + "\\n")) process.stdout.once("drain", () => process.exit(7)); process.exit(0);',
      ],
      { mode: "pause-then-drain", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(drainListenerEscalate.timedOut, false);
    assert.equal(drainListenerEscalate.code, 7);

    const closeListenerKeepFailure = await runWithPipe(
      [
        "--require",
        PRELOAD,
        "-e",
        'process.stdout.on("error", () => {}); process.stdout.once("close", () => process.exit(0)); process.stdout.write("Z".repeat(200000)); process.exit(5);',
      ],
      { mode: "close", pauseMs: 100, timeoutMs: 10000 },
    );
    assert.equal(closeListenerKeepFailure.timedOut, false);
    assert.equal(closeListenerKeepFailure.code, 5);

    for (const [expr, expectedError] of [
      ['"ENOENT"', "ERR_INVALID_ARG_TYPE"],
      ['""', "ERR_INVALID_ARG_TYPE"],
      ["NaN", "ERR_OUT_OF_RANGE"],
      ["1.5", "ERR_OUT_OF_RANGE"],
    ]) {
      const res = await runWithPipe(
        [
          "--require",
          PRELOAD,
          "-e",
          `try { process.exit(${expr}); } catch (e) { process.stdout.write(e.code); process.exit(0); }`,
        ],
        { mode: "fast", timeoutMs: 10000 },
      );
      assert.equal(res.timedOut, false, expr);
      assert.equal(res.code, 0, expr);
      assert.equal(res.stdout, expectedError, expr);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("stalled pipes fail in bounded time without progress and leave no processes behind", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "flush-stall-"));
  try {
    const passing = writeSyntheticSuite(dir, "stall-pass.test.mjs", { count: 1000, pad: 200, leakedTimer: true });
    const failing = writeSyntheticSuite(dir, "stall-fail.test.mjs", {
      count: 1000,
      pad: 200,
      leakedTimer: true,
      failAt: [[1, "STALL_FAIL_1"], [1000, "STALL_FAIL_2"]],
    });

    const runs = await Promise.all([
      runWithPipe(
        ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, passing],
        { mode: "stall", readBeforeAction: 0, timeoutMs: 42000 },
      ),
      runWithPipe(
        ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, failing],
        { mode: "stall", readBeforeAction: 8192, timeoutMs: 42000 },
      ),
      runWithPipe(
        ["--test", "--test-timeout=15000", "--test-force-exit", "--require", PRELOAD, passing, failing],
        { mode: "stall", mergeStderr: true, timeoutMs: 42000 },
      ),
      runWithPipe(
        ["--require", PRELOAD, "-e", 'process.stdout.write("A".repeat(120000)); process.exit(0);'],
        { mode: "stall", timeoutMs: 42000, env: cleanEnv({ NODE_TEST_CONTEXT: "child-v8" }) },
      ),
      runWithPipe(
        ["--require", PRELOAD, "-e", 'setInterval(() => process.stdout.write("W".repeat(4096)), 500); process.stdout.write("A".repeat(120000));'],
        { mode: "stall", timeoutMs: 42000 },
      ),
      runWithPipe(
        ["--require", PRELOAD, "-e", 'process.stdout.write("A".repeat(120000)); setTimeout(() => process.exit(0), 10000);'],
        { mode: "stall", timeoutMs: 42000 },
      ),
    ]);

    for (const [index, res] of runs.entries()) {
      assert.equal(res.timedOut, false, `stall case ${index} timed out`);
      assert.equal(res.code, 1, `stall case ${index} exited ${res.code}`);
      assert.ok(
        res.elapsedMs >= 29000 && res.elapsedMs <= 38000,
        `stall case ${index} elapsed ${res.elapsedMs} ms`,
      );
      if (index !== 2) {
        assert.equal(res.stderr.trim(), STALL_MESSAGE, `stall case ${index} stderr`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
