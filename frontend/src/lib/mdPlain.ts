// Markdown as clean plain text, for the copy buttons on Raven's lines (screens/Messages.tsx). What lands on the
// clipboard is what he would have typed: no ** or _, no > in front of a quote, no backticks around code, no #
// in front of a heading. A link is its words, with the address after them in brackets only when the words are
// not already the address. Lists keep a "- " or "1. " in front of each item, so a list still reads as one;
// a table's cells are split by tabs, so it pastes into a spreadsheet. Raw HTML is dropped, as the renderer
// (components/Markdown.tsx) drops it.

import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import type { List, ListItem, Nodes, Table } from 'mdast'
import { safeHref } from './safeHref'

const parser = unified().use(remarkParse).use(remarkGfm)

/** The words of a link and its address, the address only when it says more than the words do. */
function linkText(words: string, url: string): string {
  const safe = safeHref(url)
  if (!safe) return words // the renderer shows a link it will not open as plain words
  if (!words.trim()) return url
  const bare = (s: string) => s.trim().toLowerCase().replace(/^mailto:/, '').replace(/^https?:\/\//, '').replace(/\/+$/, '')
  return bare(words) === bare(url) || bare(words) === bare(safe) ? words : `${words} (${url})`
}

function inline(n: Nodes): string {
  switch (n.type) {
    case 'text':
    case 'inlineCode':
      return n.value
    case 'break':
      return '\n'
    case 'html':
      return ''
    case 'link':
      return linkText(n.children.map(inline).join(''), n.url)
    case 'image':
      return linkText(n.alt || '', n.url)
    case 'footnoteReference':
      return `[${n.label ?? n.identifier}]`
    default:
      return 'children' in n ? (n.children as Nodes[]).map(inline).join('') : 'value' in n ? String(n.value) : ''
  }
}

const indent = (s: string, pad: string) => s.split('\n').map((l, i) => (i === 0 || l === '' ? l : pad + l)).join('\n')

function list(n: List): string {
  const start = n.start ?? 1
  const items = n.children.map((item: ListItem, i) => {
    const mark = n.ordered ? `${start + i}. ` : '- '
    const check = item.checked === true ? '[x] ' : item.checked === false ? '[ ] ' : ''
    const body = blocks(item.children, n.spread || item.spread ? '\n\n' : '\n')
    return mark + check + indent(body, ' '.repeat(mark.length))
  })
  return items.join(n.spread ? '\n\n' : '\n')
}

const table = (n: Table) => n.children.map((row) => row.children.map((cell) => cell.children.map(inline).join('').trim()).join('\t')).join('\n')

function block(n: Nodes): string {
  switch (n.type) {
    case 'paragraph':
    case 'heading':
      return n.children.map(inline).join('')
    case 'code':
      return n.value
    case 'blockquote':
      return blocks(n.children)
    case 'list':
      return list(n)
    case 'table':
      return table(n)
    case 'thematicBreak':
    case 'html':
    case 'definition':
    case 'yaml':
      return ''
    case 'footnoteDefinition':
      return `[${n.label ?? n.identifier}] ${blocks(n.children)}`
    default:
      return inline(n)
  }
}

function blocks(children: Nodes[], sep = '\n\n'): string {
  return children.map(block).filter((s) => s !== '').join(sep)
}

/** The Markdown `md` as the plain text a copy button puts on the clipboard. */
export function markdownToPlain(md: string): string {
  return blocks(parser.parse(md).children).replace(/^\n+|\n+$/g, '')
}
