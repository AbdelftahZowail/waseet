#!/usr/bin/env node
/**
 * Markdown → Telegram HTML smoke.
 *
 * Pure converter, no network: every case below is a shape a model actually
 * writes. The contract is that the output is *balanced* HTML (one bad tag
 * rejects a Telegram message) and that unmatched delimiters stay literal, so a
 * half-streamed buffer still sends.
 */

import { existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DIST = join(REPO_ROOT, "dist/adapters/telegram/format.js")
if (!existsSync(DIST)) {
  console.error(`FAIL  dist not built — missing ${DIST} (run npm run build)`)
  process.exit(2)
}
const { blocksToTelegramHtml, toTelegramHtml, toPlainText } = await import(new URL(`file://${DIST}`).href)

let failures = 0
function eq(label, actual, expected) {
  if (actual === expected) {
    console.log(`PASS  ${label}  [${String(actual).slice(0, 70)}]`)
  } else {
    failures += 1
    console.log(`FAIL  ${label}\n        expected: ${JSON.stringify(expected)}\n        actual:   ${JSON.stringify(actual)}`)
  }
}
function check(label, ok, detail = "") {
  if (ok) console.log(`PASS  ${label}${detail ? `  [${detail}]` : ""}`)
  else {
    failures += 1
    console.log(`FAIL  ${label}${detail ? `  — ${detail}` : ""}`)
  }
}
function balanced(html) {
  const stack = []
  for (const match of html.matchAll(/<\/?([a-z-]+)(?:\s[^<>]*)?>/gi)) {
    const full = match[0]
    const name = match[1].toLowerCase()
    if (full.startsWith("</")) {
      if (stack.pop() !== name) return false
    } else {
      stack.push(name)
    }
  }
  return stack.length === 0
}

eq("bold", toTelegramHtml("**bold**"), "<b>bold</b>")
eq("italic star", toTelegramHtml("*italic*"), "<i>italic</i>")
eq("italic underscore", toTelegramHtml("_italic_"), "<i>italic</i>")
eq("snake_case is not italic", toTelegramHtml("snake_case_name"), "snake_case_name")
eq("strikethrough", toTelegramHtml("~~gone~~"), "<s>gone</s>")
eq("spoiler", toTelegramHtml("||secret||"), "<tg-spoiler>secret</tg-spoiler>")
eq("inline code escapes html", toTelegramHtml("`a < b`"), "<code>a &lt; b</code>")
eq("code contents are not formatting", toTelegramHtml("`**x**`"), "<code>**x**</code>")
eq(
  "link",
  toTelegramHtml("[x](https://a.b?q=1&z=2)"),
  '<a href="https://a.b?q=1&amp;z=2">x</a>',
)
eq("raw html is escaped", toTelegramHtml("<script>alert(1)</script>"), "&lt;script&gt;alert(1)&lt;/script&gt;")
eq("ampersand", toTelegramHtml("a & b"), "a &amp; b")
eq("heading", toTelegramHtml("## Title"), "<b>Title</b>")
eq("bullet", toTelegramHtml("- one"), "• one")
eq("numbered list is kept", toTelegramHtml("1. one"), "1. one")
eq("quote", toTelegramHtml("> quoted"), "<blockquote>quoted</blockquote>")
eq(
  "fenced code with language",
  toTelegramHtml("```js\nconst a = 1 < 2\n```"),
  '<pre><code class="language-js">const a = 1 &lt; 2</code></pre>',
)
eq(
  "unclosed fence is still closed",
  toTelegramHtml("```\nstill typing"),
  "<pre><code>still typing</code></pre>",
)
eq("unclosed bold stays literal", toTelegramHtml("**open"), "**open")
eq("table becomes monospace", toTelegramHtml("| a | b |"), "<pre>| a | b |</pre>")

const streaming = [
  "**bo",
  "*it",
  "`co",
  "[x](https://",
  "~~s",
  "||sp",
  "```js\nconst x = <",
  "> quote **bo",
]
for (const sample of streaming) {
  const html = toTelegramHtml(sample)
  check(`partial input stays balanced: ${JSON.stringify(sample)}`, balanced(html), html)
}

const realistic = [
  "**Done.** Here's the plan:",
  "- fetch `GET /api/session`",
  "- write to `MEMORY.md`",
  "",
  "> note: **bold** inside a quote",
  "",
  "```ts",
  "const x: number = 1",
  "```",
].join("\n")
check("realistic reply is balanced", balanced(toTelegramHtml(realistic)))
console.log(`\noutput: ${toTelegramHtml(realistic).replace(/\n/g, "\\n").slice(0, 300)}…`)

// Plain-text fallback: when Telegram rejects the HTML, the message must lose
// formatting, never readability (raw Markdown shows literal ** and backticks).
eq("plain: bold", toPlainText("**bold** and *italic*"), "bold and italic")
eq("plain: inline code", toPlainText("run `npm run build` now"), "run npm run build now")
eq("plain: fence keeps body", toPlainText("```ts\nconst x = 1\n```"), "const x = 1\n")
eq("plain: link keeps label", toPlainText("see [the docs](https://example.com)"), "see the docs")
eq("plain: heading and quote", toPlainText("## Title\n> quoted"), "Title\nquoted")
eq("plain: bullet", toPlainText("- one\n- two"), "• one\n• two")
eq("plain: tool line", toPlainText("`⚙︎ shell · npm run build`"), "⚙︎ shell · npm run build")
eq("plain: snake_case untouched", toPlainText("snake_case_name"), "snake_case_name")

// Progress-log blocks: literal blocks, never Markdown-block parsed.
eq("blocks: empty", blocksToTelegramHtml([]), "")
eq(
  "blocks: consecutive tools share one pre",
  blocksToTelegramHtml([
    { kind: "tool", text: "⚙︎ shell · a < b" },
    { kind: "tool", text: "✓ read" },
  ]),
  "<pre>⚙︎ shell · a &lt; b\n✓ read</pre>",
)
eq(
  "blocks: tools separated by a thought get separate pre",
  blocksToTelegramHtml([
    { kind: "tool", text: "t1" },
    { kind: "thought", text: "mid" },
    { kind: "tool", text: "t2" },
  ]),
  "<pre>t1</pre>\nmid\n<pre>t2</pre>",
)
eq(
  "blocks: thought escapes html and formats paired bold/code on one line",
  blocksToTelegramHtml([
    { kind: "thought", text: "**bold** and `code` <tag> & \"q\"" },
  ]),
  "<b>bold</b> and <code>code</code> &lt;tag&gt; &amp; &quot;q&quot;",
)
eq(
  "blocks: thought does not process bullets, headings, quotes, fences, links, tables",
  blocksToTelegramHtml([
    {
      kind: "thought",
      text: "- item\n# head\n> quote\n```x\ncode\n```\n[x](https://a.b)\n| a | b |",
    },
  ]),
  "- item\n# head\n&gt; quote\n```x\ncode\n```\n[x](https://a.b)\n| a | b |",
)
eq(
  "blocks: bold and code never pair across lines",
  blocksToTelegramHtml([{ kind: "thought", text: "**open\nclose**\n`open\nclose`" }]),
  "**open\nclose**\n`open\nclose`",
)
eq(
  "blocks: code inside bold stays formatted",
  blocksToTelegramHtml([{ kind: "thought", text: "**bold `code`**" }]),
  "<b>bold <code>code</code></b>",
)
eq(
  "blocks: unpaired markers stay literal",
  blocksToTelegramHtml([{ kind: "thought", text: "**open and `tick" }]),
  "**open and `tick",
)
const trickyBlocks = [
  [{ kind: "thought", text: "**a** `b` <c> & d" }],
  [{ kind: "thought", text: "**a** `b` <c> & d\nplain" }],
  [
    { kind: "tool", text: "<script>&\nline2" },
    { kind: "tool", text: "**not bold**" },
  ],
  [{ kind: "thought", text: "`unclosed **open" }],
]
for (const blocks of trickyBlocks) {
  check(
    `blocks output stays balanced: ${JSON.stringify(blocks[0].text).slice(0, 30)}`,
    balanced(blocksToTelegramHtml(blocks)),
  )
}

console.log("")
if (failures === 0) {
  console.log("PASS all markdown smoke checks")
  process.exit(0)
}
console.log(`FAIL ${failures} check(s) failed`)
process.exit(1)
