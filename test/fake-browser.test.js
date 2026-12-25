const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const script = path.join(__dirname, "../scripts/daily-news.js");
const helper = path.join(__dirname, "../scripts/browser-cdp.js");
const cdpUrl = "http://127.0.0.1:1"; // gitleaks:allow (IPv4 loopback)
const endpoint = "ws://127.0.0.1:1/devtools/browser/4242-id"; // gitleaks:allow (IPv4 loopback)
const profileDir = (home) => path.join(home, ".cache", "perplexity-news");

// Runs the script (with `argv(home)`) or a `driver` in a child Node with an
// isolated HOME and CDP URL. The preload replaces child_process before the
// script loads, because the script binds execFileSync at require time.
function runChild(t, { preload, driver, argv = () => [], setup = () => ({}) }) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "news-fake-browser-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const preloadPath = path.join(home, "preload.cjs");
  fs.writeFileSync(preloadPath, preload);
  const args = driver === undefined ? [script, ...argv(home)] : ["-e", driver];
  const result = spawnSync(process.execPath, ["--require", preloadPath, ...args], {
    env: { ...process.env, HOME: home, PERPLEXITY_CDP: cdpUrl, ...setup(home) },
    encoding: "utf8",
    timeout: 10000,
  });
  assert.ifError(result.error);
  return { ...result, home };
}

// ── scrapeCategory, through scrapeWithRetries' defaults ─────────────

// Fake browser-cdp.js: canned answers, each call and its options recorded in
// order, and the count and extraction scripts kept. A fake clock behind
// Date.now, performance.now and Atomics.wait (sleepSync) makes the 20 s
// hydration wait and the 5 s retry delays instant. It also answers the in-page
// feed fetch, for collectDigest. page.empty names categories without cards.
// "chrome" is the Chrome on the port now: like a real one it accepts only its
// own endpoint, while the bare CDP URL reaches any Chrome.
const SCRAPE_PRELOAD = `
const childProcess = require("node:child_process");
const path = require("node:path");
const page = JSON.parse(process.env.FAKE_PAGE);
const calls = [];
const options = [];
const waits = [];
const scripts = {};
let chrome = { endpoint: "${endpoint}", pid: "4242" };
let clock = 0;
Date.now = () => clock;
performance.now = () => clock;
Atomics.wait = (array, index, value, ms) => {
  waits.push(ms);
  clock += ms;
  return "timed-out";
};
function called(call, opts) {
  calls.push(chrome.pid === "8888" ? "8888: " + call : call);
  options.push(opts);
}
childProcess.spawn = () => {
  throw new Error("unexpected spawn");
};
childProcess.execFileSync = (file, args, opts) => {
  if (file !== process.execPath || args[0] !== ${JSON.stringify(helper)}) throw new Error("unexpected subprocess " + file);
  const [, url, action, code] = args;
  if (url !== "${cdpUrl}" && url !== chrome.endpoint) {
    throw Object.assign(new Error("Command failed: node"), { status: 1, stderr: "no such Chrome at " + url + "\\n" });
  }
  if (action === "nav") {
    called("nav " + code, opts);
    return "";
  }
  if (action !== "eval") throw new Error("unexpected action " + action);
  if (code === "document.title") {
    called("title", opts);
    // page.titles, when set, answers the first title reads in turn.
    return (page.titles?.shift() ?? page.title) + "\\n";
  }
  const empty = page.empty?.some((id) => code.includes("/discover/" + id + "/"));
  if (code.startsWith("document.querySelectorAll")) {
    called("count", opts);
    scripts.count = code;
    return (empty ? 0 : page.count) + "\\n";
  }
  if (code.includes("parseCardFromLeaves")) {
    called("extract", opts);
    scripts.extract = code;
    return empty ? '{"cards":[]}' : page.extract;
  }
  const feed = /fetch\\("([^"]+)"/.exec(code);
  if (feed) {
    called("feed " + feed[1], opts);
    return JSON.stringify({ status: 200, mitigated: null, body: { items: page.feed } });
  }
  throw new Error("unexpected eval " + code.slice(0, 40));
};
globalThis.fakeBrowser = { calls, options, waits, scripts };
`;

const SCRAPE_DRIVER = `
const { scrapeWithRetries, useBrowser } = require(${JSON.stringify(script)});
useBrowser("${endpoint}");
const out = scrapeWithRetries({ id: "tech", name: "Tech" });
process.stdout.write(JSON.stringify({ out, ...globalThis.fakeBrowser }));
`;

function scrapeTech(t, page) {
  const run = runChild(t, {
    preload: SCRAPE_PRELOAD,
    driver: SCRAPE_DRIVER,
    setup: () => ({ FAKE_PAGE: JSON.stringify(page) }),
  });
  assert.equal(run.status, 0, run.stderr);
  return { ...JSON.parse(run.stdout), log: run.stderr.split("\n").filter(Boolean) };
}

const normalTitle = "Discover - Perplexity";
const emptyPage = JSON.stringify({ cards: [] });
const cards = [
  { headline: "First headline on the page", published: null, sources: "4", href: "https://www.perplexity.ai/discover/tech/first", imgSrc: null },
  { headline: "Second headline on the page", published: "1 hour ago", sources: "2", href: "https://www.perplexity.ai/discover/tech/second", imgSrc: null },
];
const cardsPage = JSON.stringify({ cards });
// Every subprocess has a hard limit; SIGKILL, so it cannot outlive that limit.
const bounded = (timeout) => ({
  timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
});
const callOptions = bounded(15000);
// The first poll starts 10 s into the 20 s hydration wait.
const countOptions = bounded(10000);

