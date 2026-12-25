const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// The real scripts/browser-cdp.js in a real subprocess, called through
// daily-news.js, with a fake puppeteer-core in an isolated HOME.

const script = path.join(__dirname, "../scripts/daily-news.js");
const endpoint = "ws://127.0.0.1:9333/devtools/browser/own-id"; // gitleaks:allow (IPv4 loopback)

// Logs each call to FAKE_LOG. Tabs come from FAKE_TABS; evaluate() runs the
// page function in Node. Like a real Chrome, it refuses an endpoint that is not
// its own (FAKE_ENDPOINT), but lets anyone in by port.
const FAKE_PUPPETEER = `
const fs = require("node:fs");
const record = (...entry) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\\n");
const tab = (name) => ({
  goto: async (url, options) => {
    record("goto", name, url, options);
    if (process.env.FAKE_GOTO_ERROR) throw new Error(process.env.FAKE_GOTO_ERROR);
  },
  evaluate: async (pageFunction, arg) => {
    record("evaluate", name);
    return pageFunction(arg);
  },
});
const processInfo = [{ type: "GPU", id: 5 }, { type: "browser", id: 4242 }, { type: "renderer", id: 6 }];
exports.connect = async (options) => {
  record("connect", options);
  if (options.browserWSEndpoint && options.browserWSEndpoint !== process.env.FAKE_ENDPOINT) {
    throw new Error("Unexpected server response: 404");
  }
  return {
    pages: async () => JSON.parse(process.env.FAKE_TABS).map(tab),
    newPage: async () => tab("new"),
    target: () => ({ createCDPSession: async () => ({ send: async (method) => (record("send", method), { processInfo }) }) }),
    disconnect: async () => record("disconnect"),
  };
};
`;

const DRIVER = `
const { browserCdp, useBrowser } = require(${JSON.stringify(script)});
useBrowser("${endpoint}");
const [action, timeoutMs] = JSON.parse(process.env.CALL);
const started = Date.now();
let out;
try {
  out = { value: browserCdp(action, timeoutMs ?? undefined) };
} catch (e) {
  out = { error: e.message };
}
process.stdout.write(JSON.stringify({ ...out, ms: Date.now() - started }));
`;

