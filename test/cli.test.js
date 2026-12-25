const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseArgs } = require("../scripts/daily-news.js");

const script = path.join(__dirname, "../scripts/daily-news.js");

// process.exit is mocked, so a wrongly rejected suffix fails this test by
// name instead of ending the test file's process.
test("parseArgs keeps filename-safe suffixes and exits 1 on an unsafe one, in process", (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(process, "exit", (code) => {
    throw new Error(`process.exit(${code})`);
  });

  for (const suffix of ["morning", "night", "a-b_1", "Morning"]) {
    assert.equal(parseArgs(["--suffix", suffix]).suffix, suffix);
  }
  assert.throws(() => parseArgs(["--suffix", "a/b"]), { message: "process.exit(1)" });
});

test("parseArgs takes a whole --limit from 1 up and a non-empty --out, and exits 1 on anything else", (t) => {
  const errors = [];
  t.mock.method(console, "error", (message) => errors.push(message));
  t.mock.method(process, "exit", (code) => {
    throw new Error(`process.exit(${code})`);
  });
  const rejects = (argv, message) => {
    errors.length = 0;
    assert.throws(() => parseArgs(argv), { message: "process.exit(1)" }, argv.join(" "));
    assert.deepEqual(errors, [message]);
  };

  for (const limit of [1, 9, 10, 250]) assert.equal(parseArgs(["--limit", String(limit)]).limit, limit);
  for (const limit of ["", "0", "-5", "05", "2.5", "1e3", "10x", "x10", " 10", "ten"]) {
    rejects(["--limit", limit], `ERROR: --limit must be a whole number from 1 up (got ${JSON.stringify(limit)})`);
  }
  rejects(["--limit"], "ERROR: --limit requires a number");
  assert.equal(parseArgs(["--out", "digests"]).out, "digests");
  rejects(["--out", ""], "ERROR: --out requires a path");
  rejects(["--out"], "ERROR: --out requires a path");
});

test("the CLI rejects invalid suffixes before starting Chrome", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "news-cli-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Keep this test offline even if suffix validation moves past startup.
  const preload = path.join(home, "no-browser.cjs");
  fs.writeFileSync(preload, `
    const childProcess = require("node:child_process");
    function unexpectedBrowserCall() {
      throw new Error("Unexpected browser subprocess");
    }
    childProcess.execFileSync = unexpectedBrowserCall;
    childProcess.spawn = unexpectedBrowserCall;
  `);

  for (const args of [["../x"], ["a b"], [""], []]) {
    const result = spawnSync(process.execPath, ["--require", preload, script, "--suffix", ...args], {
      env: { ...process.env, HOME: home, PERPLEXITY_CDP: "http://127.0.0.1:1" }, // gitleaks:allow (IPv4 loopback)
      encoding: "utf8",
      timeout: 5000,
    });
    const expected = `ERROR: --suffix may only contain letters, digits, - and _ (got ${JSON.stringify(args[0] ?? "")})`;
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.trim(), expected);
    assert.doesNotMatch(result.stderr, /Starting Chrome/);
  }
});