test("a category still on the interstitial after hydration is blocked without retries", (t) => {
  const run = scrapeTech(t, { count: 0, title: "Just a moment...", extract: emptyPage });
  assert.deepEqual(run.out, { result: { count: 0, cards: [] }, attempts: 1, blocked: true });
  assert.equal(run.calls.at(-1), "title");
  assert.deepEqual(run.options.at(-1), callOptions);
  assert.equal(run.calls.includes("extract"), false);
  assert.deepEqual(run.log.slice(-3), [
    '[news]   Tech: ERROR — bot challenge: page is a Cloudflare interstitial (title "Just a moment...")',
    "[news]   Tech: blocked by bot challenge — not retrying",
    "[news]   Tech: 0 cards (1 attempt)",
  ]);
});

test("an empty category on a normal page is extracted and retried", (t) => {
  const run = scrapeTech(t, { count: 0, title: normalTitle, extract: emptyPage });
  assert.deepEqual(run.out, { result: { count: 0, cards: [] }, attempts: 3, blocked: false });
  assert.equal(run.calls.filter((call) => call === "title").length, 3);
  assert.equal(run.calls.filter((call) => call === "extract").length, 3);
  assert.deepEqual(run.waits.filter((ms) => ms === 5000), [5000, 5000]);
});

test("hydrated cards are extracted without a title check", (t) => {
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract: cardsPage });
  assert.deepEqual(run.out, { result: { count: 2, cards }, attempts: 1, blocked: false });
  assert.deepEqual(run.calls, ["nav https://www.perplexity.ai/discover/tech", "count", "extract"]);
  assert.deepEqual(run.options, [callOptions, countOptions, callOptions]);
  // The list gets time to render before the first count.
  assert.deepEqual(run.waits, [10000]);
  assert.equal(run.scripts.count, `document.querySelectorAll('a[href*="/discover/tech/"]').length`);
});

test("extract output with noise around the JSON still yields the cards", (t) => {
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract: `warning: slow page\n${cardsPage}\n` });
  assert.deepEqual(run.out.result, { count: 2, cards });
});

test("extract output with unparseable JSON is an empty page, not a scrape error", (t) => {
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract: "warning: {not json}" });
  assert.deepEqual(run.out, { result: { count: 0, cards: [] }, attempts: 3, blocked: false });
  assert.ok(run.log.some((line) => line.startsWith("[news]   Parse error for Tech:")), run.log.join("\n"));
  assert.equal(run.log.some((line) => line.includes("ERROR —")), false);
});

test("extract output with a malformed result shape is an empty page", (t) => {
  for (const extract of ["null", "{}", 'warning: {"count":1}', '{"cards":"x"}', '{"cards":{"length":1}}']) {
    const run = scrapeTech(t, { count: 2, title: normalTitle, extract });
    assert.deepEqual(run.out, { result: { count: 0, cards: [] }, attempts: 3, blocked: false }, extract);
    assert.equal(run.log.some((line) => line.includes("ERROR —")), false, extract);
  }
});

test("the card count is the number of cards with a headline, not what the page claims", (t) => {
  const extract = JSON.stringify({ count: 7, cards: [null, { sources: "3" }, { headline: "" }, cards[0], { headline: " \t", sources: "9" }] });
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract });
  assert.deepEqual(run.out, { result: { count: 1, cards: [cards[0]] }, attempts: 1, blocked: false });
});

test("a page of cards without headlines is empty and retried", (t) => {
  const extract = JSON.stringify({ count: 2, cards: [{ headline: "", sources: "29" }, { headline: " ", sources: "3" }] });
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract });
  assert.deepEqual(run.out, { result: { count: 0, cards: [] }, attempts: 3, blocked: false });
});

test("no page is touched before a Chrome has passed the ownership check", (t) => {
  const driver = SCRAPE_DRIVER.replace(`useBrowser("${endpoint}");`, "");
  const run = runChild(t, { preload: SCRAPE_PRELOAD, driver, setup: () => ({ FAKE_PAGE: "{}" }) });
  assert.deepEqual(JSON.parse(run.stdout).calls, []);
  assert.match(run.stderr, /Tech: ERROR — no Chrome has passed the ownership check/);
});

// ── The extraction script, in a VM against a minimal DOM ────────────

// Element children only, as in the DOM; strings are text nodes.
function element(tag, attrs, ...content) {
  const children = content.filter((item) => typeof item !== "string");
  const descendants = () => children.flatMap((child) => [child, ...child.querySelectorAll("*")]);
  const node = {
    tagName: tag.toUpperCase(),
    children,
    src: attrs.src,
    getAttribute: (name) => attrs[name] ?? null,
    closest(selector) {
      const tags = selector.toUpperCase().split(/,\s*/);
      return tags.includes(this.tagName) ? this : this.parent?.closest(selector) ?? null;
    },
    get textContent() {
      return content.map((item) => (typeof item === "string" ? item : item.textContent)).join("");
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      return selector === "*" ? descendants() : descendants().filter((node) => node.tagName === selector.toUpperCase());
    },
  };
  for (const child of children) child.parent = node;
  return node;
}

function extractCards(t, anchors) {
  const run = scrapeTech(t, { count: 2, title: normalTitle, extract: cardsPage });
  const document = {
    querySelectorAll(selector) {
      const [, part] = /^a\[href\*="([^"]+)"\]$/.exec(selector);
      return anchors.filter((anchor) => anchor.getAttribute("href").includes(part));
    },
  };
  return JSON.parse(vm.runInNewContext(run.scripts.extract, { document }));
}

test("the extraction script reads its category's cards from the page", (t) => {
  const anchors = [
    element("a", { href: "/discover/tech/first" },
      element("img", { src: "https://img.example/first.jpg" }),
      element("div", {}, element("h2", {}, "First headline on the page"), element("span", {}, " "), element("span", {}, "4 sources"))),
    element("a", { href: "https://www.perplexity.ai/discover/tech/second" },
      element("div", {}, element("span", {}, "Second headline on the page"), element("span", {}, "Published"),
        element("span", {}, " "), element("span", {}, "1 hour ago"), element("span", {}, "2 sources"))),
    element("a", { href: "/discover/tech/short" }, element("span", {}, "short")),
    element("a", { href: "/discover/tech/metadata-only" }, element("span", {}, "Published"),
      element("span", {}, "1 hour ago"), element("span", {}, "29 sources")),
    element("a", { href: "/discover/sports/other" }, element("span", {}, "A headline from another category")),
    element("a", { href: "/discover/tech/x" }, element("span", {}, "X"), element("span", {}, "5 sources")),
  ];

  assert.deepEqual(extractCards(t, anchors), {
    cards: [
      { ...cards[0], imgSrc: "https://img.example/first.jpg" },
      cards[1],
      { headline: "X", published: null, sources: "5", href: "https://www.perplexity.ai/discover/tech/x", imgSrc: null },
    ],
  });
});

