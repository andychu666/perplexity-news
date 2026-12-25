const assert = require("node:assert/strict");
const test = require("node:test");

const { waitForHydratedCards } = require("../scripts/daily-news");

function makeHarness({ counts, throwOn = [] }) {
  let time = 0;
  let calls = 0;
  const sleeps = [];
  const logs = [];

  return {
    now: () => time,
    sleep: (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    logFn: (message) => logs.push(message),
    evaluateCount: () => {
      calls++;
      if (throwOn.includes(calls)) throw new Error(`boom ${calls}`);
      return counts[calls - 1] ?? 0;
    },
    get calls() {
      return calls;
    },
    sleeps,
    logs,
  };
}

test("waitForHydratedCards returns after the first positive card count", () => {
  const harness = makeHarness({ counts: [3] });

  const result = waitForHydratedCards({
    categoryName: "Tech",
    evaluateCount: harness.evaluateCount,
    sleep: harness.sleep,
    now: harness.now,
    logFn: harness.logFn,
    initialWaitMs: 100,
    pollMs: 50,
    maxWaitMs: 1000,
  });

  assert.deepEqual(result, { cardCount: 3, pollErrors: 0 });
  assert.equal(harness.calls, 1);
  assert.deepEqual(harness.sleeps, [100]);
  assert.deepEqual(harness.logs, []);
});

test("waitForHydratedCards polls until cards appear", () => {
  const harness = makeHarness({ counts: [0, 0, "5\n"] });

  const result = waitForHydratedCards({
    categoryName: "Sports",
    evaluateCount: harness.evaluateCount,
    sleep: harness.sleep,
    now: harness.now,
    logFn: harness.logFn,
    initialWaitMs: 100,
    pollMs: 200,
    maxWaitMs: 1000,
  });

  assert.deepEqual(result, { cardCount: 5, pollErrors: 0 });
  assert.equal(harness.calls, 3);
  assert.deepEqual(harness.sleeps, [100, 200, 200]);
});

test("waitForHydratedCards stops before sleeping past the deadline", () => {
  const harness = makeHarness({ counts: [0, 0, 0, 0] });

  const result = waitForHydratedCards({
    categoryName: "Business",
    evaluateCount: harness.evaluateCount,
    sleep: harness.sleep,
    now: harness.now,
    logFn: harness.logFn,
    initialWaitMs: 100,
    pollMs: 200,
    maxWaitMs: 450,
  });

  assert.deepEqual(result, { cardCount: 0, pollErrors: 0 });
  assert.equal(harness.calls, 2);
  assert.deepEqual(harness.sleeps, [100, 200]);
  assert.match(harness.logs[0], /Business: no cards after 0.45s hydration wait/);
});

test("waitForHydratedCards counts slow polls against the deadline and bounds each one", () => {
  let time = 0;
  const limits = [];
  waitForHydratedCards({
    categoryName: "Arts",
    evaluateCount: (timeoutMs) => {
      limits.push(timeoutMs);
      time += timeoutMs; // every poll hangs until its limit
      return 0;
    },
    sleep: (ms) => { time += ms; },
    now: () => time,
    logFn: () => {},
    initialWaitMs: 1000,
    pollMs: 500,
    maxWaitMs: 20000,
  });

  assert.deepEqual(limits, [15000, 3500]);
  assert.equal(time, 20000);
});

test("waitForHydratedCards keeps its deadline when the system clock steps back", (t) => {
  let elapsed = 0;
  let polls = 0;
  t.mock.method(performance, "now", () => elapsed);
  // The step comes between two polls: the hardware clock was 8 h ahead.
  t.mock.method(Date, "now", () => (elapsed < 12000 ? elapsed + 8 * 3600000 : elapsed));
  waitForHydratedCards({
    categoryName: "Tech",
    evaluateCount: () => { polls++; return 0; },
    sleep: (ms) => {
      elapsed += ms;
      assert.ok(elapsed < 60000, "still polling after a minute");
    },
    logFn: () => {},
  });

  // 10 s first, then every 1.5 s while the next poll still fits in 20 s.
  assert.equal(polls, 7);
  assert.equal(elapsed, 19000);
});

test("waitForHydratedCards sleeps with a blocking Atomics.wait by default", (t) => {
  // A 0 ms timeout runs the real call's checks without the wait: "timed-out"
  // means it would block for `ms`, "not-equal" that it returns at once.
  const realWait = Atomics.wait;
  const slept = [];
  t.mock.method(Atomics, "wait", (array, index, value, ms) => {
    const outcome = realWait(array, index, value, 0);
    if (outcome === "timed-out") slept.push(ms);
    return outcome;
  });

  const result = waitForHydratedCards({
    categoryName: "Tech",
    evaluateCount: () => "3",
    now: () => 0,
    logFn: () => assert.fail("logged"),
    initialWaitMs: 100,
  });

  assert.deepEqual(result, { cardCount: 3, pollErrors: 0 });
  assert.deepEqual(slept, [100]);
});

test("waitForHydratedCards records eval failures and continues polling", () => {
  const harness = makeHarness({ counts: [0, 4], throwOn: [1] });

  const result = waitForHydratedCards({
    categoryName: "Top",
    evaluateCount: harness.evaluateCount,
    sleep: harness.sleep,
    now: harness.now,
    logFn: harness.logFn,
    initialWaitMs: 100,
    pollMs: 100,
    maxWaitMs: 500,
  });

  assert.deepEqual(result, { cardCount: 4, pollErrors: 1 });
  assert.equal(harness.calls, 2);
  assert.match(harness.logs[0], /Top: hydration poll eval failed/);
});

test("waitForHydratedCards takes an answer that is not a number as no cards", () => {
  const clock = { time: 0 };
  const logs = [];
  const result = waitForHydratedCards({
    categoryName: "Top",
    evaluateCount: () => "undefined\n",
    sleep: (ms) => { clock.time += ms; },
    now: () => clock.time,
    logFn: (message) => logs.push(message),
    initialWaitMs: 100,
    pollMs: 100,
    maxWaitMs: 500,
  });
  assert.deepEqual(result, { cardCount: 0, pollErrors: 0 });
  assert.equal(logs.length, 1);
});
