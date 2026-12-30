/**
 * Markdown → Telegram HTML.
 *
 * Telegram's own MarkdownV2 is a trap for streamed text: every `_ * [ ] ( ) ~
 * ` > # + - = | { } . !` must be escaped, and one stray character rejects the
 * whole message. HTML (`parse_mode: "HTML"`) needs only `& < > "` escaped and
 * is forgiving about everything else, so that is what we emit.
 *
 * Guarantees the adapter relies on:
 *   - Output is balanced: every tag opened here is closed here.
 *   - Unmatched delimiters stay literal (`**open` stays `**open`), so a
 *     half-rendered streaming buffer never produces a 400.
 *   - Code fences and inline code are escaped, never interpreted.
 *   - Text is escaped first, so model output cannot inject HTML.
 */

const ALLOWED_TAGS =
  /<\/?(?:b|strong|i|em|u|ins|s|strike|del|code|pre|blockquote|tg-spoiler|a)(?:\s[^<>]*)?>/gi

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
}

/** Inline spans on one line of already-escaped text. */
function inline(raw: string): string {
  let s = raw
  // Inline code first: its contents are never formatting. Held behind
  // placeholders so bold/link rules cannot rewrite code.
  const codeSpans: string[] = []
  s = s.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codeSpans.push(code)
    return `\u0000${codeSpans.length - 1}\u0000`
  })
  // Images before links: ![alt](url) → a link labelled with the alt text.
  s = s.replace(
    /!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g,
    (_match, alt: string, url: string) => `<a href="${url}">${alt.trim() || url}</a>`,
  )
  s = s.replace(
    /\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g,
    (_match, label: string, url: string) => `<a href="${url}">${label}</a>`,
  )
  // Bold, strikethrough, spoiler.
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
  s = s.replace(/(^|[^\w])__([^_\n]+)__(?!\w)/g, "$1<b>$2</b>")
  s = s.replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
  s = s.replace(/\|\|([^|\n]+)\|\|/g, "<tg-spoiler>$1</tg-spoiler>")
  // Italic: conservative, never inside words (snake_case stays intact).
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
  s = s.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>")
  s = s.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => `<code>${codeSpans[Number(index)] ?? ""}</code>`)
  return s
}

