import { createHash } from 'node:crypto'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { thorPost } from './tools/thorfiles.js'
import { RavenToolError } from './tools/util.js'

// Raven's backlog: 35-Raven/Backlog.md in Brendon's vault on thor, what the night shift and the day checks pick jobs
// from (lib/raven/schedule.ts). One section per kind of work (the note's own ## headings, named only there), one
// checkbox line per item:
//
//   - [ ] Sessions page: ended panes linger after a thor restart (added 2026-12-06)
//   - [ ] ... (added 2026-12-06) (started 2026-12-07 1:04 AM ET, vk-0123456789)
//   - [x] ... (added 2026-12-06) (done 2026-12-07: shipped in v0.3.251)
//
// thor's file service only reads and writes the file whole (POST /raven/backlog, project-files raven.mjs), with the
// hash of the text a write was based on, so two writers never lose each other's lines: everything about the lines
// is here. thor off: the list reads odin's nightly vault copy and says so; nothing is written or queued.

export const BACKLOG_NOTE = '35-Raven/Backlog.md'

export type BacklogItem = {
  /** 6 hex digits from the item's own words (markers left out), stable while the words stay */
  id: string
  section: string
  text: string
  state: 'open' | 'started' | 'done'
  /** the started marker's words ("2026-12-07 1:04 AM ET, vk-0123456789") */
  started?: string
  line: number
}

const ITEM_RE = /^(\s*)- \[([ xX])\] (.*)$/
const STARTED_RE = /\s*\(started ([^()]*)\)/
const MARK_RE = /\s*\((?:added|started|done|not done|dropped) [^()]*\)/g

const baseText = (s: string): string => s.replace(MARK_RE, '').trim()
export const itemId = (text: string): string => createHash('sha1').update(baseText(text).toLowerCase()).digest('hex').slice(0, 6)

/** Every item in the note, in order. */
export function parseBacklog(text: string): BacklogItem[] {
  const out: BacklogItem[] = []
  let section = ''
  for (const [i, l] of text.split(/\r?\n/).entries()) {
    const h = /^##\s+(.+?)\s*$/.exec(l)
    if (h) { section = h[1]; continue }
    const m = ITEM_RE.exec(l)
    if (!m || !section) continue
    const body = m[3]
    const started = STARTED_RE.exec(body)?.[1]
    const done = m[2].toLowerCase() === 'x'
    out.push({ id: itemId(body), section, text: baseText(body), state: done ? 'done' : started ? 'started' : 'open', ...(started && !done ? { started } : {}), line: i })
  }
  return out
}

