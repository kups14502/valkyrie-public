import { workConf } from '../workConfig.js'

// A draft in something Raven tells Brendon (Brendon, 2026-12-11: "i need to see my own signature in the draft, and i
// need drafts organized nicely into their own box"). Raven writes a mail it proposes to send between two lines:
//
//   DRAFT START
//   What: Reply to the client's request
//   To: name@example.com
//   Cc: other@example.com
//   Subject: RE: The request
//   Status: Not sent, waits on your yes
//
//   Hi Name,
//
//   The body, with blank lines between paragraphs.
//   DRAFT END
//
// The header lines come first (any of What, To, Cc, Bcc, From, Subject, Status), then the body. Here the text splits
// into Raven's own words and the drafts, so the mail (notify.ts), the For you DM and the Needs you rows show each draft
// as a bordered card: the headers, the body, then the sign-off and his signature as the send path adds them for that
// work area, so he sees what the recipient gets. A draft with no DRAFT END runs to the end of the text.

/** One header row of a draft card. */
export type DraftHead = { label: string; value: string }
/** One line of the signature as the reader sees it; gap: a small space above it (a new block in the signature). */
export type SigLine = { text: string; bold?: boolean; href?: string; gap?: boolean }
export type DraftCard = {
  heads: DraftHead[]
  /** the body's paragraphs; a single newline inside one is a line break */
  paras: string[]
  /** the sign-off the send path adds when the body does not end in one ('Thank you,'); null: the body has its own */
  closing: string | null
  /** his signature for this area as lines, and as the send path's own HTML; null: no work area, or none set */
  signature: SigLine[] | null
  signatureHtml: string | null
}
export type DraftPart = { kind: 'text'; text: string } | { kind: 'draft'; draft: DraftCard }