/** One prose chunk: lines, headings, lists, quotes, tables. */
function prose(chunk: string): string {
  const lines = chunk.split("\n")
  const out: string[] = []
  let quote: string[] = []
  let table: string[] = []

  const flushQuote = (): void => {
    if (quote.length === 0) return
    out.push(`<blockquote>${quote.join("\n")}</blockquote>`)
    quote = []
  }
  const flushTable = (): void => {
    if (table.length === 0) return
    out.push(`<pre>${table.join("\n")}</pre>`)
    table = []
  }

  for (const line of lines) {
    // Fenced/prose tables: keep the column alignment in a monospace block.
    // A table row has content between its pipes; `||spoiler||` must not match.
    if (/^\s*\|[^|\n]+\|[^|\n]*\|\s*$/.test(line)) {
      flushQuote()
      table.push(escapeHtml(line.replace(/\s+$/, "")))
      continue
    }
    flushTable()

    const quoted = /^>\s?(.*)$/.exec(line)
    if (quoted !== null) {
      quote.push(inline(escapeHtml(quoted[1] ?? "")))
      continue
    }
    flushQuote()

    const heading = /^#{1,6}\s+(.*)$/.exec(line)
    if (heading !== null) {
      out.push(`<b>${inline(escapeHtml(heading[1] ?? ""))}</b>`)
      continue
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push("—")
      continue
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
    if (bullet !== null) {
      out.push(`${bullet[1]}• ${inline(escapeHtml(bullet[2] ?? ""))}`)
      continue
    }
    out.push(inline(escapeHtml(line)))
  }

  flushQuote()
  flushTable()
  return out.join("\n")
}

/**
 * Convert progress-log blocks to balanced Telegram HTML: consecutive tool
 * blocks share one `<pre>` (one line each); thought blocks are escaped verbatim
 * with only paired `**x**` and `` `x` `` on a single line formatted.
 */
export function blocksToTelegramHtml(blocks: readonly { kind: string; text: string }[]): string {
  if (!Array.isArray(blocks) || blocks.length === 0) return ""
  const parts: string[] = []
  let index = 0
  while (index < blocks.length) {
    const block = blocks[index]!
    if (block.kind === "tool") {
      const lines: string[] = []
      while (index < blocks.length && blocks[index]!.kind === "tool") {
        lines.push(escapeHtml(String(blocks[index]!.text ?? "").replace(/\u0000/g, "")))
        index += 1
      }
      parts.push(`<pre>${lines.join("\n")}</pre>`)
      continue
    }
    const escaped = escapeHtml(String(block.text ?? "").replace(/\u0000/g, ""))
    const codeSpans: string[] = []
    let html = escaped.replace(/`([^`\n]+)`/g, (_match, code: string) => {
      codeSpans.push(code)
      return `\u0000${codeSpans.length - 1}\u0000`
    })
    html = html.replace(/\*\*([^\n]+?)\*\*/g, "<b>$1</b>")
    html = html.replace(
      /\u0000(\d+)\u0000/g,
      (_match, at: string) => `<code>${codeSpans[Number(at)] ?? ""}</code>`,
    )
    parts.push(html)
    index += 1
  }
  return parts.join("\n")
}

/** Convert Markdown (as models write it) to balanced Telegram HTML. */
export function toTelegramHtml(source: string): string {
  const text = String(source ?? "").replace(/\r\n/g, "\n")
  const parts: string[] = []
  let rest = text

  while (rest.length > 0) {
    const open = rest.indexOf("```")
    if (open === -1) {
      parts.push(prose(rest))
      break
    }
    parts.push(prose(rest.slice(0, open)))

    const body = rest.slice(open + 3)
    const close = body.indexOf("```")
    const raw = close === -1 ? body : body.slice(0, close)
    // Drop an optional language token on the first line.
    const newline = raw.indexOf("\n")
    let language = ""
    let code = raw
    if (newline !== -1) {
      const first = raw.slice(0, newline).trim()
      if (/^[\w+.#-]{1,20}$/.test(first)) {
        language = first
        code = raw.slice(newline + 1)
      } else if (first === "") {
        // A fence opened right at a newline: drop that blank first line.
        code = raw.slice(newline + 1)
      }
    }
    code = code.replace(/\n$/, "")
    const openTag =
      language === ""
        ? "<code>"
        : `<code class="language-${escapeHtml(language)}">`
    parts.push(`<pre>${openTag}${escapeHtml(code)}</code></pre>`)

    rest = close === -1 ? "" : body.slice(close + 3)
  }

  // Belt and braces: if anything above ever emitted an unbalanced tag, strip
  // the tags rather than let Telegram reject the message.
  const html = parts.join("")
  return balanced(html) ? html : escapeHtml(stripTags(html))
}

/** Every opened tag here is closed in the same order; verify anyway. */
function balanced(html: string): boolean {
  const stack: string[] = []
  for (const match of html.matchAll(ALLOWED_TAGS)) {
    const tag = match[0]
    if (tag.startsWith("</")) {
      const name = tag.slice(2, -1).trim().toLowerCase()
      if (stack.pop() !== name) return false
      continue
    }
    if (tag.endsWith("/>")) continue
    const name = tag.slice(1).split(/[\s>]/)[0]?.toLowerCase() ?? ""
    stack.push(name)
  }
  return stack.length === 0
}

function stripTags(html: string): string {
  return html.replace(/<\/?[^>]*>/g, "")
}

/**
 * Markdown → plain text, for the case where Telegram rejects our HTML (too
 * many entities, an unsupported construct). The fallback must cost
 * *formatting*, never readability: sending the raw Markdown shows literal
 * `**` and backticks, which is worse than plain prose.
 */
export function toPlainText(source: string): string {
  return String(source ?? "")
    .replace(/\r\n/g, "\n")
    // Fenced code: keep the body, drop the fence and the language token.
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/```/g, "")
    // Inline code, images, links.
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[([^\]\n]*)\]\((https?:\/\/[^)\s]+)\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1")
    // Emphasis markers (paired only; a lone marker stays as typed).
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/\|\|([^|\n]+)\|\|/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1$2")
    // Block markers: headings, quotes, bullets.
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
}