test("the extraction script completes a protocol-relative link with https", (t) => {
  const anchors = [element("a", { href: "//www.perplexity.ai/discover/tech/first" }, element("span", {}, "First headline on the page"))];
  assert.equal(extractCards(t, anchors).cards[0].href, "https://www.perplexity.ai/discover/tech/first");
});

test("the extraction script does not read icons, styles and scripts as text", (t) => {
  for (const hidden of [
    element("svg", {}, element("g", {}, element("title", {}, "Icon that shows a globe"))),
    element("svg", {}, "Icon that shows a globe"),
    element("style", {}, ".card { color: red; }"),
    element("script", {}, "window.card = 1; // 7 sources"),
    element("noscript", {}, "Turn on JavaScript to see this card"),
  ]) {
    const anchor = element("a", { href: "/discover/tech/first" }, hidden,
      element("span", {}, "First headline on the page"), element("span", {}, "4 sources"));
    assert.deepEqual(extractCards(t, [anchor]), { cards: [cards[0]] }, hidden.tagName);
  }
});

test("the extraction script lists a story once: its first link with a headline", (t) => {
  const anchors = [
    element("a", { href: "/discover/tech/first" }, element("img", { src: "https://img.example/first.jpg" })),
    element("a", { href: "/discover/tech/first" }, element("span", {}, "First headline on the page"), element("span", {}, "4 sources")),
    element("a", { href: "https://www.perplexity.ai/discover/tech/first" }, element("span", {}, "The same story in a second place")),
    element("a", { href: "/discover/tech/second" }, element("span", {}, "Second headline on the page")),
  ];
  assert.deepEqual(extractCards(t, anchors).cards.map((card) => card.headline), ["First headline on the page", "Second headline on the page"]);
});

test("the extraction script keeps an image only with an http(s) address", (t) => {
  for (const [src, kept] of [
    ["http://img.example/a.jpg", true],
    ["HTTPS://img.example/a.jpg", true],
    ["data:image/gif;base64,R0lGOD", false],
    ["blob:https://www.perplexity.ai/1", false],
    ["", false],
  ]) {
    const anchor = element("a", { href: "/discover/tech/first" }, element("img", { src }), element("span", {}, "First headline on the page"));
    assert.equal(extractCards(t, [anchor]).cards[0].imgSrc, kept ? src : null, src);
  }
});

// ── collectDigest and openDiscoverTab, through their defaults ───────

const COLLECT_DRIVER = `
const { collectDigest, useBrowser } = require(${JSON.stringify(script)});
useBrowser("${endpoint}");
const out = collectDigest();
process.stdout.write(JSON.stringify({ out, ...globalThis.fakeBrowser }));
`;

test("collectDigest() with its defaults waits out the interstitial, reads the feed in the tab and scrapes the rest", (t) => {
  const feed = [{ title: "First API story" }, { title: "Second API story" }];
  const run = runChild(t, {
    preload: SCRAPE_PRELOAD,
    driver: COLLECT_DRIVER,
    setup: () => ({
      FAKE_PAGE: JSON.stringify({ titles: ["Just a moment..."], title: normalTitle, count: 2, extract: cardsPage, feed }),
    }),
  });
  assert.equal(run.status, 0, run.stderr);
  const { out, calls, options, waits } = JSON.parse(run.stdout);
  assert.equal(out.blocked, false);
  assert.deepEqual(out.allData.top.cards.map((card) => card.headline), ["First API story", "Second API story"]);
  for (const id of ["tech", "finance", "arts", "sports", "entertainment"]) {
    assert.deepEqual(out.allData[id], { count: 2, cards }, id);
  }
  assert.deepEqual(calls.slice(0, 7), [
    "nav https://www.perplexity.ai/discover/top",
    "title",
    "title",
    "feed /rest/discover/feed?limit=100&offset=0&version=2.18&source=default",
    "nav https://www.perplexity.ai/discover/tech",
    "count",
    "extract",
  ]);
  assert.deepEqual(options.slice(0, 7), [
    callOptions, callOptions, callOptions, callOptions, callOptions, countOptions, callOptions,
  ]);
  assert.equal(waits[0], 1000);
  const log = run.stderr.split("\n");
  assert.ok(log.includes("[news] API: 2 feed item(s) with publish times"), run.stderr);
  assert.ok(log.includes("[news]   Top: 2 cards (API)"), run.stderr);
});

test("openDiscoverTab() with its defaults opens Discover in the run's own Chrome", (t) => {
  const run = runChild(t, {
    preload: SCRAPE_PRELOAD,
    driver: COLLECT_DRIVER.replace("collectDigest()", "openDiscoverTab()").replace("{ collectDigest,", "{ openDiscoverTab,"),
    setup: () => ({ FAKE_PAGE: JSON.stringify({ title: normalTitle }) }),
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).calls, ["nav https://www.perplexity.ai/discover/top", "title"]);
});

// ── openDigest, through its defaults ────────────────────────────────

const XDG_PRELOAD = `
const childProcess = require("node:child_process");
const calls = [];
childProcess.execFileSync = (...args) => {
  calls.push(args);
  return "";
};
childProcess.spawn = () => {
  throw new Error("unexpected spawn");
};
globalThis.fakeExec = { calls };
`;

