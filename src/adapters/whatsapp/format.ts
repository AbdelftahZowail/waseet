/**
 * WhatsApp text formatting — markdown → WhatsApp's limited markup.
 *
 * Ported from Hermes' `WhatsAppBehaviorMixin.format_message` (gateway/platforms/
 * whatsapp_common.py): `**bold**` → `*bold*`, `*italic*` → `_italic_`,
 * `~~strike~~` → `~strike~`, headings → bold lines, links → `text (url)`;
 * fenced and inline code are stashed so their contents are never rewritten.
 * Zero-width characters and exotic spaces are stripped because WhatsApp renders
 * them as mojibake.
 */

const INVISIBLE_RE = /[\u200b\u2060\u2063\ufeff]/g
const ODD_SPACE_RE = /[\u00a0\u1680\u180e\u2000-\u200a\u202f\u205f\u3000]/g

/** Remove characters WhatsApp renders as garbage; keep emoji joiners intact. */
export function sanitizeOutbound(text: string): string {
  if (text === "") return text
  return text.replace(ODD_SPACE_RE, " ").replace(INVISIBLE_RE, "")
}

function headerToBold(_match: string, inner: string): string {
  let text = inner.trim()
  while (text.length > 1 && text.startsWith("*") && text.endsWith("*")) {
    text = text.slice(1, -1).trim()
  }
  return `*${text}*`
}

/** Convert model markdown into WhatsApp markup. */
export function formatWhatsAppMarkdown(content: string): string {
  if (content === "") return content
  let result = sanitizeOutbound(content)

  const fences: string[] = []
  result = result.replace(/```[\s\S]*?```/g, (match) => {
    const token = `\u0000FENCE${fences.length}\u0000`
    fences.push(match)
    return token
  })
  const codes: string[] = []
  result = result.replace(/`[^`\n]+`/g, (match) => {
    const token = `\u0000CODE${codes.length}\u0000`
    codes.push(match)
    return token
  })

  // Italic *text* → _text_ BEFORE bold so **bold** never becomes italic.
  // Lookarounds skip list bullets and bold delimiters.
  result = result.replace(/(?<!\*)\*(?!\s|\*)([^*\n]*?\S[^*\n]*?)\*(?!\*)/g, "_$1_")
  result = result.replace(/\*\*(.+?)\*\*/g, "*$1*")
  result = result.replace(/__(.+?)__/g, "*$1*")
  result = result.replace(/~~(.+?)~~/g, "~$1~")
  result = result.replace(/^#{1,6}\s+(.+)$/gm, headerToBold)
  result = result.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")

  for (const [tag, saved] of [
    ["FENCE", fences],
    ["CODE", codes],
  ] as const) {
    saved.forEach((original, index) => {
      result = result.replace(`\u0000${tag}${index}\u0000`, () => original)
    })
  }
  return result
}