function runHelper(t, { call, driver = DRIVER, puppeteer = FAKE_PUPPETEER, env = {} }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "news-browser-cdp-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (puppeteer) {
    const dir = path.join(home, ".pi/agent/skills/pi-skills/browser-tools/node_modules/puppeteer-core");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "index.js"), puppeteer);
  }
  const logPath = path.join(home, "calls.log");
  const result = spawnSync(process.execPath, ["-e", driver], {
    env: {
      ...process.env, HOME: home, FAKE_LOG: logPath, FAKE_TABS: '["oldest"]',
      FAKE_ENDPOINT: endpoint, CALL: JSON.stringify(call ?? null), ...env,
    },
    encoding: "utf8",
    timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const calls = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { out: JSON.parse(result.stdout), calls };
}

const connected = ["connect", { browserWSEndpoint: endpoint, defaultViewport: null }];

test("nav connects to the run's own Chrome, loads the page in the open tab and disconnects", (t) => {
  const { out, calls } = runHelper(t, { call: [["nav", "https://www.perplexity.ai/discover/top"]] });
  assert.equal(out.value, "");
  assert.deepEqual(calls, [
    connected,
    ["goto", "oldest", "https://www.perplexity.ai/discover/top", { waitUntil: "domcontentloaded" }],
    ["disconnect"],
  ]);
});

test("another Chrome on the same port gets no action", (t) => {
  for (const action of [["nav", "https://www.perplexity.ai/"], ["eval", "document.title"], ["pid"]]) {
    const { out, calls } = runHelper(t, { call: [action], env: { FAKE_ENDPOINT: endpoint.replace("own-id", "other-id") } });
    assert.equal(out.error, `browser ${action[0]} failed: no such Chrome at ${endpoint} (Unexpected server response: 404)`);
    assert.deepEqual(calls, [connected]);
  }
});

test("nav and eval use the same tab when Chrome has several", (t) => {
  const env = { FAKE_TABS: '["newest","middle","oldest"]' };
  assert.equal(runHelper(t, { call: [["nav", "https://www.perplexity.ai/"]], env }).calls[1][1], "oldest");
  assert.equal(runHelper(t, { call: [["eval", "1"]], env }).calls[1][1], "oldest");
});

test("nav opens a tab in a Chrome that has none", (t) => {
  const { out, calls } = runHelper(t, { call: [["nav", "https://www.perplexity.ai/"]], env: { FAKE_TABS: "[]" } });
  assert.equal(out.value, "");
  assert.deepEqual(calls[1], ["goto", "new", "https://www.perplexity.ai/", { waitUntil: "domcontentloaded" }]);
});

test("eval prints the value of an expression and waits for a promise", (t) => {
  assert.equal(runHelper(t, { call: [["eval", "[1, 2].length"]] }).out.value, "2\n");
  assert.equal(runHelper(t, { call: [["eval", "(async () => 'text')()"]] }).out.value, "text\n");
});

test("pid prints the process ID of the browser process", (t) => {
  const { out, calls } = runHelper(t, { call: [["pid"]], env: { FAKE_TABS: "[]" } });
  assert.equal(out.value, "4242\n");
  assert.deepEqual(calls[1], ["send", "SystemInfo.getProcessInfo"]);
});

test("a failed action reports its cause without the command line", (t) => {
  assert.equal(
    runHelper(t, { call: [["nav", "https://x.invalid/"]], env: { FAKE_GOTO_ERROR: "net::ERR_NAME_NOT_RESOLVED" } }).out.error,
    "browser nav failed: net::ERR_NAME_NOT_RESOLVED",
  );
  assert.equal(runHelper(t, { call: [["eval", "missing.value"]] }).out.error, "browser eval failed: missing is not defined");
  assert.equal(runHelper(t, { call: [["eval", "1"]], env: { FAKE_TABS: "[]" } }).out.error, "browser eval failed: Chrome has no open tab");
  assert.equal(runHelper(t, { call: [["close"]] }).out.error, "browser close failed: unknown action close");
});

test("a missing browser-tools is named in the error", (t) => {
  assert.match(runHelper(t, { call: [["eval", "1"]], puppeteer: null }).out.error, /^browser eval failed: Cannot find module '.*puppeteer-core'/);
});

test("a helper that hangs and ignores SIGTERM ends at its time limit", (t) => {
  const puppeteer = `
    process.on("SIGTERM", () => {});
    setTimeout(() => {}, 15000);
    exports.connect = () => new Promise(() => {});
  `;
  const { out } = runHelper(t, { call: [["eval", "1"], 700.5], puppeteer });
  assert.equal(out.error, "browser eval failed: timed out after 701 ms");
  assert.ok(out.ms < 5000, `took ${out.ms} ms`);
});

test("a time limit of zero or less still limits the helper", (t) => {
  // execFileSync would take 0 as "no limit".
  const puppeteer = "setTimeout(() => {}, 15000); exports.connect = () => new Promise(() => {});";
  const { out } = runHelper(t, { call: [["eval", "1"], -3], puppeteer });
  assert.equal(out.error, "browser eval failed: timed out after 1 ms");
});

// ── fetchFeedItems → apiGet → browserEval defaults ──────────────────

const FEED_DRIVER = `
const { fetchFeedItems, useBrowser } = require(${JSON.stringify(script)});
useBrowser("${endpoint}");
const items = fetchFeedItems();
process.stdout.write(JSON.stringify(items.map((item) => item.title)));
`;

// Answers the in-page fetch with a full first page over 1 MiB and a short second one.
const FEED_PUPPETEER = `
${FAKE_PUPPETEER}
globalThis.fetch = async (pathname) => {
  record("fetch", pathname);
  const offset = Number(new URL(pathname, "https://www.perplexity.ai").searchParams.get("offset"));
  const items = offset === 0
    ? Array.from({ length: 100 }, (_, i) => ({ title: "story " + i, padding: "x".repeat(16 * 1024) }))
    : [{ title: "last story" }];
  return { status: 200, ok: true, headers: { get: () => null }, json: async () => ({ items }) };
};
`;

test("the default feed read goes through the helper and takes a page over 1 MiB", (t) => {
  const { out: titles, calls } = runHelper(t, { driver: FEED_DRIVER, puppeteer: FEED_PUPPETEER });
  assert.equal(titles.length, 101);
  assert.equal(titles[0], "story 0");
  assert.equal(titles[100], "last story");
  assert.deepEqual(calls.filter(([name]) => name === "fetch").map(([, pathname]) => pathname), [
    "/rest/discover/feed?limit=100&offset=0&version=2.18&source=default",
    "/rest/discover/feed?limit=100&offset=100&version=2.18&source=default",
  ]);
});