// A relative path: xdg-open must get the absolute one.
const OPEN_DRIVER = `
process.chdir(process.env.HOME);
require(${JSON.stringify(script)}).openDigest("-news digest.html");
process.stdout.write(JSON.stringify(globalThis.fakeExec.calls));
`;
const openOptions = { stdio: "ignore", timeout: 10000, killSignal: "SIGKILL" };

test("openDigest(outPath) with its defaults runs xdg-open and logs to stderr", (t) => {
  const run = runChild(t, {
    preload: XDG_PRELOAD,
    driver: OPEN_DRIVER,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [["xdg-open", [path.join(run.home, "-news digest.html")], openOptions]]);
  assert.equal(run.stderr, "[news] Opened in browser\n");
});

// ── prepareChromeLaunch, through its defaults ───────────────────────

const chromeCandidates = [
  "/usr/bin/google-chrome-stable",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium",
  "/snap/bin/chromium",
];
const chromeAndXvfb = JSON.stringify(["/usr/bin/chromium", "/usr/bin/xvfb-run"]);

// fs.accessSync answers for the Chrome candidates and xvfb-run from
// FAKE_EXECUTABLES, so the result does not depend on what this machine has
// installed.
const ACCESS_FAKE = `
const fs = require("node:fs");
const realAccessSync = fs.accessSync;
const faked = ${JSON.stringify([...chromeCandidates, "/usr/bin/xvfb-run"])};
const executables = JSON.parse(process.env.FAKE_EXECUTABLES);
const checked = [];
fs.accessSync = (file, mode) => {
  if (!faked.includes(file)) return realAccessSync(file, mode);
  checked.push(file);
  if (!executables.includes(file)) throw Object.assign(new Error("ENOENT: " + file), { code: "ENOENT" });
};
`;

const ACCESS_PRELOAD = `${ACCESS_FAKE}
const childProcess = require("node:child_process");
childProcess.execFileSync = childProcess.spawn = () => {
  throw new Error("unexpected subprocess");
};
globalThis.fakeAccess = { checked };
`;

const LAUNCH_DRIVER = `
const launch = require(${JSON.stringify(script)}).prepareChromeLaunch();
process.stdout.write(JSON.stringify({ launch, ...globalThis.fakeAccess }));
`;

function headedChromeArgs(profile, port) {
  return [
    "-a", "-s", "-screen 0 1280x900x24", "/usr/bin/chromium", "--ozone-platform=x11",
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run",
    "--no-default-browser-check", "--disable-gpu", "--disable-dev-shm-usage",
  ];
}

test("prepareChromeLaunch() with its defaults makes the profile under HOME and clears its stale lock", (t) => {
  const run = runChild(t, {
    preload: ACCESS_PRELOAD,
    driver: LAUNCH_DRIVER,
    setup(home) {
      const profile = profileDir(home);
      fs.mkdirSync(profile, { recursive: true });
      // PID 2147483647 is above Linux's pid_max, so the lock's owner is dead.
      fs.symlinkSync(`${os.hostname()}-2147483647`, path.join(profile, "SingletonLock"));
      return { FAKE_EXECUTABLES: chromeAndXvfb };
    },
  });
  assert.equal(run.status, 0, run.stderr);
  const profile = profileDir(run.home);
  const { launch, checked } = JSON.parse(run.stdout);
  assert.deepEqual(launch, { cmd: "/usr/bin/xvfb-run", args: headedChromeArgs(profile, "1"), port: "1" });
  assert.deepEqual(checked, [...chromeCandidates.slice(0, 4), "/usr/bin/xvfb-run"]);
  assert.deepEqual(fs.readdirSync(profile), []);
  assert.deepEqual(run.stderr.split("\n").filter(Boolean), [
    "[news] Removed stale SingletonLock",
    "[news] Starting Chrome (/usr/bin/chromium under xvfb-run)...",
  ]);
});

test("prepareChromeLaunch() without PERPLEXITY_CDP takes port 9223, not a personal Chrome's 9222", (t) => {
  const run = runChild(t, {
    preload: ACCESS_PRELOAD,
    driver: LAUNCH_DRIVER,
    setup: () => ({ PERPLEXITY_CDP: undefined, FAKE_EXECUTABLES: chromeAndXvfb }),
  });
  assert.equal(run.status, 0, run.stderr);
  const { launch } = JSON.parse(run.stdout);
  assert.equal(launch.port, "9223");
  assert.deepEqual(launch.args, headedChromeArgs(profileDir(run.home), "9223"));
});

// ── main(), through the CLI ─────────────────────────────────────────

// A whole CLI run on a fake machine: SCRAPE_PRELOAD's browser and clock (also
// behind `new Date()` and setTimeout), ACCESS_FAKE's executables, and:
// - curl answers from FAKE_CLI.curl in turn (null: refused, "hang": no answer
//   until its time limit, "missing": no curl here; the last one repeats);
// - a Chrome whose PID is 4242. It holds the profile lock from the start or
//   from the spawn (FAKE_CLI.lock). The first FAKE_CLI.pidFailures PID reads
//   fail, and FAKE_CLI.pid replaces the PID that it reports. After
//   FAKE_CLI.replacedAfter browser calls it is gone and a personal Chrome with
//   PID 8888 has its port;
// - a spawned process group 777 that emits FAKE_CLI.spawnError, or ends with
//   FAKE_CLI.exitCode or .exitSignal; it obeys SIGTERM unless FAKE_CLI.stubborn;
// - xdg-open.
// Nothing real runs. At exit every call goes to $HOME/record.json.
const CLI_PRELOAD = `${SCRAPE_PRELOAD}${ACCESS_FAKE}
const { EventEmitter } = require("node:events");
const os = require("node:os");
const cli = JSON.parse(process.env.FAKE_CLI);
const machine = { curl: [], spawn: [], unref: 0, open: [], kill: [] };
const started = Date.parse(cli.clock);
clock = started;
globalThis.setTimeout = (callback, ms) => {
  waits.push(ms);
  clock += ms;
  setImmediate(callback);
};
const profile = path.join(process.env.HOME, ".cache", "perplexity-news");
function lockProfile() {
  fs.mkdirSync(profile, { recursive: true });
  fs.symlinkSync(os.hostname() + "-4242", path.join(profile, "SingletonLock"));
}
if (cli.lock === "start") lockProfile();
let groupAlive = false;
process.kill = (pid, signal) => {
  machine.kill.push([pid, signal]);
  if (pid !== -777 || !groupAlive) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  if (signal === "SIGKILL" || (signal === "SIGTERM" && !cli.stubborn)) groupAlive = false;
  return true;
};
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [clock]));
  }
  static now() {
    return clock;
  }
};
const browserTools = childProcess.execFileSync;
childProcess.execFileSync = (file, args, opts) => {
  if (file === "curl") {
    const answer = cli.curl[Math.min(machine.curl.length, cli.curl.length - 1)];
    machine.curl.push({ args, options: opts });
    if (answer === null) throw Object.assign(new Error("Command failed: curl"), { status: 7, stderr: "curl: (7) Failed to connect\\n" });
    if (answer === "missing") throw Object.assign(new Error("spawnSync curl ENOENT"), { code: "ENOENT" });
    if (answer === "hang") {
      clock += opts.timeout;
      throw Object.assign(new Error("Command failed: curl"), { status: 28, stderr: "curl: (28) Operation timed out\\n" });
    }
    return answer;
  }
  if (file === "xdg-open") {
    machine.open.push({ args, options: opts });
    return "";
  }
  if (calls.length === cli.replacedAfter) chrome = { endpoint: "ws://127.0.0.1:1/devtools/browser/8888-id", pid: "8888" };
  if (args[2] === "pid" && args[1] === chrome.endpoint) {
    called("pid", opts);
    if (cli.pidFailures-- > 0) throw Object.assign(new Error("Command failed: node"), { status: 1, stderr: "not accepting clients yet\\n" });
    return (cli.pid ?? chrome.pid) + "\\n";
  }
  return browserTools(file, args, opts);
};
childProcess.spawn = (cmd, args, opts) => {
  machine.spawn.push({ cmd, args, options: opts });
  const child = new EventEmitter();
  child.unref = () => machine.unref++;
  if (cli.spawnError) {
    process.nextTick(() => child.emit("error", new Error(cli.spawnError)));
    return child;
  }
  child.pid = 777;
  groupAlive = true;
  if (cli.lock === "spawn") lockProfile();
  if (cli.exitCode !== undefined) process.nextTick(() => child.emit("exit", cli.exitCode, cli.exitSignal ?? null));
  return child;
};
process.on("exit", () => {
  fs.writeFileSync(path.join(process.env.HOME, "record.json"), JSON.stringify({ ...machine, ...globalThis.fakeBrowser, elapsed: clock - started, groupAlive }));
});
`;

function runCli(t, { argv, curl, env, executables = ["/usr/bin/chromium", "/usr/bin/xvfb-run"], page = {}, prepare = () => {}, ...machine }) {
  // A Chrome that answers at once was running already, so it has its lock.
  const lock = curl[0] === null ? "spawn" : "start";
  const run = runChild(t, {
    preload: CLI_PRELOAD,
    argv,
    setup(home) {
      prepare(home);
      return {
        FAKE_CLI: JSON.stringify({ curl, lock, clock: "2025-01-02T12:00:00.000Z", pidFailures: 0, ...machine }),
        FAKE_EXECUTABLES: JSON.stringify(executables),
        FAKE_PAGE: JSON.stringify(page),
        TZ: "UTC",
        ...env,
      };
    },
  });
  return {
    ...run,
    lines: run.stderr.split("\n").filter(Boolean),
    record: JSON.parse(fs.readFileSync(path.join(run.home, "record.json"), "utf8")),
  };
}

const probe = { args: ["-sS", "--noproxy", "*", "--max-time", "5", `${cdpUrl}/json/version`], options: bounded(5000) };
const version = (browser, webSocketDebuggerUrl = endpoint) => JSON.stringify({ Browser: browser, webSocketDebuggerUrl });
const headedVersion = version("Chrome/140.0.7339.80");
const headlessVersion = version("HeadlessChrome/140.0.7339.80");
// Top gets the two usable API stories; every other category scrapes two cards.
const servedPage = {
  title: normalTitle,
  count: 2,
  extract: cardsPage,
  feed: [{ title: "First API story" }, { title: " " }, { title: "Second API story" }],
};
const challengedPage = { title: "Just a moment...", count: 0, extract: emptyPage, feed: [] };
const pageCalls = (run) => run.record.calls.filter((call) => call !== "pid");

test("the CLI keeps its own headless Chrome on the CDP port with a warning, saves the digest and opens it", (t) => {
  const run = runCli(t, {
    argv: (home) => ["--out", path.join(home, "out"), "--suffix", "Morning", "--open"],
    curl: [headlessVersion],
    page: servedPage,
  });
  assert.equal(run.status, 0, run.stderr);
  const outPath = path.join(run.home, "out", "perplexity-news-2025-01-02-Morning.html");
  assert.match(fs.readFileSync(outPath, "utf8"), /<h3>Second API story<\/h3>/);
  assert.deepEqual(fs.readdirSync(path.join(run.home, "out")), [path.basename(outPath)]);
  assert.deepEqual(run.record.curl, [probe]);
  assert.deepEqual(run.record.spawn, []);
  assert.deepEqual(run.record.open, [{ args: [outPath], options: openOptions }]);
  assert.equal(run.lines[3], "[news] Warning: the Chrome on the CDP port is headless, and Cloudflare challenges headless Chrome. Close it to let the next run start a headed one.");
  assert.equal(run.lines.at(-1), "[news] Opened in browser");
});

test("the CLI uses a headed Chrome on the CDP port as it is and opens nothing unasked", (t) => {
  const run = runCli(t, { curl: [headedVersion], page: servedPage });
  assert.equal(run.status, 0, run.stderr);
  const out = path.join(run.home, "Downloads");
  const outPath = path.join(out, "perplexity-news-2025-01-02.html");
  const kb = (fs.readFileSync(outPath, "utf8").length / 1024).toFixed(1);
  const scraped = [["tech", "Tech & Science"], ["finance", "Business"], ["arts", "Arts & Culture"], ["sports", "Sports"], ["entertainment", "Entertainment"]];
  assert.deepEqual(run.lines, [
    "[news] Perplexity News Digest — 2025-01-02",
    `[news] Output dir: ${out}`,
    "[news] Cards per category: 10",
    "[news] API: 3 feed item(s) with publish times",
    "[news]   Top: 2 cards (API)",
    ...scraped.flatMap(([id, name]) => [
      `[news] Scraping ${name} (https://www.perplexity.ai/discover/${id})`,
      `[news]   ${name}: 2 cards (1 attempt)`,
      `[news]   ${name}: +0 publish time(s) from API`,
    ]),
    "[news] Total: 12 cards across 6 categories",
    `[news] ✅ Saved: ${outPath} (${kb} KB)`,
  ]);
  assert.deepEqual(run.record.spawn, []);
  assert.deepEqual(run.record.open, []);
});

test("the CLI exits 1 when no Chrome answers and none is installed", (t) => {
  const run = runCli(t, { curl: [null], executables: [] });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.lines.slice(3), [`[news] ERROR: No Chrome/Chromium binary found. Tried: ${chromeCandidates.join(", ")}`]);
  assert.deepEqual(run.record.curl, [probe]);
  assert.deepEqual(run.record.spawn, []);
});

