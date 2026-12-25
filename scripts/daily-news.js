#!/usr/bin/env node
/**
 * daily-news.js — Perplexity Pro News Digest
 *
 * Scrapes all 6 Perplexity Discover category feeds and generates a single
 * dark-themed HTML file with cards (headline, image, source count, publish time).
 *
 * Usage: node daily-news.js [--out ~/Downloads] [--limit 10] [--open]
 */

const { execFileSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");

// ── Config ──────────────────────────────────────────────────────────
const BROWSER_CDP = path.join(__dirname, "browser-cdp.js");
// The scraper drives its own Chrome: this profile, on a port of its own. A
// personal Chrome usually listens on 9222, and so does the Chrome of
// browser-tools, whose start script deletes the locks of ~/.cache/browser-tools.
const PROFILE_DIR = path.join(os.homedir(), ".cache", "perplexity-news");
const DEFAULT_CDP_URL = "http://127.0.0.1:9223";

// ── Timing knobs ────────────────────────────────────────────────────
const EVAL_TIMEOUT_MS = 15000;           // per browser-cdp subprocess
const HYDRATION_INITIAL_WAIT_MS = 10000; // lets the whole card list render, not only the first card
const HYDRATION_POLL_MS = 1500;          // gap between hydration polls
const HYDRATION_MAX_WAIT_MS = 20000;     // wall-clock ceiling for hydration
const PROBE_TIMEOUT_MS = 5000;           // per CDP probe
const CHROME_START_MAX_MS = 30000;       // wall-clock ceiling for a Chrome start
const CHROME_START_POLL_MS = 500;        // gap between readiness probes
const CHROME_STOP_GRACE_MS = 3000;       // SIGTERM to SIGKILL

const CATEGORIES = [
  { id: "top", name: "Top", emoji: "🌍" },
  { id: "tech", name: "Tech & Science", emoji: "🔬" },
  { id: "finance", name: "Business", emoji: "💼" },
  { id: "arts", name: "Arts & Culture", emoji: "🎨" },
  { id: "sports", name: "Sports", emoji: "⚽" },
  { id: "entertainment", name: "Entertainment", emoji: "🎬" },
];

// ── CLI ─────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { out: path.join(os.homedir(), "Downloads"), limit: 10, open: false, suffix: "" };
  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case "--out": {
        const out = argv[++i];
        if (!out) { console.error("ERROR: --out requires a path"); process.exit(1); }
        opts.out = out;
        break;
      }
      case "--limit": {
        if (i + 1 >= argv.length) { console.error("ERROR: --limit requires a number"); process.exit(1); }
        const limit = argv[++i];
        if (!/^[1-9]\d*$/.test(limit)) {
          console.error(`ERROR: --limit must be a whole number from 1 up (got ${JSON.stringify(limit)})`);
          process.exit(1);
        }
        opts.limit = Number(limit);
        break;
      }
      case "--open":
        opts.open = true;
        break;
      case "--suffix": {
        // The suffix becomes part of the output filename.
        const suffix = argv[++i] ?? "";
        if (!suffix || /[^A-Za-z0-9_-]/.test(suffix)) {
          console.error(`ERROR: --suffix may only contain letters, digits, - and _ (got ${JSON.stringify(suffix)})`);
          process.exit(1);
        }
        opts.suffix = suffix;
        break;
      }
      default:
        console.error("Unknown flag:", argv[i]);
        process.exit(1);
    }
  }
  return opts;
}

// ── Logging ─────────────────────────────────────────────────────────
function log(msg) {
  process.stderr.write("[news] " + msg + "\n");
}

// Native sleep: no shell, no subprocess spawned per poll.
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// For the Chrome start, where the child's error and exit events must get through.
function sleepAsync(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Elapsed real time for deadlines. Date.now() can jump: the system clock is
// corrected by hours when a boot starts with a wrong hardware clock.
function monotonicNow() {
  return performance.now();
}

// YYYY-MM-DD of the local day, like the timer that runs the script.
function localDate() {
  const now = new Date();
  const pad = (number) => String(number).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ── Browser access ──────────────────────────────────────────────────
// Chrome serves CDP over plain HTTP on 127.0.0.1 only, and this script must be
// able to start a Chrome there. Refuse every other address: Chrome would listen
// in one place while the script looks in another.
function cdpUrl(raw = process.env.PERPLEXITY_CDP || DEFAULT_CDP_URL) {
  const port = Number(/^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})\/?$/.exec(raw)?.[1]);
  if (!(port >= 1 && port <= 65535)) {
    throw new Error(`PERPLEXITY_CDP must be http://127.0.0.1:<port> (got ${JSON.stringify(raw)})`);
  }
  return `http://127.0.0.1:${port}`;
}

