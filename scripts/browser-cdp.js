#!/usr/bin/env node
/**
 * browser-cdp.js — one browser action in the Chrome at a given DevTools endpoint
 *
 * browser-tools' own scripts always connect to localhost:9222, where a personal
 * Chrome may run. This one connects where daily-news.js tells it to, and only
 * borrows puppeteer-core from browser-tools.
 *
 * Usage: browser-cdp.js <endpoint> nav <url>   navigate the tab
 *        browser-cdp.js <endpoint> eval <js>   print the value of an expression
 *        browser-cdp.js <endpoint> pid         print the browser's process ID
 *
 * <endpoint> is the browser's webSocketDebuggerUrl. It holds an ID that is new
 * in every Chrome process, so another Chrome on the same port refuses it.
 *
 * The caller sets the time limit: daily-news.js kills it on timeout.
 */

const os = require("os");
const path = require("path");

const PUPPETEER = path.join(
  os.homedir(),
  ".pi/agent/skills/pi-skills/browser-tools/node_modules/puppeteer-core"
);

async function run(browser, action, arg) {
  if (action === "pid") {
    const session = await browser.target().createCDPSession();
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    console.log(processInfo.find((entry) => entry.type === "browser").id);
    return;
  }
  const page = (await browser.pages()).at(-1) || (action === "nav" ? await browser.newPage() : null);
  if (!page) throw new Error("Chrome has no open tab");
  if (action === "nav") {
    await page.goto(arg, { waitUntil: "domcontentloaded" });
  } else if (action === "eval") {
    console.log(await page.evaluate((js) => new (async () => {}).constructor(`return (${js})`)(), arg));
  } else {
    throw new Error(`unknown action ${action}`);
  }
}

async function main() {
  const [browserWSEndpoint, action, arg] = process.argv.slice(2);
  const { connect } = require(PUPPETEER);
  let browser;
  try {
    browser = await connect({ browserWSEndpoint, defaultViewport: null });
  } catch (e) {
    throw new Error(`no such Chrome at ${browserWSEndpoint} (${e.message})`);
  }
  await run(browser, action, arg);
  await browser.disconnect();
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