test("the CLI starts Chrome, waits until it answers, and ends a challenged run with the bot-challenge error", (t) => {
  const run = runCli(t, { curl: [null, null, null, headedVersion], page: challengedPage });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.record.spawn, [{
    cmd: "/usr/bin/xvfb-run",
    args: headedChromeArgs(profileDir(run.home), "1"),
    options: { detached: true, stdio: "ignore" },
  }]);
  assert.equal(run.record.unref, 1);
  assert.deepEqual(run.record.curl, Array(4).fill(probe));
  assert.deepEqual(run.record.waits.slice(0, 2), [500, 500]);
  // The started Chrome stays up for the next run.
  assert.deepEqual(run.record.kill, []);
  assert.equal(run.record.groupAlive, true);
  // The last title read gets only what is left of the 30 s challenge wait.
  const titleReads = run.record.options.filter((options, i) => run.record.calls[i] === "title").slice(0, 30);
  assert.deepEqual([titleReads[0], titleReads.at(-1)], [bounded(15000), bounded(1000)]);
  assert.deepEqual(run.lines.slice(3, 6), [
    "[news] Starting Chrome (/usr/bin/chromium under xvfb-run)...",
    "[news] Chrome ready on :1",
    '[news] API unavailable (bot challenge: page is a Cloudflare interstitial (title "Just a moment...")); relying on UI scraping',
  ]);
  assert.deepEqual(run.lines.slice(-2), [
    "[news] Total: 0 cards across 6 categories",
    "[news] ERROR: No cards scraped. Perplexity answered with a Cloudflare bot challenge (see the log above).",
  ]);
});