// Runs a subprocess with a hard time limit. SIGKILL, because a child that
// ignores SIGTERM would hold execFileSync past the timeout.
function runBounded(label, file, args, timeoutMs) {
  const timeout = Math.max(1, Math.ceil(timeoutMs)); // 0 would mean no limit
  try {
    return execFileSync(file, args, { timeout, killSignal: "SIGKILL", encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    const reason = e.code === "ETIMEDOUT" ? `timed out after ${timeout} ms` : String(e.stderr || "").trim() || e.message;
    throw Object.assign(new Error(`${label} failed: ${reason}`), { status: e.status });
  }
}

// The DevTools endpoint of the Chrome that passed the ownership check. The whole
// run stays on it: a Chrome that takes over the port has another endpoint, so
// the helper cannot connect to it.
let ownBrowser = null;

function useBrowser(endpoint) {
  ownBrowser = endpoint;
}

// browserCdp(["nav", url]), browserCdp(["eval", js]) or browserCdp(["pid"]).
function browserCdp(action, timeoutMs = EVAL_TIMEOUT_MS, endpoint = ownBrowser) {
  if (!endpoint) throw new Error("no Chrome has passed the ownership check");
  return runBounded(`browser ${action[0]}`, process.execPath, [BROWSER_CDP, endpoint, ...action], timeoutMs);
}

function waitForHydratedCards({
  categoryName,
  evaluateCount,
  sleep = sleepSync,
  now = monotonicNow,
  logFn = log,
  initialWaitMs = HYDRATION_INITIAL_WAIT_MS,
  pollMs = HYDRATION_POLL_MS,
  maxWaitMs = HYDRATION_MAX_WAIT_MS,
}) {
  const deadline = now() + maxWaitMs;

  sleep(initialWaitMs);

  let cardCount = 0;
  let pollErrors = 0;

  while (now() < deadline) {
    try {
      cardCount = parseInt(String(evaluateCount(Math.min(EVAL_TIMEOUT_MS, deadline - now()))).trim(), 10) || 0;
    } catch (e) {
      pollErrors++;
      cardCount = 0;
      if (pollErrors === 1) {
        logFn(`  ${categoryName}: hydration poll eval failed — ${e.message}`);
      }
    }

    if (cardCount > 0) break;
    if (now() + pollMs >= deadline) break;
    sleep(pollMs);
  }

  if (cardCount === 0) {
    logFn(`  ${categoryName}: no cards after ${maxWaitMs / 1000}s hydration wait (${pollErrors} poll error(s)) — extracting anyway`);
  }

  return { cardCount, pollErrors };
}

// ── Card parsing ────────────────────────────────────────────────────
// Parse card metadata from leaf element texts, or null for a card without a
// headline. Exported for unit testing.
// Perplexity card leaves: headline, "Published" (optional), date/time (optional),
// description (optional), "N sources".
function parseCardFromLeaves(leafTexts) {
  // Inside, because the browser gets this function's source only.
  const sourcesPattern = /^(\d+)\s*sources?$/i;
  const publishedPattern = /^Published$/i;
  const isTime = (text) =>
    /^(?:just now|yesterday|(?:an?|\d+)\s*(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s*ago)$/i.test(text) ||
    /^[A-Za-z]{3,9}\s+\d{1,2},\s*\d{4}$/.test(text);

  let sources = null;
  for (let i = 0; i < leafTexts.length; i++) {
    const m = leafTexts[i].match(sourcesPattern);
    if (m) { sources = m[1]; break; }
  }

  let published = null;
  for (let i = 0; i < leafTexts.length - 1; i++) {
    if (publishedPattern.test(leafTexts[i])) {
      if (isTime(leafTexts[i + 1])) published = leafTexts[i + 1];
      break;
    }
  }

  // The first leaf that is not metadata.
  const headline = leafTexts.find((text) =>
    text.trim() && !sourcesPattern.test(text) && !publishedPattern.test(text) && !isTime(text));

  if (!headline || (headline.length < 10 && !sources)) return null;
  return { headline: headline, published: published, sources: sources };
}

// ── Bot challenge ───────────────────────────────────────────────────
// Cloudflare's managed challenge: the page title is "Just a moment..." and
// API responses carry `cf-mitigated: challenge`. A headed Chrome passes it on
// its own within a few seconds; the script only waits and reports, it never
// tries to solve or evade it.
function isChallengeTitle(title) {
  return /^just a moment/i.test(String(title).trim());
}

function botChallengeError(message) {
  const err = new Error(`bot challenge: ${message}`);
  err.botChallenge = true;
  return err;
}

function noCardsMessage(blocked) {
  return blocked
    ? "ERROR: No cards scraped. Perplexity answered with a Cloudflare bot challenge (see the log above)."
    : "ERROR: No cards scraped. Check Chrome and Perplexity availability.";
}

function pageTitle(timeoutMs) {
  return browserCdp(["eval", "document.title"], timeoutMs).trim();
}

// ── Scrape one category ─────────────────────────────────────────────
function scrapeCategory(cat) {
  const url = `https://www.perplexity.ai/discover/${cat.id}`;
  log(`Scraping ${cat.name} (${url})`);

  // Extraction JS — must use the category's own URL path to select cards.
  // Story links follow /discover/{category-id}/slug pattern for all categories
  // Navigate
  const catPath = `/discover/${cat.id}/`;

  browserCdp(["nav", url]);

  // Poll for card hydration instead of a fixed sleep — Perplexity is a React
  // SPA and hydration time varies (slow network / busy Chrome). Without this,
  // categories can intermittently return 0 cards (as happened in the night run).
  const countJS = `document.querySelectorAll('a[href*="${catPath}"]').length`;
  const { cardCount } = waitForHydratedCards({
    categoryName: cat.name,
    evaluateCount: (timeoutMs) => browserCdp(["eval", countJS], timeoutMs),
  });
  // No cards after the full wait: if the tab is still on Cloudflare's
  // interstitial, say so instead of extracting an empty page and retrying.
  if (cardCount === 0) {
    const title = pageTitle();
    if (isChallengeTitle(title)) {
      throw botChallengeError(`page is a Cloudflare interstitial (title "${title}")`);
    }
  }
  // Inject parseCardFromLeaves so the browser runs the exact same logic
  // that unit tests exercise — no duplicated regexes.
  const extractJS = `
(function() {
  var catPath = "${catPath}";
  var parseCardFromLeaves = ${parseCardFromLeaves.toString()};
  var cards = Array.from(document.querySelectorAll('a[href*="' + catPath + '"]')).map(function(a) {
    var href = a.getAttribute("href");
    if (href.startsWith("//")) href = "https:" + href;
    else if (href.startsWith("/")) href = "https://www.perplexity.ai" + href;
    var img = a.querySelector("img");
    var imgSrc = img && /^https?:/i.test(img.src) ? img.src : null;

    // Collect leaf elements (no child elements) with visible text.
    var leaves = Array.from(a.querySelectorAll("*")).filter(function(el) {
      return el.children.length === 0 && el.textContent.trim().length > 0 &&
        !el.closest("svg, style, script, noscript");
    });
    var leafTexts = leaves.map(function(el) { return el.textContent.trim(); });

    var card = parseCardFromLeaves(leafTexts);
    if (!card) return null;
    card.href = href;
    card.imgSrc = imgSrc;
    return card;
  }).filter(function(c, i, all) {
    // One card per story: the first link to it that has a headline.
    return c !== null && all.findIndex(function(o) { return o !== null && o.href === c.href; }) === i;
  });
  return JSON.stringify({ cards: cards });
})()`;

  // execFileSync passes argv straight through: no shell, so nothing in the JS
  // (or a future backslash/quote) can break out of the command.
  const raw = browserCdp(["eval", extractJS]);

  let result;
  try {
    result = JSON.parse(raw);
  } catch (e) {
    log(`  Parse error for ${cat.name}: ${e.message}`);
    const match = raw.match(/(\{[\s\S]*\})/);
    if (match) {
      try { result = JSON.parse(match[1]); } catch { /* truncated output */ }
    }
  }
  const cards = Array.isArray(result?.cards) ? usableCards(result.cards) : [];
  return { count: cards.length, cards };
}

// ── API path (primary) ──────────────────────────────────────────────
// The Discover feed endpoint carries every card's exact publish time and needs
// no page rendering, so it is tried first; UI scraping stays as the fallback
// (and remains the only source for the per-category feeds, which the API does
// not expose — `category`/`topic` params are ignored, verified 2026-09-16).

const ORIGIN = "https://www.perplexity.ai";
// Kept together so a server-side version bump is a one-line change.
const FEED_VERSION = "2.18";
const FEED_SOURCE = "default";
const CHALLENGE_WAIT_MS = 30000;
const CHALLENGE_POLL_MS = 1000;

// The API call needs a tab on perplexity.ai that is past the interstitial.
// An eval fails while the challenge reloads the page, so a failed read counts
// as "still waiting".
function openDiscoverTab({
  nav = (url) => browserCdp(["nav", url]),
  title: readTitle = pageTitle,
  sleep = sleepSync,
  now = monotonicNow,
  logFn = log,
} = {}) {
  const url = `${ORIGIN}/discover/top`;
  try {
    nav(url);
  } catch (e) {
    // The first page load of a cold Chrome can miss the timeout.
    logFn(`Discover did not open (${e.message}); retrying once`);
    nav(url);
  }
  const deadline = now() + CHALLENGE_WAIT_MS;
  let readSucceeded = false;
  let lastError;
  let challengeTitle;
  while (now() < deadline) {
    try {
      const title = readTitle(Math.min(EVAL_TIMEOUT_MS, deadline - now())).trim();
      readSucceeded = true;
      lastError = undefined;
      if (title) {
        if (!isChallengeTitle(title)) return;
        challengeTitle = title;
      }
    } catch (e) {
      lastError = e;
    }
    if (now() + CHALLENGE_POLL_MS >= deadline) break;
    sleep(CHALLENGE_POLL_MS);
  }
  if (challengeTitle) {
    throw botChallengeError(`page is a Cloudflare interstitial (title "${challengeTitle}")`);
  }
  if (!readSucceeded || lastError) {
    throw new Error(`Could not read Discover page title: ${lastError?.message ?? String(lastError)}`);
  }
  throw new Error("Discover page title stayed empty");
}

// The fetch runs inside the Discover tab, so it carries the browser's own
// cookies and Cloudflare clearance. A Node-side fetch with copied cookies is
// challenged even when the tab is not (verified 2026-11-24).
function browserEval(js) {
  return browserCdp(["eval", js]);
}

function apiGet(pathname, evalFn = browserEval) {
  const js = `(async () => {
    const r = await fetch(${JSON.stringify(pathname)}, { headers: { accept: "application/json" } });
    return JSON.stringify({ status: r.status, mitigated: r.headers.get("cf-mitigated"), body: r.ok ? await r.json() : null });
  })()`;
  const res = JSON.parse(evalFn(js));
  if (res.status < 200 || res.status >= 300) {
    if (res.mitigated === "challenge") throw botChallengeError(`HTTP ${res.status} (cf-mitigated: challenge)`);
    throw new Error(`HTTP ${res.status}${res.mitigated ? ` (cf-mitigated: ${res.mitigated})` : ""}`);
  }
  return res.body;
}

// Mirrors the UI's wording ("13 hours ago", "1 hour ago") so the rendered HTML
// matches, including singular units and clock-skewed (future) timestamps.
function relativeTime(iso, now = Date.now()) {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return null;
  const minutes = Math.round((now - then) / 60000);
  if (minutes <= 0) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function apiCard(item) {
  if (!item || typeof item !== "object") return null;
  const preview = item.web_results_preview || {};
  const image = (item.featured_images && item.featured_images[0]) || null;
  const url = /^\/(?!\/)/.test(item.url) ? ORIGIN + item.url : item.url;
  return {
    headline: item.title || item.short_title || "",
    published: relativeTime(item.published_timestamp || item.updated_datetime),
    sources: preview.total_count !== null && preview.total_count !== undefined
      ? String(preview.total_count) : null,
    href: url || (item.slug ? `${ORIGIN}/discover/${item.slug}` : "#"),
    imgSrc: (image && (image.image || image.thumbnail)) || null,
  };
}

// The cards the digest can show. Every section's count comes from this list, so
// a page of blank cards counts as empty.
function usableCards(cards) {
  return cards.filter((card) => typeof card?.headline === "string" && card.headline.trim());
}

function fetchFeedItems({ pages = 2, perPage = 100, get = apiGet, logFn = log } = {}) {
  const items = [];
  for (let i = 0; i < pages; i++) {
    let body;
    try {
      body = get(`/rest/discover/feed?limit=${perPage}&offset=${i * perPage}&version=${FEED_VERSION}&source=${FEED_SOURCE}`);
    } catch (e) {
      // A failed first page is the API failing: throw so the cause is logged.
      // A failed later page must not discard the pages already in hand.
      if (i === 0) throw e;
      logFn(`API page ${i + 1} failed (${e.message}); keeping ${items.length} item(s)`);
      break;
    }
    const batch = body && Array.isArray(body.items) ? body.items : [];
    items.push(...batch.filter((entry) => entry && typeof entry === "object"));
    if (batch.length < perPage) break;
  }
  return items;
}

// Keep Unicode letters/digits: the feed carries non-English headlines, and
// stripping them would collapse distinct items onto the same key.
function normalizeTitle(text) {
  return String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

// ── HTML generators ─────────────────────────────────────────────────
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Only http(s) links may end up in the digest: a scraped javascript:/data: URL
// would survive HTML escaping and become a live anchor.
function safeUrl(value) {
  const raw = String(value).trim();
  try {
    const protocol = new URL(raw).protocol;
    return protocol === "http:" || protocol === "https:" ? raw : "";
  } catch {
    return "";
  }
}

function cardHtml(card) {
  const headline = escapeHtml(card.headline || "");
  const url = escapeHtml(safeUrl(card.href) || "#");
  const imgSrc = escapeHtml(safeUrl(card.imgSrc));
  const published = card.published ? `🕐 ${escapeHtml(card.published)}` : "";
  const sources = card.sources
    ? `📊 ${escapeHtml(String(card.sources))} source${String(card.sources) === "1" ? "" : "s"}`
    : "";
  const meta = [published, sources].filter(Boolean).join(" · ");

  const imgHtml = imgSrc
    ? `<img src="${imgSrc}" alt="" loading="lazy" onerror="this.style.display='none'">`
    : "";

  return [
    '<article class="card">',
    `  <a href="${url}" target="_blank" rel="noopener">`,
    `    ${imgHtml}`,
    '    <div class="card-body">',
    `      <h3>${headline}</h3>`,
    meta ? `      <span class="meta">${meta}</span>` : "",
    "    </div>",
    "  </a>",
    "</article>",
  ].join("\n");
}

function categorySection(cat, data, limit) {
  const cards = (data.cards || []).slice(0, limit);
  if (!cards.length) return "";
  const cardsHtml = cards.map(cardHtml).join("\n");

  return [
    `  <section class="category" id="${cat.id}">`,
    `    <h2 class="cat-title">${cat.emoji} ${escapeHtml(cat.name)}</h2>`,
    '    <div class="cards">',
    `      ${cardsHtml}`,
    "    </div>",
    "  </section>",
  ].join("\n");
}

function buildHtml(allData, limit, today = localDate()) {
  const sections = CATEGORIES
    .map((cat) => categorySection(cat, allData[cat.id] || { cards: [] }, limit))
    .filter(Boolean)
    .join("\n");

  const navLinks = CATEGORIES
    .map((c) => `<a href="#${c.id}">${c.emoji} ${c.name.split(" & ")[0]}</a>`)
    .join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Daily News Digest — ${today} | Perplexity Discover</title>
  <style>
    :root {
      --bg: #0f1117;
      --card-bg: #1a1d27;
      --text: #e4e6ed;
      --muted: #8b8fa3;
      --accent: #6c8cff;
      --border: #2a2d3a;
    }
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      line-height: 1.6;
    }
    header {
      background: linear-gradient(135deg, #1a1d27 0%, #252836 100%);
      border-bottom: 1px solid var(--border);
      padding: 2rem 1.5rem;
      text-align: center;
    }
    header h1 {
      font-size: 2rem;
      font-weight: 800;
      letter-spacing: -0.5px;
      background: linear-gradient(135deg, #6c8cff, #a78bfa);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
    }
    header p { color: var(--muted); margin-top: 0.5rem; font-size: 0.95rem; }
    .nav {
      display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: center;
      padding: 1rem; border-bottom: 1px solid var(--border);
      background: var(--card-bg); position: sticky; top: 0; z-index: 10;
    }
    .nav a {
      padding: 0.4rem 0.9rem; border-radius: 20px; font-size: 0.85rem;
      text-decoration: none; color: var(--muted); border: 1px solid var(--border);
      transition: all 0.2s;
    }
    .nav a:hover, .nav a.active { background: var(--accent); color: #fff; border-color: var(--accent); }
    main { max-width: 1100px; margin: 0 auto; padding: 1.5rem; }
    .cat-title {
      font-size: 1.4rem; font-weight: 700; margin: 2rem 0 1rem;
      padding-bottom: 0.5rem; border-bottom: 2px solid var(--border);
    }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
      gap: 1rem;
    }
    .card {
      background: var(--card-bg); border: 1px solid var(--border);
      border-radius: 12px; overflow: hidden;
      transition: transform 0.2s, border-color 0.2s;
    }
    .card:hover { transform: translateY(-2px); border-color: var(--accent); }
    .card a { text-decoration: none; color: inherit; display: flex; flex-direction: column; height: 100%; }
    .card img { width: 100%; height: 180px; object-fit: cover; display: block; }
    .card-body { padding: 1rem; flex: 1; display: flex; flex-direction: column; gap: 0.4rem; }
    .card h3 { font-size: 0.95rem; font-weight: 600; line-height: 1.4; color: var(--text); }
    .card .meta {
      font-size: 0.75rem; color: var(--muted); margin-top: auto;
      padding-top: 0.5rem; border-top: 1px solid var(--border);
    }
    footer {
      text-align: center; color: var(--muted); font-size: 0.8rem;
      padding: 1.5rem; border-top: 1px solid var(--border);
    }
    @media (max-width: 768px) {
      .cards { grid-template-columns: 1fr; }
      header h1 { font-size: 1.4rem; }
    }
  </style>
</head>
<body>
  <header>
    <h1>🗞️ Daily News Digest</h1>
    <p>${today} · Scraped from <a href="https://www.perplexity.ai/discover" style="color:var(--accent)">Perplexity Discover</a></p>
  </header>

  <nav class="nav">
    ${navLinks}
  </nav>

  <main>
${sections}
  </main>

  <footer>
    Generated ${new Date().toUTCString()} · Powered by Perplexity Discover
  </footer>

  <script>
    const sections = document.querySelectorAll('section.category');
    const navLinks = document.querySelectorAll('.nav a');
    window.addEventListener('scroll', () => {
      let current = '';
      sections.forEach(s => { if (window.scrollY >= s.offsetTop - 100) current = s.id; });
      navLinks.forEach(a => { a.classList.toggle('active', a.getAttribute('href') === '#' + current); });
    });
  </script>
</body>
</html>`;
}

// ── Chrome lifecycle ───────────────────────────────────────────────────
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM also means the process exists. Keep the lock if in doubt.
    return e.code !== "ESRCH";
  }
}

function clearStaleLocks(dir, { hostname = os.hostname(), isAlive = isProcessAlive, logFn = log } = {}) {
  const lockPath = path.join(dir, "SingletonLock");
  let target;
  try {
    target = fs.readlinkSync(lockPath);
  } catch (e) {
    if (e.code !== "ENOENT") logFn(`Keeping SingletonLock: cannot read symlink — ${e.message}`);
    return;
  }

  const separator = target.lastIndexOf("-");
  const lockHost = target.slice(0, separator);
  const pidText = target.slice(separator + 1);
  const pid = Number(pidText);
  if (separator <= 0 || !/^[0-9]+$/.test(pidText) || pid <= 0 || pid > 0x7fffffff) {
    logFn(`Keeping SingletonLock: malformed symlink target ${JSON.stringify(target)}`);
    return;
  }
  if (lockHost !== hostname) {
    logFn(`Keeping SingletonLock: profile belongs to host ${lockHost}`);
    return;
  }
  if (isAlive(pid) !== false) {
    logFn(`Keeping SingletonLock: PID ${pid} may still be running`);
    return;
  }

  // Check for a new owner after probing the PID. Remove the ownership marker
  // last so Chrome is less likely to claim the profile mid-cleanup.
  try {
    if (fs.readlinkSync(lockPath) !== target) {
      logFn("Keeping SingletonLock: symlink target changed during cleanup");
      return;
    }
  } catch (e) {
    if (e.code !== "ENOENT") logFn(`Keeping SingletonLock: cannot recheck symlink — ${e.message}`);
    return;
  }
  for (const entry of ["SingletonSocket", "SingletonCookie", "SingletonLock"]) {
    try {
      fs.unlinkSync(path.join(dir, entry));
      logFn(`Removed stale ${entry}`);
    } catch (e) {
      if (e.code !== "ENOENT") logFn(`Warning: cannot remove ${entry} — ${e.message}`);
    }
  }
}

const XVFB_RUN = "/usr/bin/xvfb-run";

function headlessWarning(versionText) {
  if (/HeadlessChrome/.test(versionText)) {
    return "Warning: the Chrome on the CDP port is headless, and Cloudflare challenges headless Chrome. Close it to let the next run start a headed one.";
  }
  return null;
}

function chromeCommand({ chromeBin, port, userDataDir, hasXvfb }) {
  const chromeArgs = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-dev-shm-usage",
  ];
  if (hasXvfb) {
    return {
      cmd: XVFB_RUN,
      args: ["-a", "-s", "-screen 0 1280x900x24", chromeBin, "--ozone-platform=x11", ...chromeArgs],
    };
  }
  return { cmd: chromeBin, args: [...chromeArgs, "--headless=new"] };
}

function prepareChromeLaunch({
  port = cdpUrl().split(":").at(-1),
  userDataDir = PROFILE_DIR,
  access = fs.accessSync,
  mkdir = fs.mkdirSync,
  clearLocks = clearStaleLocks,
  logFn = log,
} = {}) {
  const candidates = [
    "/usr/bin/google-chrome-stable",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
    "/snap/bin/chromium",
  ];
  let chromeBin = null;
  for (const c of candidates) {
    try {
      access(c, fs.constants.X_OK);
      chromeBin = c;
      break;
    } catch { /* not found */ }
  }
  if (!chromeBin) {
    logFn("ERROR: No Chrome/Chromium binary found. Tried: " + candidates.join(", "));
    return null;
  }

  mkdir(userDataDir, { recursive: true });
  clearLocks(userDataDir, { logFn });

  // Cloudflare challenges headless Chrome but lets a headed one through, so
  // run headed inside a virtual X display: no window on the desktop, and no
  // login session needed.
  let hasXvfb = true;
  try {
    access(XVFB_RUN, fs.constants.X_OK);
  } catch {
    logFn(`Warning: ${XVFB_RUN} not found; starting headless Chrome, which Cloudflare may challenge (install xvfb)`);
    hasXvfb = false;
  }

  const { cmd, args } = chromeCommand({ chromeBin, port, userDataDir, hasXvfb });
  logFn(`Starting Chrome (${chromeBin}${cmd === XVFB_RUN ? " under xvfb-run" : ", headless"})...`);
  return { cmd, args, port };
}

// What answers on the CDP port: "chrome", "nothing" (connection refused), or
// "other" (something that is not a working Chrome).
function probeCdp(timeoutMs = PROBE_TIMEOUT_MS) {
  const url = `${cdpUrl()}/json/version`;
  let body;
  try {
    // --noproxy: a proxy from the environment must not answer for this machine.
    body = runBounded("CDP probe", "curl", ["-sS", "--noproxy", "*", "--max-time", String(timeoutMs / 1000), url], timeoutMs);
  } catch (e) {
    return { state: e.status === 7 ? "nothing" : "other", detail: e.message };
  }
  try {
    const { Browser: browser, webSocketDebuggerUrl: endpoint } = JSON.parse(body);
    if (/Chrome\//.test(browser) && endpoint.startsWith(`${cdpUrl().replace("http", "ws")}/devtools/browser/`)) {
      return { state: "chrome", browser, endpoint };
    }
  } catch { /* not JSON */ }
  return { state: "other", detail: `not a Chrome DevTools answer: ${JSON.stringify(body.slice(0, 80))}` };
}

function browserPid(endpoint, timeoutMs) {
  return browserCdp(["pid"], timeoutMs, endpoint).trim();
}

// browser-cdp.js navigates whatever tab the Chrome on the port has open, so go
// on only when that Chrome runs the scraper's profile. Chrome's profile lock
// ("<host>-<pid>") names the process that owns the profile.
function requireOwnChrome({ endpoint, pid }) {
  let lock = "";
  try {
    lock = fs.readlinkSync(path.join(PROFILE_DIR, "SingletonLock"));
  } catch { /* no Chrome uses the profile */ }
  if (!/^[1-9]\d*$/.test(pid) || lock !== `${os.hostname()}-${pid}`) {
    throw new Error(`the Chrome at ${cdpUrl()} (PID ${pid}) does not use the scraper's profile ${PROFILE_DIR}; its tabs were not touched. Close it, or set PERPLEXITY_CDP to a free port`);
  }
  useBrowser(endpoint);
}

// Stops a detached child and everything it started (under xvfb-run: Xvfb and
// Chrome too).
async function stopProcessGroup(pgid) {
  const signal = (name) => {
    try {
      return process.kill(-pgid, name);
    } catch {
      return false; // the group is gone
    }
  };
  signal("SIGTERM");
  const deadline = monotonicNow() + CHROME_STOP_GRACE_MS;
  while (signal(0)) {
    if (monotonicNow() >= deadline) {
      signal("SIGKILL");
      return;
    }
    await sleepAsync(100);
  }
}

// The Chrome that answers on the port, once it accepts a client.
async function waitForChrome(startFailure) {
  const deadline = monotonicNow() + CHROME_START_MAX_MS;
  let problem;
  for (let left = CHROME_START_MAX_MS; left > 0; left = deadline - monotonicNow()) {
    const probe = probeCdp(Math.min(PROBE_TIMEOUT_MS, left));
    problem = probe.detail;
    if (probe.state === "chrome") {
      try {
        const pid = browserPid(probe.endpoint, Math.min(EVAL_TIMEOUT_MS, deadline - monotonicNow()));
        return { endpoint: probe.endpoint, pid };
      } catch (e) {
        problem = e.message; // a cold Chrome can answer the probe too early
      }
    }
    await sleepAsync(CHROME_START_POLL_MS);
    if (startFailure()) throw new Error(startFailure());
  }
  throw new Error(`Chrome was not ready within ${CHROME_START_MAX_MS / 1000} s: ${problem}`);
}

async function startChrome({ cmd, args, port }) {
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  let failure = null;
  child.once("error", (e) => { failure = `could not start ${cmd}: ${e.message}`; });
  child.once("exit", (code, signal) => { failure = `${cmd} ended (${signal ?? `exit code ${code}`}) before Chrome was ready`; });
  child.unref();

  try {
    requireOwnChrome(await waitForChrome(() => failure));
    log(`Chrome ready on :${port}`);
  } catch (e) {
    if (child.pid) await stopProcessGroup(child.pid);
    throw e;
  }
}

async function ensureChrome() {
  const probe = probeCdp();
  if (probe.state === "other") {
    throw new Error(`${cdpUrl()} is in use, but not by a working Chrome (${probe.detail})`);
  }
  if (probe.state === "chrome") {
    requireOwnChrome({ endpoint: probe.endpoint, pid: browserPid(probe.endpoint) });
    // Not closed here: without it, the next run starts a headed Chrome.
    const warning = headlessWarning(probe.browser);
    if (warning) log(warning);
    return;
  }

  const launch = prepareChromeLaunch();
  if (!launch) process.exit(1);
  await startChrome(launch);
}

// ── Retry loop ──────────────────────────────────────────────────────
// Retries a category that came back empty. A bot challenge stops the retries
// for that category: retrying only repeats the same challenged request.
const RETRY_DELAY_MS = 5000;
const RETRY_MAX = 2;

function scrapeWithRetries(cat, { scrape = scrapeCategory, sleep = sleepSync, logFn = log } = {}) {
  let result = { count: 0, cards: [] };
  let attempts = 0;
  let blocked = false;
  for (let attempt = 0; attempt <= RETRY_MAX; attempt++) {
    if (attempt > 0) {
      logFn(`  ${cat.name}: retry ${attempt}/${RETRY_MAX} after ${RETRY_DELAY_MS / 1000}s...`);
      sleep(RETRY_DELAY_MS);
    }
    attempts++;
    try {
      result = scrape(cat);
    } catch (e) {
      logFn(`  ${cat.name}: ERROR — ${e.message}`);
      if (e.botChallenge) {
        blocked = true;
        logFn(`  ${cat.name}: blocked by bot challenge — not retrying`);
        break;
      }
    }
    if (result.count > 0) break;
    if (attempt < RETRY_MAX) logFn(`  ${cat.name}: 0 cards (attempt ${attempts})`);
  }
  logFn(`  ${cat.name}: ${result.count} cards (${attempts} attempt${attempts > 1 ? "s" : ""})`);
  return { result, attempts, blocked };
}

// ── Digest collection ───────────────────────────────────────────────
function collectDigest({
  openTab = openDiscoverTab,
  fetchFeed = fetchFeedItems,
  scrape = scrapeWithRetries,
  logFn = log,
} = {}) {
  // API first: one call carries exact publish times and needs no rendering.
  let feedItems = [];
  let blocked = false;
  try {
    openTab({ logFn });
    feedItems = fetchFeed({ logFn });
    logFn(`API: ${feedItems.length} feed item(s) with publish times`);
  } catch (e) {
    if (e.botChallenge) blocked = true;
    logFn(`API unavailable (${e.message}); relying on UI scraping`);
  }
  // Index the first dated card for each nonempty normalized headline.
  const apiCards = feedItems.map(apiCard);
  const apiByTitle = new Map();
  for (const card of apiCards) {
    const key = card ? normalizeTitle(card.headline) : "";
    if (key && card.published && !apiByTitle.has(key)) apiByTitle.set(key, card);
  }

  const topCards = usableCards(apiCards);
  const allData = {};
  for (const cat of CATEGORIES) {
    let result;
    let servedByApi = false;

    // The API exposes one general feed, so it can serve the Top section outright;
    // the per-category feeds only exist in the UI.
    if (cat.id === "top" && topCards.length > 0) {
      result = { count: topCards.length, cards: topCards };
      servedByApi = true;
      logFn(`  ${cat.name}: ${topCards.length} cards (API)`);
    } else {
      const scraped = scrape(cat, { logFn });
      result = scraped.result;
      if (scraped.blocked) blocked = true;
    }

    // Fill publish times the UI does not render, using the API's timestamps.
    // API cards already carry one, so only scraped categories need this.
    if (!servedByApi && feedItems.length > 0) {
      let filled = 0;
      for (const card of result.cards) {
        const key = normalizeTitle(card.headline);
        if (card.published) continue;
        const hit = apiByTitle.get(key);
        if (hit) {
          card.published = hit.published;
          filled++;
        }
      }
      logFn(`  ${cat.name}: +${filled} publish time(s) from API`);
    }

    allData[cat.id] = result;
  }

  return { allData, blocked };
}

// ── Output ──────────────────────────────────────────────────────────
// Replaces the digest in one step. A failed write leaves the previous digest, or
// none: the timer that runs the script takes an existing file as a finished one.
function writeDigest(outPath, html) {
  const tmpPath = `${outPath}.${process.pid}.tmp`;
  try {
    // flush: on disk before the rename makes it visible.
    fs.writeFileSync(tmpPath, html, { flush: true });
    fs.renameSync(tmpPath, outPath);
  } catch (e) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch { /* report the write error, not this one */ }
    throw e;
  }
}

function openDigest(outPath, { exec = execFileSync, logFn = log } = {}) {
  try {
    // Absolute, so a name that starts with "-" is not an option of xdg-open.
    exec("xdg-open", [path.resolve(outPath)], { stdio: "ignore", timeout: 10000, killSignal: "SIGKILL" });
    logFn("Opened in browser");
  } catch (e) {
    logFn(`Warning: could not open the digest (${e.message})`);
  }
}

// ── Main ────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const today = localDate();

  log(`Perplexity News Digest — ${today}`);
  log(`Output dir: ${opts.out}`);
  log(`Cards per category: ${opts.limit}`);

  await ensureChrome();
  const { allData, blocked } = collectDigest();

  const totalCards = CATEGORIES.reduce((sum, c) => sum + (allData[c.id]?.count || 0), 0);
  log(`Total: ${totalCards} cards across ${CATEGORIES.length} categories`);

  if (totalCards === 0) {
    log(noCardsMessage(blocked));
    process.exit(1);
  }

  const html = buildHtml(allData, opts.limit, today);
  const suffixPart = opts.suffix ? `-${opts.suffix}` : "";
  const outPath = path.join(opts.out, `perplexity-news-${today}${suffixPart}.html`);
  fs.mkdirSync(opts.out, { recursive: true });
  writeDigest(outPath, html);

  const kb = (html.length / 1024).toFixed(1);
  log(`✅ Saved: ${outPath} (${kb} KB)`);

  const missing = CATEGORIES.filter((c) => allData[c.id].count === 0).map((c) => c.name);
  if (missing.length > 0) {
    const cause = blocked ? " (Cloudflare bot challenge, see the log above)" : "";
    log(`ERROR: Incomplete digest, no cards for: ${missing.join(", ")}${cause}`);
    process.exitCode = 2;
  }

  if (opts.open) {
    openDigest(outPath);
  }
}

if (require.main === module) {
  main().catch((err) => {
    log(`FATAL: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  parseArgs,
  clearStaleLocks,
  cdpUrl,
  useBrowser,
  browserCdp,
  waitForHydratedCards,
  parseCardFromLeaves,
  // Pure helpers, exported so the node --test suite can cover their edge cases
  // (missing/invalid timestamps, clock skew, unit rounding, empty headlines).
  relativeTime,
  normalizeTitle,
  apiCard,
  usableCards,
  safeUrl,
  cardHtml,
  isChallengeTitle,
  apiGet,
  openDiscoverTab,
  fetchFeedItems,
  scrapeWithRetries,
  noCardsMessage,
  collectDigest,
  writeDigest,
  openDigest,
  headlessWarning,
  chromeCommand,
  prepareChromeLaunch,
  stopProcessGroup,
};
