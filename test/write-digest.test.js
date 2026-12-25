const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { writeDigest } = require("../scripts/daily-news.js");

const name = "perplexity-news-2025-01-02.html";

function makeOut(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "news-write-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, outPath: path.join(dir, name) };
}

// A disk that fills up: half of the page is written, then the write fails.
function fillDisk(t) {
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, text) => {
    realWrite(file, text.slice(0, text.length / 2));
    throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  });
}

test("writeDigest creates the digest and leaves nothing else", (t) => {
  const { dir, outPath } = makeOut(t);
  writeDigest(outPath, "new digest");
  assert.equal(fs.readFileSync(outPath, "utf8"), "new digest");
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test("writeDigest replaces an earlier digest", (t) => {
  const { dir, outPath } = makeOut(t);
  fs.writeFileSync(outPath, "earlier digest, longer than the new one");
  writeDigest(outPath, "new digest");
  assert.equal(fs.readFileSync(outPath, "utf8"), "new digest");
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test("a failed write keeps the earlier digest and removes its own file", (t) => {
  const { dir, outPath } = makeOut(t);
  fs.writeFileSync(outPath, "earlier digest");
  fillDisk(t);
  assert.throws(() => writeDigest(outPath, "new digest"), { code: "ENOSPC" });
  assert.equal(fs.readFileSync(outPath, "utf8"), "earlier digest");
  assert.deepEqual(fs.readdirSync(dir), [name]);
});

test("a failed first write leaves no digest that looks finished", (t) => {
  const { dir, outPath } = makeOut(t);
  fillDisk(t);
  assert.throws(() => writeDigest(outPath, "new digest"), { code: "ENOSPC" });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("a failed cleanup does not hide the write error", (t) => {
  const { outPath } = makeOut(t);
  fillDisk(t);
  const rm = t.mock.method(fs, "rmSync", () => { throw Object.assign(new Error("EACCES: permission denied, rm"), { code: "EACCES" }); });
  assert.throws(() => writeDigest(outPath, "new digest"), { code: "ENOSPC" });
  assert.equal(rm.mock.callCount(), 1);
  rm.mock.restore();
});

test("the digest path never holds a partly written page", (t) => {
  const { outPath } = makeOut(t);
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (file, ...rest) => {
    assert.notEqual(file, outPath);
    assert.equal(path.dirname(file), path.dirname(outPath)); // rename needs the same file system
    assert.doesNotMatch(file, /\.html$/);
    assert.deepEqual(rest[1], { flush: true }); // on disk before the rename
    return realWrite(file, ...rest);
  });
  writeDigest(outPath, "new digest");
  assert.equal(fs.readFileSync(outPath, "utf8"), "new digest");
});