test("the CLI ends an empty run without a challenge with the Chrome check error", (t) => {
  const run = runCli(t, { curl: [headedVersion], page: { title: normalTitle, count: 0, extract: emptyPage, feed: [] } });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.lines.slice(-2), [
    "[news] Total: 0 cards across 6 categories",
    "[news] ERROR: No cards scraped. Check Chrome and Perplexity availability.",
  ]);
});

// ── Chrome start failures ───────────────────────────────────────────

test("the CLI stops at once when Chrome cannot be spawned", (t) => {
  const run = runCli(t, { curl: [null], spawnError: "launch denied" });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), "[news] FATAL: could not start /usr/bin/xvfb-run: launch denied");
  assert.equal(run.record.elapsed, 500);
  // There is no process group to stop.
  assert.deepEqual(run.record.kill, []);
});

test("the CLI stops at once when the started Chrome ends, and stops what it left behind", (t) => {
  const run = runCli(t, { curl: [null], exitCode: 3 });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), "[news] FATAL: /usr/bin/xvfb-run ended (exit code 3) before Chrome was ready");
  assert.equal(run.record.elapsed, 500);
  assert.deepEqual(run.record.kill[0], [-777, "SIGTERM"]);
  assert.equal(run.record.groupAlive, false);
});

test("the CLI names the signal that ended the started Chrome", (t) => {
  const run = runCli(t, { curl: [null], exitCode: null, exitSignal: "SIGSEGV" });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), "[news] FATAL: /usr/bin/xvfb-run ended (SIGSEGV) before Chrome was ready");
});

test("the CLI gives Chrome 30 seconds to start, then stops its whole process group", (t) => {
  const run = runCli(t, { curl: [null] });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), "[news] FATAL: Chrome was not ready within 30 s: CDP probe failed: curl: (7) Failed to connect");
  assert.equal(run.record.elapsed, 30000);
  assert.deepEqual(run.record.kill, [[-777, "SIGTERM"], [-777, 0]]);
  assert.equal(run.record.groupAlive, false);
  assert.deepEqual(pageCalls(run), []);
});

test("probes that hang count against the 30 seconds, and the last one is cut short", (t) => {
  const run = runCli(t, { curl: [null, "hang"] });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.record.curl.slice(1).map(({ options }) => options.timeout), [5000, 5000, 5000, 5000, 5000, 2500]);
  assert.deepEqual(run.record.curl.at(-1).args.slice(3, 5), ["--max-time", "2.5"]);
  assert.ok(run.record.elapsed <= 30500, `took ${run.record.elapsed} ms`);
});

