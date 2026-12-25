const test = require("node:test");
const assert = require("node:assert/strict");
const { safeUrl, cardHtml } = require("../scripts/daily-news.js");

test("safeUrl accepts absolute HTTP and HTTPS URLs only", () => {
  assert.equal(safeUrl(" http://example.com/story "), "http://example.com/story");
  assert.equal(safeUrl("https://example.com/story"), "https://example.com/story");
  assert.equal(safeUrl("/story"), "");
  assert.equal(safeUrl("javascript:"), "");
});

for (const href of ["javascript:", " JaVaScRiPt:", "java\tscript:"]) {
  test(`cardHtml replaces unsafe href ${JSON.stringify(href)} with #`, () => {
    assert.match(cardHtml({ href }), /<a href="#"/);
  });
}

for (const imgSrc of ["data:,", "javascript:"]) {
  test(`cardHtml omits unsafe image URL ${JSON.stringify(imgSrc)}`, () => {
    assert.doesNotMatch(cardHtml({ imgSrc }), /<img\b/i);
  });
}

test("cardHtml escapes headline markup", () => {
  const html = cardHtml({ headline: '\"><script>' });
  assert.match(html, /<h3>&quot;&gt;&lt;script&gt;<\/h3>/);
  assert.doesNotMatch(html, /<script>/i);
});

test("cardHtml escapes ampersands once and every single quote", () => {
  assert.match(cardHtml({ headline: "Trump's 'deal' Q&A" }), /<h3>Trump&#39;s &#39;deal&#39; Q&amp;A<\/h3>/);
});

test("cardHtml escapes source count markup", () => {
  const html = cardHtml({ sources: "<img onerror>" });
  assert.match(html, /&lt;img onerror&gt; sources/);
  assert.doesNotMatch(html, /<img\b/i);
});

test("cardHtml uses singular and plural source labels", () => {
  assert.match(cardHtml({ sources: "1" }), /1 source<\/span>/);
  assert.match(cardHtml({ sources: "3" }), /3 sources<\/span>/);
});

test("cardHtml renders a safe image URL", () => {
  assert.match(cardHtml({ imgSrc: "https://example.com/a.jpg" }), /<img src="https:\/\/example\.com\/a\.jpg"/);
});

test("cardHtml omits the meta line for a card without time or sources", () => {
  assert.doesNotMatch(cardHtml({ headline: "Headline" }), /class="meta"/);
});
