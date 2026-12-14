const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const DOCS = path.join(__dirname, "..", "docs");

// github's own heading-to-anchor algorithm, the same one test/why-md-anchors.test.js uses
function slugify(heading) {
  return heading
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, "")
    .trim()
    .replace(/ /g, "-");
}

// the lines of a page that are not inside a code fence
function proseLines(text) {
  const lines = [];
  let fenced = false;
  text.split("\n").forEach((line, i) => {
    // case: a fence line flips the state and is not prose itself
    if (line.startsWith("```")) {
      fenced = !fenced;
      return;
    }
    if (!fenced) lines.push({ text: line, number: i + 1 });
  });
  return lines;
}

// every docs page with its heading anchors and its links
function readPages() {
  const pages = new Map();
  for (const name of fs.readdirSync(DOCS).filter((f) => f.endsWith(".md"))) {
    const lines = proseLines(fs.readFileSync(path.join(DOCS, name), "utf8"));
    const anchors = new Set();
    const links = [];
    for (const { text, number } of lines) {
      const heading = text.match(/^#{1,6} (.+)$/);
      if (heading) anchors.add(slugify(heading[1]));
      for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
        // case: an address with a scheme (https:, mailto:) is not a docs link
        if (/^[a-z][a-z0-9+.-]*:/i.test(match[1])) continue;
        links.push({ target: match[1], line: number });
      }
    }
    pages.set(name, { anchors, links });
  }
  return pages;
}

test("every relative link in the docs points at a page or file that exists", () => {
  const broken = [];
  for (const [name, page] of readPages()) {
    for (const { target, line } of page.links) {
      const file = target.split("#")[0];
      // case: a bare #anchor stays on the page itself
      if (file && !fs.existsSync(path.join(DOCS, file))) broken.push(`${name}:${line} no file ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});

test("every #anchor on a link to a docs page is a heading of that page", () => {
  const pages = readPages();
  const broken = [];
  for (const [name, page] of pages) {
    for (const { target, line } of page.links) {
      const [file, anchor] = target.split("#");
      if (!anchor) continue;
      const pageName = file || name;
      // case: a file that is not a docs page has no headings to check, the first test covers its existence
      if (!pages.has(pageName)) continue;
      if (!pages.get(pageName).anchors.has(anchor)) broken.push(`${name}:${line} no heading for ${target}`);
    }
  }
  assert.deepEqual(broken, []);
});