test("a Chrome process group that ignores SIGTERM is killed after 3 seconds", (t) => {
  const run = runCli(t, { curl: [null], stubborn: true });
  assert.equal(run.status, 1, run.stderr);
  assert.deepEqual(run.record.kill[0], [-777, "SIGTERM"]);
  assert.deepEqual(run.record.kill.at(-1), [-777, "SIGKILL"]);
  assert.equal(run.record.elapsed, 33000);
  assert.equal(run.record.groupAlive, false);
});

test("a cold Chrome that answers the probe but no client yet gets another try", (t) => {
  const run = runCli(t, { curl: [null, headedVersion], pidFailures: 2, page: servedPage });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.record.calls.filter((call) => call === "pid").length, 3);
  assert.deepEqual(run.record.options[0], bounded(15000));
  assert.ok(run.lines.includes("[news] Chrome ready on :1"), run.stderr);
});

test("a client connection during the start gets only what is left of the 30 seconds", (t) => {
  const run = runCli(t, { curl: [null, "hang", "hang", "hang", "hang", headedVersion], page: servedPage });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.record.options[run.record.calls.indexOf("pid")], bounded(8000));
});

test("a Chrome that never accepts a client is named as the cause", (t) => {
  const run = runCli(t, { curl: [null, headedVersion], pidFailures: 1000 });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), "[news] FATAL: Chrome was not ready within 30 s: browser pid failed: not accepting clients yet");
  assert.equal(run.record.elapsed, 30000);
});

// ── A port or a Chrome that is not ours ─────────────────────────────

const notChrome = [
  ["an HTML page", "<html>hello</html>"],
  ["JSON null", "null"],
  ["JSON without a browser", version(undefined)],
  ["another product", version("node.js/v24.0.0")],
  ["a Chrome version without a debugger URL", '{"Browser":"Chrome/140.0.7339.80"}'],
  ["a debugger URL on another port", version("Chrome/140", "ws://127.0.0.1:12/devtools/browser/x")],
  ["a debugger URL on another host", version("Chrome/140", "ws://192.0.2.1:1/devtools/browser/x")], // gitleaks:allow (documentation address)
  ["the debugger URL of a tab", version("Chrome/140", "ws://127.0.0.1:1/devtools/page/x")],
  ["an empty body", ""],
];
for (const [name, answer] of notChrome) {
  test(`the CLI refuses a CDP port that answers with ${name}`, (t) => {
    const run = runCli(t, { curl: [answer], page: servedPage });
    assert.equal(run.status, 1, run.stderr);
    assert.equal(run.lines.at(-1), `[news] FATAL: ${cdpUrl} is in use, but not by a working Chrome (not a Chrome DevTools answer: ${JSON.stringify(answer.slice(0, 80))})`);
    assert.deepEqual(run.record.spawn, []);
    assert.deepEqual(run.record.calls, []);
  });
}

test("the CLI refuses a CDP port that accepts connections but never answers", (t) => {
  const run = runCli(t, { curl: ["hang"] });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), `[news] FATAL: ${cdpUrl} is in use, but not by a working Chrome (CDP probe failed: curl: (28) Operation timed out)`);
  assert.deepEqual(run.record.spawn, []);
});

test("the CLI names a missing curl", (t) => {
  const run = runCli(t, { curl: ["missing"] });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), `[news] FATAL: ${cdpUrl} is in use, but not by a working Chrome (CDP probe failed: spawnSync curl ENOENT)`);
});

test("a non-Chrome answer during the start is not taken as ready", (t) => {
  const run = runCli(t, { curl: [null, "<html>", headedVersion], page: servedPage });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.record.curl.length, 3);
});

const foreignChrome = `[news] FATAL: the Chrome at ${cdpUrl} (PID 4242) does not use the scraper's profile`;
const otherOwner = (target) => (home) => {
  fs.mkdirSync(profileDir(home), { recursive: true });
  fs.symlinkSync(target, path.join(profileDir(home), "SingletonLock"));
};
for (const [name, prepare] of [
  ["no lock", undefined],
  ["another PID in the lock", otherOwner(`${os.hostname()}-14242`)],
  ["the same PID on another host in the lock", otherOwner("other-host-4242")],
]) {
  test(`the CLI does not touch the tabs of a personal Chrome: ${name}`, (t) => {
    const run = runCli(t, { curl: [headedVersion], lock: "none", prepare, page: servedPage });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.lines.at(-1).startsWith(foreignChrome), run.stderr);
    assert.deepEqual(run.record.calls, ["pid"]);
    assert.deepEqual(run.record.spawn, []);
    assert.deepEqual(run.record.kill, []);
  });
}

test("the CLI refuses a Chrome whose PID is not a positive whole number", (t) => {
  for (const pid of ["", "0", "-1", "042", "42x"]) {
    const run = runCli(t, { curl: [headedVersion], lock: "none", pid, prepare: otherOwner(`${os.hostname()}-${pid}`), page: servedPage });
    assert.equal(run.status, 1, run.stderr);
    assert.ok(run.lines.at(-1).startsWith(`[news] FATAL: the Chrome at ${cdpUrl} (PID ${pid}) does not use`), run.stderr);
    assert.deepEqual(run.record.calls, ["pid"], pid);
  }
});

test("a personal Chrome that takes the port during the start is not touched, and ours is stopped", (t) => {
  const run = runCli(t, { curl: [null, headedVersion], lock: "none", page: servedPage });
  assert.equal(run.status, 1, run.stderr);
  assert.ok(run.lines.at(-1).startsWith(foreignChrome), run.stderr);
  assert.deepEqual(pageCalls(run), []);
  assert.deepEqual(run.record.kill[0], [-777, "SIGTERM"]);
});

test("a personal Chrome that takes the port right after the ownership check is not touched", (t) => {
  for (const curl of [[headedVersion], [null, headedVersion]]) {
    const run = runCli(t, { curl, replacedAfter: 1, page: servedPage });
    assert.equal(run.status, 1, run.stderr);
    assert.deepEqual(run.record.calls, ["pid"]);
    assert.ok(run.lines.includes(`[news] API unavailable (browser nav failed: no such Chrome at ${endpoint}); relying on UI scraping`), run.stderr);
    assert.equal(run.lines.at(-1), "[news] ERROR: No cards scraped. Check Chrome and Perplexity availability.");
  }
});