const START_RE = /^\s*[-*_=#>\s]*DRAFT START\b[\s:.,-]*(.*?)[\s*_=-]*$/i
const END_RE = /^\s*[-*_=#>\s]*DRAFT END\b/i
const HEAD_RE = /^\s*\**\s*(what|to|cc|bcc|from|subject|status)\s*\**\s*:\s*\**\s*(.+?)\s*$/i
const HEAD_ORDER = ['What', 'To', 'Cc', 'Bcc', 'From', 'Subject', 'Status']

// The send helpers' own rule for a sign-off already in the body (their closing list), so one is never added twice.
const CLOSINGS = /^(thank you|thanks|thanks so much|thanks again|many thanks|thank you so much|best|best regards|regards|kind regards|warm regards|cheers|talk soon|appreciate it|much appreciated|sincerely|all the best|brendon)\s*[,.!]?$/i
const DEFAULT_CLOSING = 'Thank you,'

export const hasDraft = (s: string | null | undefined): boolean => !!s && /DRAFT START/i.test(s)

/** Raven's own words around the drafts, as plain text: what the short limit counts. */
export function proseOf(s: string | null | undefined): string {
  if (!hasDraft(s)) return s ?? ''
  return splitDrafts(s ?? '', null).filter((p): p is { kind: 'text'; text: string } => p.kind === 'text').map((p) => p.text).join('\n\n')
}

/** The signature the send path adds for a work area: its own HTML (work-agents.json), or null. */
export function signatureHtmlFor(area: string | null): string | null {
  if (!area) return null
  const c = workConf()
  const f = c.franchises.find((x) => x.key === area)
  if (!f) return null
  return f.signatureHtml || c.mailOut.signatureHtml || null
}

const decode = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

/** The signature HTML as lines (the app draws them; the mail uses the HTML itself). */
export function signatureLines(html: string): SigLine[] {
  const out: SigLine[] = []
  const blocks = html.replace(/\r?\n/g, '').split(/<p\b[^>]*>/i).filter((b) => b.replace(/<[^>]+>/g, '').trim())
  blocks.forEach((b, bi) => {
    b.split(/<br\s*\/?>|<\/p>/i).forEach((seg, si) => {
      const text = decode(seg.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim()
      if (!text) return
      const href = /<a\b[^>]*href="([^"]+)"/i.exec(seg)?.[1]
      out.push({
        text, ...(/<(b|strong)\b/i.test(seg) ? { bold: true } : {}), ...(href && /^(https:|mailto:)/i.test(href) ? { href: decode(href) } : {}),
        ...(bi > 0 && si === 0 ? { gap: true } : {}),
      })
    })
  })
  return out
}

function card(lines: string[], title: string, area: string | null): DraftCard {
  let i = 0
  while (i < lines.length && !lines[i].trim()) i += 1
  const got = new Map<string, string>()
  for (; i < lines.length; i += 1) {
    const m = HEAD_RE.exec(lines[i])
    if (!m) break
    const k = m[1].toLowerCase()
    got.set(k[0].toUpperCase() + k.slice(1), m[2])
  }
  if (title && !got.has('What')) got.set('What', title)
  const work = !!area && workConf().franchises.some((f) => f.key === area)
  if (work && !got.has('From') && workConf().mailOut.from) got.set('From', workConf().mailOut.from)
  if (!got.has('Status')) got.set('Status', 'Not sent')
  const heads = HEAD_ORDER.filter((k) => got.has(k)).map((k) => ({ label: k, value: got.get(k)! }))
  const body = lines.slice(i).join('\n').replace(/^\s*\n/, '').trimEnd()
  const paras = body.split(/\n[ \t]*\n+/).map((p) => p.split('\n').map((l) => l.trimEnd()).join('\n').trim()).filter(Boolean)
  const last = paras.length ? paras[paras.length - 1].split('\n').map((l) => l.trim()).filter(Boolean).pop() ?? '' : ''
  const sigHtml = work ? signatureHtmlFor(area) : null
  return {
    heads, paras,
    // the sign-off goes with the signature: no signature (not a work area), no added sign-off
    closing: sigHtml && !CLOSINGS.test(last) ? DEFAULT_CLOSING : null,
    signature: sigHtml ? signatureLines(sigHtml) : null,
    signatureHtml: sigHtml,
  }
}

/** The text in order: Raven's words and each draft. A text with no draft is one text part. */
export function splitDrafts(text: string, area: string | null): DraftPart[] {
  const out: DraftPart[] = []
  const lines = text.replace(/\r/g, '').split('\n')
  let prose: string[] = []
  const flush = () => {
    const t = prose.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    if (t) out.push({ kind: 'text', text: t })
    prose = []
  }
  for (let i = 0; i < lines.length; i += 1) {
    const s = START_RE.exec(lines[i])
    if (!s) { prose.push(lines[i]); continue }
    flush()
    const body: string[] = []
    let j = i + 1
    while (j < lines.length && !END_RE.test(lines[j])) body.push(lines[j++])
    out.push({ kind: 'draft', draft: card(body, s[1]?.trim() ?? '', area) })
    i = j
  }
  flush()
  return out
}

/** The parts, only when the text holds a draft (what the app's DM item and Needs you row carry). */
export const draftPartsOf = (text: string | null | undefined, area: string | null): DraftPart[] | undefined =>
  hasDraft(text) ? splitDrafts(text ?? '', area) : undefined

// ------------------------------------------------------------ mail HTML ----
//
// Table-based, inline styles only, and in the subset the send path's Outlook normalizer accepts: known tags with
// name="value" attributes, no blank lines, no <p> inside the card (it turns each <p> into a block and a spacer), and no
// line longer than its limit. Light greys that read in light and dark mode (Outlook's dark mode recolors them).

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const FAMILY = 'font-family:Aptos,Calibri,Helvetica,Arial,sans-serif;'
const FONT = `${FAMILY}font-size:11pt;`
const SPACER = '<div>&nbsp;</div>'
const LINE = '#b9bfc7'

/** His signature for the card: the send path's HTML with each <p> as a block of its own (the normalizer leaves divs be). */
function signatureForMail(html: string): string {
  let first = true
  return html.replace(/\r?\n/g, '').replace(/>\s+</g, '><').replace(/<p\b([^>]*)>([\s\S]*?)<\/p>/gi, (_m, _attrs: string, inner: string) => {
    const gap = first ? '' : '<div style="font-size:10px;line-height:10px">&nbsp;</div>'
    first = false
    return `${gap}<div style="margin:0">${inner.trim()}</div>`
  })
}

export function draftCardMailHtml(d: DraftCard): string {
  const what = d.heads.find((h) => h.label === 'What')?.value
  const rows = d.heads.filter((h) => h.label !== 'What').map((h) =>
    `<tr><td style="padding:2px 14px 2px 0;vertical-align:top;white-space:nowrap;color:#6b7280;${FAMILY}font-size:10pt">${esc(h.label)}</td>`
    + `<td style="padding:2px 0;vertical-align:top;${FAMILY}font-size:10pt">${h.label === 'Status' ? `<b>${esc(h.value)}</b>` : esc(h.value)}</td></tr>`).join('')
  const body = d.paras.map((p) => `<div>${p.split('\n').map(esc).join('<br>')}</div>`).join(SPACER)
  const sign = [
    d.closing ? `${SPACER}<div>${esc(d.closing)}</div>` : '',
    d.signatureHtml ? signatureForMail(d.signatureHtml) : '',
  ].join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;border:1px solid ${LINE}">`
    + `<tr><td style="padding:7px 14px;border-bottom:1px solid ${LINE};background-color:#eef0f3;${FAMILY}font-size:9pt;color:#4b5563">`
    + `<b>DRAFT</b>${what ? `&nbsp;&nbsp;${esc(what)}` : ''}</td></tr>`
    + (rows ? `<tr><td style="padding:8px 14px;border-bottom:1px solid ${LINE}"><table role="presentation" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>` : '')
    + `<tr><td style="padding:12px 14px;${FONT}">${body || '<div>(no body)</div>'}${sign}</td></tr>`
    + '</table>'
}
