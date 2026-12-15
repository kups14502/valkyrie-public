import { memo, useMemo, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { safeHref } from '../lib/safeHref'
import { AppLink } from './AppLink'
import { markdownToPlain } from '../lib/mdPlain'
import { CopyButton, TapCode, TapCopy } from './CopyButton'

// Markdown renderer for project notes and pinned docs. Components are themed to
// the terminal palette (var(--color-*)) and tuned to be compact, so a note reads
// as structured text (headings, lists, tables, fenced code) instead of one
// collapsed paragraph. Block elements use tight vertical rhythm; the first and
// last child margins are trimmed so the container padding controls the outer
// spacing.
//
// Most of what it renders was written by a Claude session, so it is treated as
// hostile. This origin holds the app token and can open an elevated shell on
// thor: raw HTML is skipped, never parsed (no rehype-raw), a URL survives only
// as http, https, mailto or a same-origin path, and images become links, so a
// note cannot make the browser fetch anything on its own.
//
// A same-origin path is a router link only where the app has a page
// (AppLink, lib/appRoutes.ts linkTarget). A Raven file (![Shop A](/api/raven/files/<id>))
// opens from odin, a picture in the app's viewer; another /api/ address opens
// from odin in a new window; a path with no page is plain text. Every one used
// to be a router link: Raven's three shop photos sent the app to
// /api/raven/files/<id>, the classic header over a black page (2026-12-10).

// Re-exported because the links and files tabs gate their own anchors on the same
// rule the renderer uses, so a URL blocked in a note is blocked everywhere.
// eslint-disable-next-line react-refresh/only-export-components
export { safeHref }

const LINK = 'text-[var(--color-accent)] underline underline-offset-2 break-words hover:opacity-80'

const DIM = 'break-words text-[var(--color-text-dim)]'

/** image: the alt text when the link stands for a Markdown image */
function SafeLink({ href, image, children }: { href: string | undefined; image?: string; children: ReactNode }) {
  const safe = href ? safeHref(href) : null
  if (!safe) return <span className={DIM}>{children}</span>
  return <AppLink safe={safe} className={LINK} none={DIM} image={image}>{children}</AppLink>
}

const components: Components = {
  p: ({ children }) => <p className="my-2 first:mt-0 last:mb-0 leading-relaxed break-words">{children}</p>,
  h1: ({ children }) => <h1 className="mb-2 mt-3 first:mt-0 text-base font-semibold text-[var(--color-text)]">{children}</h1>,
  h2: ({ children }) => <h2 className="mb-2 mt-3 first:mt-0 text-sm font-semibold uppercase tracking-[0.12em] text-[var(--color-text)]">{children}</h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-3 first:mt-0 text-sm font-semibold text-[var(--color-text)]">{children}</h3>,
  ul: ({ children }) => <ul className="my-2 first:mt-0 last:mb-0 list-disc space-y-1 pl-5 marker:text-[var(--color-text-faint)]">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 first:mt-0 last:mb-0 list-decimal space-y-1 pl-5 marker:text-[var(--color-text-faint)]">{children}</ol>,
  li: ({ children }) => <li className="leading-relaxed break-words [&>ul]:my-1 [&>ol]:my-1">{children}</li>,
  a: ({ children, href }) => <SafeLink href={href}>{children}</SafeLink>,
  img: ({ src, alt }) => <SafeLink href={typeof src === 'string' ? src : undefined} image={alt || 'image'}>{alt || 'image'}</SafeLink>,
  strong: ({ children }) => <strong className="font-semibold text-[var(--color-text)]">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  blockquote: ({ children }) => (
    <blockquote className="my-2 border-l-2 border-[var(--color-border-strong)] pl-3 text-[var(--color-text-dim)]">{children}</blockquote>
  ),
  hr: () => <hr className="my-3 border-[var(--color-border)]" />,
  code: ({ className, children }) => {
    // react-markdown gives inline code no language class; fenced blocks carry a
    // `language-*` class and are wrapped by <pre> (handled below).
    const isBlock = /language-/.test(className ?? '') || String(children).includes('\n')
    if (isBlock) {
      return <code className={`${className ?? ''} block font-mono text-[12px] leading-relaxed`}>{children}</code>
    }
    return (
      <code className="rounded border border-[var(--color-border)] bg-[rgba(255,255,255,0.04)] px-1 py-0.5 font-mono text-[12px] text-[var(--color-accent)]">{children}</code>
    )
  },
  pre: ({ children }) => (
    <pre className="my-2 first:mt-0 last:mb-0 overflow-x-auto rounded border border-[var(--color-border)] bg-[rgba(0,0,0,0.35)] p-3">{children}</pre>
  ),
  table: ({ children }) => (
    <div className="my-2 overflow-x-auto">
      <table className="w-full border-collapse text-[12px]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border border-[var(--color-border)] px-2 py-1 text-left font-semibold">{children}</th>,
  td: ({ children }) => <td className="border border-[var(--color-border)] px-2 py-1 align-top">{children}</td>,
}

const PLUGINS = [remarkGfm]
const urlTransform = (u: string) => safeHref(u) ?? ''

type HastNode = { type?: string; value?: unknown; children?: HastNode[]; position?: { start?: { offset?: number }; end?: { offset?: number } } }
const hastText = (n: HastNode | undefined): string =>
  !n ? '' : typeof n.value === 'string' ? n.value : Array.isArray(n.children) ? n.children.map(hastText).join('') : ''

const INLINE_CODE = 'rounded border border-[var(--color-border)] bg-[rgba(255,255,255,0.04)] px-1 py-0.5 font-mono text-[12px] text-[var(--color-accent)]'

/**
 * The tap mode (Raven's words: the thread, the quick sheet, For you): an email address or a phone number copies
 * itself on a tap, with "Copied" over it, the way inline code does. remark-gfm makes a bare address
 * (brendonk+chatgpt@me.com, in plain text, bold, italics or a list) a mailto link; a tap on it opened Mail and
 * copied nothing, so on his phone he could not copy his own login (2026-12-13).
 * Here it copies the address alone, never the ** around it or the period after it. A link he was meant to follow
 * ([words](mailto:...)) stays a link. Code (inline code copies itself already) and the draft cards are untouched.
 */
const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/

/** The address when this link is a bare email (an autolink, `<x@y.z>` or plain), else null. */
function bareEmail(href: string | undefined, node: HastNode | undefined, source: string): string | null {
  if (!href || !/^mailto:/i.test(href)) return null
  const shown = hastText(node).trim()
  if (!EMAIL.test(shown)) return null
  let addr = href.slice(7)
  try { addr = decodeURIComponent(addr) } catch { /* keep it as written */ }
  if (addr.toLowerCase() !== shown.toLowerCase()) return null
  // in the source an autolink is the address itself (or <address>); [words](mailto:...) starts with [
  const from = node?.position?.start?.offset
  if (from !== undefined && source[from] === '[') return null
  return shown
}

// A US phone number as people write it: 732-620-9265, 732.620.9265, (732) 620-9265, +1 732-620-9265. Never part
// of a longer run of digits, letters or dashes (a date, an id, a ticket number).
const PHONE = /(?<![\w+\-.])(?:\+?1[ .-]?)?(?:\(\d{3}\) ?|\d{3}[-.])\d{3}[-.]\d{4}(?![\w-]|\.\d)/g

type HastEl = HastNode & { tagName?: string; properties?: Record<string, unknown> }

/** A rehype pass: every phone number in text outside code, links and pre becomes <span data-tel>. */
function rehypePhones() {
  const walk = (n: HastEl) => {
    if (!Array.isArray(n.children)) return
    if (n.tagName === 'code' || n.tagName === 'pre' || n.tagName === 'a') return
    const out: HastEl[] = []
    for (const c of n.children as HastEl[]) {
      if (c.type !== 'text' || typeof c.value !== 'string') { walk(c); out.push(c); continue }
      const v = c.value
      let at = 0
      for (const m of v.matchAll(PHONE)) {
        const i = m.index ?? 0
        if (i > at) out.push({ type: 'text', value: v.slice(at, i) })
        out.push({ type: 'element', tagName: 'span', properties: { dataTel: m[0] }, children: [{ type: 'text', value: m[0] }] })
        at = i + m[0].length
      }
      if (at === 0) { out.push(c); continue }
      if (at < v.length) out.push({ type: 'text', value: v.slice(at) })
    }
    n.children = out
  }
  return (tree: HastEl) => walk(tree)
}

function tapComponents(base: Components, source: string): Components {
  return {
    ...base,
    a: ({ node, children, href }) => {
      const addr = bareEmail(href, node as HastNode | undefined, source)
      return addr ? <TapCopy text={addr}>{children}</TapCopy> : <SafeLink href={href}>{children}</SafeLink>
    },
    span: ({ node, children }) => {
      const tel = (node as HastEl | undefined)?.properties?.dataTel
      return typeof tel === 'string' ? <TapCopy text={tel}>{children}</TapCopy> : <span>{children}</span>
    },
  }
}

/**
 * The copy mode (Raven's lines): a code block and a quote each get a copy button in their top-right corner,
 * and inline code copies itself on a tap. A code block copies its code exactly; a quote (how Raven shows a
 * mail's body) copies its text with no "> ", paragraphs one blank line apart, made from the quote's own
 * Markdown source.
 */
function copyComponents(source: string): Components {
  return {
    ...components,
    code: ({ className, children }) => {
      const isBlock = /language-/.test(className ?? '') || String(children).includes('\n')
      if (isBlock) return <code className={`${className ?? ''} block font-mono text-[12px] leading-relaxed`}>{children}</code>
      return <TapCode className={INLINE_CODE}>{children}</TapCode>
    },
    pre: ({ node, children }) => (
      <div className="md-block my-2 first:mt-0 last:mb-0">
        <pre className="overflow-x-auto rounded border border-[var(--color-border)] bg-[rgba(0,0,0,0.35)] p-3">{children}</pre>
        <CopyButton label="Copy code" text={() => hastText(node as HastNode | undefined).replace(/\n$/, '')} />
      </div>
    ),
    blockquote: ({ node, children }) => {
      const pos = (node as HastNode | undefined)?.position
      const from = pos?.start?.offset
      const to = pos?.end?.offset
      return (
        <div className="md-block my-2 first:mt-0 last:mb-0">
          <blockquote className="border-l-2 border-[var(--color-border-strong)] pl-3 text-[var(--color-text-dim)]">{children}</blockquote>
          <CopyButton
            label="Copy quote"
            text={() => (from !== undefined && to !== undefined ? markdownToPlain(source.slice(from, to)) : hastText(node as HastNode | undefined).trim())}
          />
        </div>
      )
    },
  }
}

const TAP_PLUGINS = [rehypePhones]

/**
 * copy: Raven's lines in the thread (copy buttons, and tap). tap: an email address or a phone number copies itself
 * on a tap (Raven's words anywhere).
 */
function MarkdownImpl({ children, className, copy = false, tap = false }: { children: string; className?: string; copy?: boolean; tap?: boolean }) {
  const taps = copy || tap
  const comps = useMemo(() => {
    const base = copy ? copyComponents(children) : components
    return taps ? tapComponents(base, children) : base
  }, [copy, taps, children])
  return (
    <div className={`text-sm text-[var(--color-text)]${className ? ` ${className}` : ''}`}>
      <ReactMarkdown remarkPlugins={PLUGINS} rehypePlugins={taps ? TAP_PLUGINS : undefined} components={comps} skipHtml urlTransform={urlTransform}>
        {children}
      </ReactMarkdown>
    </div>
  )
}

export const Markdown = memo(MarkdownImpl)