test("a personal Chrome that takes the port in the middle of the run is not touched", (t) => {
  const run = runCli(t, { curl: [headedVersion], replacedAfter: 8, page: servedPage });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(pageCalls(run), [
    "nav https://www.perplexity.ai/discover/top",
    "title",
    "feed /rest/discover/feed?limit=100&offset=0&version=2.18&source=default",
    "nav https://www.perplexity.ai/discover/tech",
    "count",
    "extract",
    "nav https://www.perplexity.ai/discover/finance",
  ]);
  assert.equal(run.lines.at(-1), "[news] ERROR: Incomplete digest, no cards for: Business, Arts & Culture, Sports, Entertainment");
});

// Real curl: the proxy would answer for the closed CDP port as a Chrome does.
test("a proxy from the environment does not answer the CDP probe", async (t) => {
  let requests = 0;
  const proxy = http.createServer((request, response) => { requests++; response.end(headedVersion); });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "news-proxy-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const preload = path.join(home, "preload.cjs");
  fs.writeFileSync(preload, ACCESS_FAKE);
  const url = `http://127.0.0.1:${proxy.address().port}`;
  const child = spawn(process.execPath, ["--require", preload, script], {
    env: { ...process.env, HOME: home, PERPLEXITY_CDP: cdpUrl, FAKE_EXECUTABLES: "[]", http_proxy: url, ALL_PROXY: url, all_proxy: url, NO_PROXY: "", no_proxy: "" },
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 10000,
  });
  let log = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { log += chunk; });
  await once(child, "close");
  assert.match(log, /ERROR: No Chrome\/Chromium binary found/); // the port counts as free
  assert.equal(requests, 0);
});

test("the CLI refuses a PERPLEXITY_CDP that Chrome cannot serve before it runs anything", (t) => {
  const run = runCli(t, { curl: [headedVersion], env: { PERPLEXITY_CDP: "http://example.invalid:9223" } });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(run.lines.at(-1), '[news] FATAL: PERPLEXITY_CDP must be http://127.0.0.1:<port> (got "http://example.invalid:9223")');
  assert.deepEqual([run.record.curl, run.record.spawn, run.record.calls], [[], [], []]);
});

// ── Exit codes and output ───────────────────────────────────────────

test("the CLI saves an incomplete digest, names the empty category and exits 2", (t) => {
  const run = runCli(t, { curl: [headedVersion], page: { ...servedPage, empty: ["finance"] } });
  assert.equal(run.status, 2, run.stderr);
  const html = fs.readFileSync(path.join(run.home, "Downloads", "perplexity-news-2025-01-02.html"), "utf8");
  assert.deepEqual([...html.matchAll(/<section class="category" id="(\w+)">/g)].map((match) => match[1]), ["top", "tech", "arts", "sports", "entertainment"]);
  assert.equal(run.lines.at(-1), "[news] ERROR: Incomplete digest, no cards for: Business");
});

test("the CLI exits 2 when only the API-served Top got past a bot challenge, and still opens the digest", (t) => {
  const run = runCli(t, { argv: () => ["--open"], curl: [headedVersion], page: { ...servedPage, titles: [normalTitle], title: "Just a moment...", count: 0 } });
  assert.equal(run.status, 2, run.stderr);
  assert.deepEqual(run.lines.slice(-2), [
    "[news] ERROR: Incomplete digest, no cards for: Tech & Science, Business, Arts & Culture, Sports, Entertainment (Cloudflare bot challenge, see the log above)",
    "[news] Opened in browser",
  ]);
});

test("a run without any cards keeps the digest of an earlier run", (t) => {
  let digest;
  const run = runCli(t, {
    curl: [headedVersion],
    page: { title: normalTitle, count: 0, extract: emptyPage, feed: [] },
    prepare(home) {
      digest = path.join(home, "Downloads", "perplexity-news-2025-01-02.html");
      fs.mkdirSync(path.dirname(digest));
      fs.writeFileSync(digest, "earlier digest");
    },
  });
  assert.equal(run.status, 1, run.stderr);
  assert.equal(fs.readFileSync(digest, "utf8"), "earlier digest");
});

test("the CLI exits 1 and leaves no temporary file when the digest cannot be put in place", (t) => {
  const name = "perplexity-news-2025-01-02.html";
  const run = runCli(t, { curl: [headedVersion], page: servedPage, prepare: (home) => fs.mkdirSync(path.join(home, "Downloads", name), { recursive: true }) });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.lines.at(-1), /^\[news\] FATAL: E\w+: .*rename/);
  assert.deepEqual(fs.readdirSync(path.join(run.home, "Downloads")), [name]);
});

test("the file name and the page carry the local date", (t) => {
  const run = runCli(t, { curl: [headedVersion], page: servedPage, clock: "2024-12-31T19:41:00.000Z", env: { TZ: "Asia/Taipei" } });
  assert.equal(run.status, 0, run.stderr);
  const html = fs.readFileSync(path.join(run.home, "Downloads", "perplexity-news-2025-01-01.html"), "utf8");
  assert.match(html, /<title>Daily News Digest — 2025-01-01 /);
  assert.equal(run.lines[0], "[news] Perplexity News Digest — 2025-01-01");
});

test("a run across midnight dates the file and the page by the day it started", (t) => {
  const run = runCli(t, { curl: [headedVersion], page: servedPage, clock: "2025-01-02T23:59:55.000Z" });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.record.elapsed > 5000);
  const html = fs.readFileSync(path.join(run.home, "Downloads", "perplexity-news-2025-01-02.html"), "utf8");
  assert.match(html, /<title>Daily News Digest — 2025-01-02 /);
  assert.match(html, /<p>2025-01-02 · /);
  assert.match(html, /<h2 class="cat-title">🔬 Tech &amp; Science<\/h2>/);
});