/** The note's sections: its ## headings, in order. */
export function sectionsOf(text: string): string[] {
  return text.split(/\r?\n/).map((l) => /^##\s+(.+?)\s*$/.exec(l)?.[1]).filter((h): h is string => Boolean(h))
}

/** A section by its heading or a word of it ("bug", "visual"); throws with the headings when none or several fit. */
export function pickSection(sections: string[], want: string): string {
  const w = want.trim().toLowerCase().replace(/^#+\s*/, '')
  if (!w) throw new RavenToolError(`name a section: ${sections.join(', ')}`)
  const exact = sections.find((s) => s.toLowerCase() === w)
  if (exact) return exact
  const stem = w.replace(/s$/, '')
  const hits = sections.filter((s) => s.toLowerCase().split(/[^a-z0-9]+/).some((x) => x && (x === w || x.replace(/s$/, '') === stem)))
  if (hits.length === 1) return hits[0]
  throw new RavenToolError(`${hits.length ? `"${want}" fits ${hits.join(' and ')}` : `no section "${want}"`}. Sections: ${sections.join(', ')}`)
}

/** An item by its id or a part of its words that names one item; throws plain words otherwise. */
export function findItem(items: BacklogItem[], ref: string): BacklogItem {
  const r = ref.trim().toLowerCase()
  if (!r) throw new RavenToolError('name the item by its id or a part of its words')
  const byId = items.find((x) => x.id === r)
  if (byId) return byId
  const hits = items.filter((x) => x.text.toLowerCase().includes(r))
  if (hits.length === 1) return hits[0]
  if (!hits.length) throw new RavenToolError(`no backlog item matches "${ref}"`)
  throw new RavenToolError(`"${ref}" matches ${hits.length} items: ${hits.slice(0, 5).map((x) => `${x.id} ${x.text.slice(0, 60)}`).join('; ')}`)
}

/** The line added at the end of its section, after the last item or line there; the section made at the end when missing. */
export function addItem(text: string, section: string, words: string, day: string): string {
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const line = `- [ ] ${oneLine(words)} (added ${day})`
  const all = text.split(/\r?\n/)
  const h = all.findIndex((l) => l.trim() === `## ${section}`)
  if (h < 0) return `${text.replace(/\s+$/, '')}${nl}${nl}## ${section}${nl}${nl}${line}${nl}`
  let end = all.length
  for (let i = h + 1; i < all.length; i++) if (/^#{1,6}\s/.test(all[i])) { end = i; break }
  let last = h
  for (let i = h + 1; i < end; i++) if (all[i].trim()) last = i
  // a heading with nothing under it yet gets a blank line before its first item
  const add = last === h ? ['', line] : [line]
  if (all[last + 1] !== undefined && all[last + 1].trim()) add.push('')
  all.splice(last + 1, 0, ...add)
  return all.join(nl)
}

export type Mark = 'started' | 'done' | 'open' | 'dropped'

/** One item's line changed: started (marker added), done (checked, with the result), open again (marker off, why kept), dropped. */
export function markItem(text: string, item: BacklogItem, mark: Mark, note: string, stamp: { day: string; time: string }): string {
  const nl = text.includes('\r\n') ? '\r\n' : '\n'
  const all = text.split(/\r?\n/)
  const m = ITEM_RE.exec(all[item.line] ?? '')
  if (!m || itemId(m[3]) !== item.id) throw new RavenToolError('the backlog changed under that item; read it again')
  const n = oneLine(note).slice(0, 240)
  const kept = m[3].replace(STARTED_RE, '').trim()
  let line: string
  if (mark === 'started') line = `${m[1]}- [ ] ${kept} (started ${stamp.day} ${stamp.time}${n ? `, ${n}` : ''})`
  else if (mark === 'done') line = `${m[1]}- [x] ${kept} (done ${stamp.day}${n ? `: ${n}` : ''})`
  else if (mark === 'dropped') line = `${m[1]}- [x] ${kept} (dropped ${stamp.day}${n ? `: ${n}` : ''})`
  else line = `${m[1]}- [ ] ${kept}${n ? ` (not done ${stamp.day}: ${n})` : ''}`
  all[item.line] = line
  return all.join(nl)
}

// no line breaks, no markers that would read as this file's own
const oneLine = (s: string): string => s.replace(/\s+/g, ' ').replace(/\((added|started|done|not done|dropped) /gi, '($1: ').trim()

// ---------------------------------------------------------------- io ----

export type BacklogIo = {
  read: () => Promise<{ ok: true; text: string; hash: string } | { ok: false; why: string }>
  write: (text: string, base: string) => Promise<{ ok: true } | { ok: false; why: string; conflict?: boolean }>
  copy: () => Promise<string | null>
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex')

const real: BacklogIo = {
  read: async () => {
    const r = await thorPost<{ text?: unknown; hash?: unknown }>('/raven/backlog', { op: 'read' }, 10_000).catch((e: Error) => ({ ok: false as const, why: e.message }))
    if (!r.ok) return r
    const text = typeof r.body.text === 'string' ? r.body.text : ''
    return { ok: true, text, hash: typeof r.body.hash === 'string' ? r.body.hash : sha(text) }
  },
  write: async (text, base) => {
    try {
      const r = await thorPost<{ ok?: unknown }>('/raven/backlog', { op: 'write', text, base }, 10_000)
      return r.ok ? { ok: true } : r
    } catch (e) {
      const why = (e as Error).message
      return { ok: false, why, conflict: /changed since/.test(why) }
    }
  },
  copy: async () => {
    const dir = process.env.RAVEN_VAULT_DIR || '/home/brendon/vault'
    return fsp.readFile(path.join(dir, ...BACKLOG_NOTE.split('/')), 'utf8').catch(() => null)
  },
}

export const backlogIo: BacklogIo = { ...real }
/** Swap parts (the smoke test); null puts the real ones back. */
export function setBacklogIo(patch: Partial<BacklogIo> | null): void {
  Object.assign(backlogIo, real, patch ?? {})
}

/** The items, live from thor, or from odin's copy with why when thor does not answer. */
export async function readBacklog(): Promise<{ items: BacklogItem[]; source: 'thor' | 'copy'; why?: string }> {
  const r = await backlogIo.read()
  if (r.ok) return { items: parseBacklog(r.text), source: 'thor' }
  const copy = await backlogIo.copy()
  if (copy === null) throw new RavenToolError(`${r.why}, and odin's copy has no ${BACKLOG_NOTE} yet`)
  return { items: parseBacklog(copy), source: 'copy', why: `${r.why}: odin's nightly copy, so today's changes can be missing` }
}

/** A change to the note on thor: read, change, write with the hash it read; one more try when another writer won. */
export async function changeBacklog<T>(fn: (text: string, items: BacklogItem[]) => { text: string; result: T }): Promise<T> {
  for (let tries = 0; tries < 2; tries++) {
    const r = await backlogIo.read()
    if (!r.ok) throw new RavenToolError(`${r.why}, so the backlog was not changed. Nothing is queued.`)
    const { text, result } = fn(r.text, parseBacklog(r.text))
    if (text === r.text) return result
    const w = await backlogIo.write(text, r.hash)
    if (w.ok) return result
    if (!('conflict' in w && w.conflict)) throw new RavenToolError(`${w.why}, so the backlog was not changed. Nothing is queued.`)
  }
  throw new RavenToolError('the backlog kept changing while it was written; try again')
}
