const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { stopProcessGroup } = require("../scripts/daily-news.js");

// Real processes: a detached shell with a background child, like xvfb-run with
// Xvfb and Chrome. It prints the child's PID.
async function startGroup(t, setup = "") {
  const shell = spawn("sh", ["-c", `${setup} sleep 60 & echo $!; wait; sleep 60`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => {
    try {
      process.kill(-shell.pid, "SIGKILL");
    } catch { /* stopped, as expected */ }
  });
  const [chunk] = await once(shell.stdout, "data");
  return { shell, childPid: Number(String(chunk)) };
}

function alive(pid) {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
}

async function untilGone(pid) {
  for (let i = 0; i < 50 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  return !alive(pid);
}

test("stopProcessGroup ends the started process and its children", async (t) => {
  const { shell, childPid } = await startGroup(t);
  assert.ok(alive(childPid));
  const started = performance.now();
  await stopProcessGroup(shell.pid);
  // It must not hold the event loop until the 3 s grace ends.
  assert.ok(performance.now() - started < 2500, "waited out the grace period");
  assert.ok(await untilGone(shell.pid), "the shell still runs");
  assert.ok(await untilGone(childPid), "the child still runs");
});

test("stopProcessGroup kills a group that ignores SIGTERM", async (t) => {
  // An ignored signal is inherited, so the child ignores it too.
  const { shell, childPid } = await startGroup(t, "trap '' TERM;");
  let time = 0;
  t.mock.method(performance, "now", () => (time += 1000)); // the 3 s grace, in three polls
  await stopProcessGroup(shell.pid);
  assert.ok(await untilGone(shell.pid), "the shell still runs");
  assert.ok(await untilGone(childPid), "the child still runs");
});

test("stopProcessGroup accepts a group that is already gone", async (t) => {
  const signals = [];
  t.mock.method(process, "kill", (...args) => {
    signals.push(args);
    throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
  });
  await stopProcessGroup(777);
  assert.deepEqual(signals, [[-777, "SIGTERM"], [-777, 0]]);
});
