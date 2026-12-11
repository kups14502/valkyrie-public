import { openDb } from '../db.js'
// first, so agents.sqlite is opened with its schema before this file adds a table to it
import {
  AgentError, bump, currentSeq, getAgent, getMessage, listAgents, listTracked, nowIso, pendingProposals, proposalCards, trackerCounts, type Proposal,
} from '../agentsStore.js'
import { workConf } from '../workConfig.js'
import { draftPartsOf, type DraftPart } from './draftBox.js'
import { RAVEN_CHANNEL, RAVEN_NEED_KINDS, type RavenNeedKind, type RavenNeedSource } from './types.js'

// Needs you: what waits on Brendon, one list beside Raven's thread (the Raven
// tab's right column on a wide screen, a sheet on the phone). Brendon,
// 2026-12-02: "we need a way to track things that need a response or need my
// eyes better."
//
// Two kinds of rows:
//   Raven's own   added with its needs_* tools (lib/raven/tools/needs.ts) when it asks him for a "send it", a yes or
//                 no or a purchase answer, or a client confirms a time; raven_needs below.
//   automatic     read live from what Valkyrie already keeps, never copied: each proposal waiting on him, what each
//                 feature puts up (featureTypes.ts `raven.needs`), and the tickets that need him, one row per work area.
// A check marks a row done: Raven's own is closed, an automatic one is put away until its source changes (a count
// row comes back when the count grows). Done rows stay 7 days for the app's Done toggle.

const db = openDb('agents', '')
db.exec(`
  CREATE TABLE IF NOT EXISTS raven_needs (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    key       TEXT,
    title     TEXT NOT NULL,
    detail    TEXT NOT NULL DEFAULT '',
    area      TEXT NOT NULL,
    kind      TEXT NOT NULL,
    due       TEXT,
    ref       TEXT,
    count     INTEGER,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL,
    doneAt    TEXT,
    doneBy    TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS ux_raven_needs_key ON raven_needs (key) WHERE key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS ix_raven_needs_done ON raven_needs (doneAt);
`)

/** key: NULL for Raven's own; an automatic row's key once he checked it off. */
type Row = {
  id: number; key: string | null; title: string; detail: string; area: string; kind: RavenNeedKind; due: string | null; ref: string | null
  count: number | null; createdAt: string; updatedAt: string; doneAt: string | null; doneBy: string | null
}

export const NEED_TITLE_MAX = 160
/** A row's whole detail, a whole mail draft between DRAFT START and DRAFT END lines included (draftBox.ts) */
export const NEED_DETAIL_MAX = 4000
/** Raven's own words in a detail, outside any draft */
export const NEED_PROSE_MAX = 1000
const OPEN_MAX = 200
const KEEP_DONE_MS = 7 * 86_400_000
const TICKETS_LISTED = 15

/** A refusal the caller reads as it is (the tools' isError text, the route's 400). */
export class NeedsError extends AgentError {}

// ------------------------------------------------------------ time ----

const NY_WALL = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** An instant as New York wall time, 'YYYY-MM-DDTHH:mm'. */
export function nyWall(ms = Date.now()): string {
  const p = Object.fromEntries(NY_WALL.formatToParts(ms).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

const DUE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?$/
/** 'YYYY-MM-DD' or 'YYYY-MM-DDTHH:mm' that is a real date and time. */
export function validDue(s: string): boolean {
  if (!DUE_RE.test(s)) return false
  const ms = Date.parse(`${s.length === 10 ? `${s}T00:00` : s}:00Z`)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, s.length) === s
}

export type DueState = 'overdue' | 'today' | 'later'

/** Past (a date before today, a time before now), today, or later, all in New York. */
export function dueState(due: string, now = Date.now()): DueState {
  const wall = nyWall(now)
  const today = wall.slice(0, 10)
  if (due.length === 10 ? due < today : due < wall) return 'overdue'
  return due.slice(0, 10) === today ? 'today' : 'later'
}

// ------------------------------------------------------------ areas ----

const AREA_WORD: Record<string, string> = { personal: 'Personal', server: 'Odin' }

/** The areas a row can name: each work area, personal, the server, and any other area an agent works in. */
export function needAreas(): { key: string; label: string }[] {
  const out = new Map<string, string>()
  for (const f of workConf().franchises) out.set(f.key, f.label)
  out.set('personal', AREA_WORD.personal)
  out.set('server', AREA_WORD.server)
  for (const a of listAgents()) if (!out.has(a.area) && a.area !== 'team') out.set(a.area, areaLabel(a.area))
  return [...out].map(([key, label]) => ({ key, label }))
}

/** "Personal", a work area's own short name, "Odin", or the key capitalized. */
export function areaLabel(area: string): string {
  const f = workConf().franchises.find((x) => x.key === area)
  if (f) return f.label
  return AREA_WORD[area] ?? (area ? area.charAt(0).toUpperCase() + area.slice(1) : 'Personal')
}

/** An area by its key or its label, any case ("Thor" is the app's name for personal). */
export function parseArea(v: string): string {
  const s = v.trim().toLowerCase()
  if (s === 'thor') return 'personal'
  const hit = needAreas().find((a) => a.key.toLowerCase() === s || a.label.toLowerCase() === s)
  if (!hit) throw new NeedsError(400, `no area "${v}": one of ${needAreas().map((a) => a.key).join(', ')}`)
  return hit.key
}

// ------------------------------------------------------------ refs ----

const PATH_RE = /^\/m\/[A-Za-z0-9\-._~/?=&%+:,]*$/
const URL_RE = /^https:\/\/[^\s<>"]+$/

/** What a ref points at, stored as '#123' (a thread message), '/m/...' (an app path) or 'https://...'. */
export function parseRef(v: string | number): string {
  const s = String(v).trim()
  const msg = /^(?:#|message\s*#?\s*)?(\d{1,12})$/i.exec(s)
  if (msg) {
    const id = Number(msg[1])
    const m = getMessage(id)
    if (!m || m.channelId !== RAVEN_CHANNEL) throw new NeedsError(400, `no message #${id} in your thread`)
    return `#${id}`
  }
  // a document's link (/m/open?path=, thor_file_link) carries a whole thor path, %-encoded
  if (PATH_RE.test(s) && (s.length <= 300 || (s.startsWith('/m/open?path=') && s.length <= 1000))) return s
  if (URL_RE.test(s) && s.length <= 1000) return s
  throw new NeedsError(400, 'ref is a thread message number (#123), an app path (/m/...) or an https:// link')
}

/** Where a tap goes: an app path or an https link. */
export const openOf = (ref: string | null): string | null => {
  if (!ref) return null
  const m = /^#(\d+)$/.exec(ref)
  return m ? `/m/raven?msg=${m[1]}` : ref
}

/** The waiting proposal a thread message carries (its card), if any. */
function proposalOn(msgId: number): number | null {
  const m = getMessage(msgId)
  if (!m) return null
  const ids = [...(m.proposalId ? [m.proposalId] : []), ...(m.meta.relay?.proposalIds ?? [])]
  const pending = new Set(pendingProposals().map((p) => p.id))
  return ids.find((id) => pending.has(id)) ?? null
}

// ------------------------------------------------------------- rows ----

const clean = (s: unknown, max: number): string => (typeof s === 'string' ? s : '').replace(/[\u0000-\u001f]+/g, ' ').replace(/—/g, ',').replace(/\s+/g, ' ').trim().slice(0, max)
const cleanDetail = (s: unknown): string => (typeof s === 'string' ? s : '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f]+/g, ' ').replace(/—/g, ',').trim().slice(0, NEED_DETAIL_MAX)
const same = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

function prune(): void {
  db.prepare('DELETE FROM raven_needs WHERE doneAt IS NOT NULL AND doneAt < ?').run(new Date(Date.now() - KEEP_DONE_MS).toISOString())
}

const getRow = (id: number) => db.prepare('SELECT * FROM raven_needs WHERE id = ? AND key IS NULL').get(id) as Row | undefined
const openOwn = () => db.prepare('SELECT * FROM raven_needs WHERE key IS NULL AND doneAt IS NULL ORDER BY id').all() as Row[]

function needKind(v: unknown): RavenNeedKind {
  if (typeof v === 'string' && (RAVEN_NEED_KINDS as readonly string[]).includes(v)) return v as RavenNeedKind
  throw new NeedsError(400, `kind is one of ${RAVEN_NEED_KINDS.join(', ')}`)
}

function needDue(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null
  const s = String(v).trim()
  if (!validDue(s)) throw new NeedsError(400, 'due is New York time: YYYY-MM-DD or YYYY-MM-DDTHH:mm')
  return s
}

export type NeedInput = { title: string; detail?: string | null; area: string; kind: string; due?: string | null; ref?: string | number | null }

export type AddResult =
  | { added: true; id: number }
  | { added: false; id: number; why: 'open' }
  | { added: false; key: string; why: 'proposal' }

/**
 * Raven's own row. One already open with the same title in the same area answers instead of a second one; a ref to a
 * message whose proposal card still waits is listed by that card already.
 */
export function addNeed(p: NeedInput): AddResult {
  prune()
  const title = clean(p.title, NEED_TITLE_MAX)
  if (title.length < 3) throw new NeedsError(400, 'title is one short plain line')
  const area = parseArea(p.area)
  const kind = needKind(p.kind)
  const due = needDue(p.due)
  const ref = p.ref === null || p.ref === undefined || p.ref === '' ? null : parseRef(p.ref)
  const msg = ref ? /^#(\d+)$/.exec(ref) : null
  const prop = msg ? proposalOn(Number(msg[1])) : null
  if (prop) return { added: false, key: `prop:${prop}`, why: 'proposal' }
  const open = openOwn()
  const dup = open.find((r) => r.area === area && same(r.title) === same(title))
  if (dup) return { added: false, id: dup.id, why: 'open' }
  if (open.length >= OPEN_MAX) throw new NeedsError(400, `${OPEN_MAX} of your items are open: mark some done first`)
  const at = nowIso()
  const r = db.prepare(`INSERT INTO raven_needs (key, title, detail, area, kind, due, ref, createdAt, updatedAt)
    VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?)`).run(title, cleanDetail(p.detail), area, kind, due, ref, at, at)
  bump()
  return { added: true, id: Number(r.lastInsertRowid) }
}

/** Any field of one of Raven's rows; null or '' clears detail, due and ref. */
export function updateNeed(id: number, p: Partial<NeedInput>): Row {
  const r = getRow(id)
  if (!r) throw new NeedsError(404, `no item ${id} of yours (needs_list shows them)`)
  const next = { ...r }
  if (p.title !== undefined) {
    next.title = clean(p.title, NEED_TITLE_MAX)
    if (next.title.length < 3) throw new NeedsError(400, 'title is one short plain line')
  }
  if (p.detail !== undefined) next.detail = cleanDetail(p.detail ?? '')
  if (p.area !== undefined) next.area = parseArea(p.area)
  if (p.kind !== undefined) next.kind = needKind(p.kind)
  if (p.due !== undefined) next.due = needDue(p.due)
  if (p.ref !== undefined) next.ref = p.ref === null || p.ref === '' ? null : parseRef(p.ref)
  if (!r.doneAt && openOwn().some((o) => o.id !== id && o.area === next.area && same(o.title) === same(next.title))) {
    throw new NeedsError(400, 'another open item has that title in that area')
  }
  db.prepare('UPDATE raven_needs SET title = ?, detail = ?, area = ?, kind = ?, due = ?, ref = ?, updatedAt = ? WHERE id = ?')
    .run(next.title, next.detail, next.area, next.kind, next.due, next.ref, nowIso(), id)
  bump()
  return getRow(id)!
}

/** One of Raven's rows done (by 'raven' or 'brendon'); false when it was done already. */
export function needDone(id: number, by: string): boolean {
  const r = getRow(id)
  if (!r) throw new NeedsError(404, `no item ${id} of yours (needs_list shows them)`)
  if (r.doneAt) return false
  db.prepare('UPDATE raven_needs SET doneAt = ?, doneBy = ?, updatedAt = ? WHERE id = ?').run(nowIso(), by, nowIso(), id)
  bump()
  return true
}

export const getNeed = (id: number): Row | null => getRow(id) ?? null

// --------------------------------------------------- automatic rows ----

type Feed = { id: string; needs: () => RavenNeedSource[] }
let feeds: Feed[] = []

/** The features' own rows (featureTypes.ts `raven.needs`), handed over once by index.ts. */
export function setNeedFeeds(list: Feed[]): void {
  feeds = list
}

type Auto = RavenNeedSource & { tickets?: TicketLine[] }
export type TicketLine = { number: string; title: string; status: string; url: string }

const KIND_OF_PROPOSAL = (p: Proposal): RavenNeedKind => (p.kind === 'mail_reply' ? 'reply' : 'approve')

// The badge asks on every change and every 30 s from each device: rows read in the last few seconds with no change
// since (the same change count) answer again. A feature's data changes without one, so they never answer for long.
const REUSE_MS = 5_000
let lastRead: { seq: number; at: number; rows: Auto[] } | null = null

/** Every automatic row now, unfiltered: waiting proposals, the features' rows, tickets that need him per work area. */
function autoRows(fresh = false): Auto[] {
  const seq = currentSeq()
  if (!fresh && lastRead && lastRead.seq === seq && Date.now() - lastRead.at < REUSE_MS) return lastRead.rows
  const rows = readAutoRows()
  lastRead = { seq, at: Date.now(), rows }
  return rows
}

function readAutoRows(): Auto[] {
  const out: Auto[] = []
  try {
    const pending = pendingProposals()
    const cards = proposalCards(RAVEN_CHANNEL, pending.map((p) => p.id))
    const areas = new Map<string, string>()
    for (const p of pending) {
      if (!areas.has(p.agentId)) areas.set(p.agentId, getAgent(p.agentId)?.area ?? 'personal')
      const card = cards.get(p.id)
      out.push({
        key: `prop:${p.id}`, title: clean(p.title, NEED_TITLE_MAX) || `Proposal #${p.id}`, area: areas.get(p.agentId)!, kind: KIND_OF_PROPOSAL(p),
        at: p.createdAt, open: card ? `/m/raven?msg=${card}&prop=${p.id}` : null,
      })
    }
  } catch (e) {
    console.error('[raven-needs] proposals:', (e as Error).message)
  }
  for (const f of feeds) {
    try {
      for (const r of f.needs()) {
        if (!r?.key || !r.title) continue
        out.push({
          ...r, key: `${f.id}:${r.key}`, title: clean(r.title, NEED_TITLE_MAX), detail: r.detail ? cleanDetail(r.detail) : undefined,
          kind: (RAVEN_NEED_KINDS as readonly string[]).includes(r.kind) ? r.kind : 'look',
          due: r.due && validDue(r.due) ? r.due : null,
          open: r.open && (PATH_RE.test(r.open) || URL_RE.test(r.open)) ? r.open : null,
        })
      }
    } catch (e) {
      console.error(`[raven-needs] ${f.id}:`, (e as Error).message)
    }
  }
  try {
    for (const f of workConf().franchises) {
      // an area whose triage agent he switched off is left alone, as its proposals are
      if (getAgent(f.agent.id)?.enabled === false) continue
      const n = trackerCounts(f.key).needsBrendon
      if (!n) continue
      const list = listTracked(f.key, { open: true, needsBrendon: true, limit: TICKETS_LISTED })
      out.push({
        key: `tickets:${f.key}`, title: `${n} ticket${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you`, area: f.key, kind: 'look', count: n, open: null,
        tickets: list.map((t) => ({ number: t.number, title: clean(t.title, 200), status: t.status, url: t.url })),
      })
    }
  } catch (e) {
    console.error('[raven-needs] tickets:', (e as Error).message)
  }
  return out
}

// ------------------------------------------------------------- view ----

export type NeedView = {
  /** 'r:<id>' for Raven's own, the source's key for an automatic one ('prop:12', 'tickets:<area>', '<feature>:<key>') */
  key: string
  source: 'raven' | 'auto'
  /** Raven's own: its id for the needs_* tools */
  id?: number
  title: string
  detail?: string
  area: string
  areaLabel: string
  kind: RavenNeedKind
  /** when it began to wait (ISO), when known */
  at: string | null
  /** New York wall time */
  due: string | null
  dueState?: DueState
  /** an app path or an https link; null: nothing to open (the tickets row lists its tickets) */
  open: string | null
  count?: number
  tickets?: TicketLine[]
  doneAt?: string
  doneBy?: string
  /** the detail as Raven's words and draft cards (draftBox.ts), only when it holds a draft */
  parts?: DraftPart[]
}

/** The draft cards of a detail that holds one. */
const partsOf = (detail: string | null | undefined, area: string) => {
  const parts = draftPartsOf(detail, area)
  return parts ? { parts } : {}
}

const ownView = (r: Row, now: number): NeedView => ({
  key: `r:${r.id}`, source: 'raven', id: r.id, title: r.title, ...(r.detail ? { detail: r.detail } : {}), area: r.area, areaLabel: areaLabel(r.area),
  kind: r.kind, at: r.createdAt, due: r.due, ...(r.due ? { dueState: dueState(r.due, now) } : {}), open: openOf(r.ref),
  ...(r.doneAt ? { doneAt: r.doneAt, doneBy: r.doneBy ?? undefined } : {}), ...partsOf(r.detail, r.area),
})

const autoView = (a: Auto, now: number): NeedView => ({
  key: a.key, source: 'auto', title: a.title, ...(a.detail ? { detail: a.detail } : {}), area: a.area, areaLabel: areaLabel(a.area), kind: a.kind,
  at: a.at ?? null, due: a.due ?? null, ...(a.due ? { dueState: dueState(a.due, now) } : {}), open: a.open ?? null,
  ...(a.count !== undefined ? { count: a.count } : {}), ...(a.tickets ? { tickets: a.tickets } : {}), ...partsOf(a.detail, a.area),
})

const putAway = (r: Row, now: number): NeedView => ({
  key: r.key!, source: 'auto', title: r.title, ...(r.detail ? { detail: r.detail } : {}), area: r.area, areaLabel: areaLabel(r.area), kind: r.kind,
  at: r.createdAt, due: r.due, open: openOf(r.ref), ...(r.count !== null ? { count: r.count } : {}),
  doneAt: r.doneAt ?? undefined, doneBy: r.doneBy ?? undefined, ...(r.due ? { dueState: dueState(r.due, now) } : {}), ...partsOf(r.detail, r.area),
})

/**
 * The order: overdue or due today first (overdue first, then by the time), then a client waiting on a reply, then a
 * yes or no (decisions and approvals), then the rest (things to look at, appointments later on). Within each, the
 * soonest due first, then the longest waiting.
 */
export function needRank(n: Pick<NeedView, 'kind' | 'due'>, now = Date.now()): number {
  if (n.due && dueState(n.due, now) !== 'later') return 0
  if (n.kind === 'reply') return 1
  if (n.kind === 'decision' || n.kind === 'approve') return 2
  return 3
}

export function sortNeeds(list: NeedView[], now = Date.now()): NeedView[] {
  const due = (n: NeedView) => n.due ?? '￿'
  return [...list].sort((a, b) => needRank(a, now) - needRank(b, now)
    || due(a).localeCompare(due(b))
    || (a.at ?? '￿').localeCompare(b.at ?? '￿')
    || a.title.localeCompare(b.title))
}

/** What waits on him now, in order, and what was done in the last 7 days, newest first. */
export function needsView(now = Date.now()): { items: NeedView[]; done: NeedView[]; count: number } {
  prune()
  const away = new Map((db.prepare('SELECT * FROM raven_needs WHERE key IS NOT NULL').all() as Row[]).map((r) => [r.key!, r]))
  const autos = autoRows()
  // a row he put away stays away while its count is no bigger than it was (a count row comes back when it grows)
  const shown = autos.filter((a) => {
    const r = away.get(a.key)
    return !r || (a.count !== undefined && r.count !== null && a.count > r.count)
  })
  const shownKeys = new Set(shown.map((a) => a.key))
  const items = sortNeeds([...openOwn().map((r) => ownView(r, now)), ...shown.map((a) => autoView(a, now))], now)
  const doneOwn = db.prepare('SELECT * FROM raven_needs WHERE key IS NULL AND doneAt IS NOT NULL').all() as Row[]
  const done = [...doneOwn.map((r) => ownView(r, now)), ...[...away.values()].filter((r) => !shownKeys.has(r.key!)).map((r) => putAway(r, now))]
    .sort((a, b) => (b.doneAt ?? '').localeCompare(a.doneAt ?? ''))
    .slice(0, 100)
  return { items, done, count: items.length }
}

/** How many rows wait on him (the Raven tab's badge). Never throws. */
export function needsCount(): number {
  try {
    return needsView().count
  } catch (e) {
    console.error('[raven-needs] count:', (e as Error).message)
    return 0
  }
}

/** His check in the app: Raven's own row done, or an automatic row put away (as it stands now). */
export function checkNeed(key: string, by = 'brendon'): NeedView {
  const own = /^r:(\d+)$/.exec(key)
  if (own) {
    needDone(Number(own[1]), by)
    return ownView(getRow(Number(own[1]))!, Date.now())
  }
  const a = autoRows(true).find((x) => x.key === key)
  if (!a) throw new NeedsError(404, 'that is no longer waiting')
  const at = nowIso()
  db.prepare(`INSERT INTO raven_needs (key, title, detail, area, kind, due, ref, count, createdAt, updatedAt, doneAt, doneBy)
    VALUES (@key, @title, @detail, @area, @kind, @due, @ref, @count, @createdAt, @at, @at, @by)
    ON CONFLICT(key) WHERE key IS NOT NULL DO UPDATE SET title = excluded.title, detail = excluded.detail, area = excluded.area, kind = excluded.kind,
      due = excluded.due, ref = excluded.ref, count = excluded.count, createdAt = excluded.createdAt, updatedAt = excluded.updatedAt,
      doneAt = excluded.doneAt, doneBy = excluded.doneBy`)
    .run({
      key, title: a.title, detail: a.detail ?? '', area: a.area, kind: a.kind, due: a.due ?? null, ref: a.open ?? null,
      count: a.count ?? null, createdAt: a.at ?? at, at, by,
    })
  bump()
  return putAway(db.prepare('SELECT * FROM raven_needs WHERE key = ?').get(key) as Row, Date.now())
}

/** Back on the list: Raven's own row open again, or an automatic row he put away shown again while it still waits. */
export function reopenNeed(key: string): void {
  const own = /^r:(\d+)$/.exec(key)
  if (own) {
    const r = getRow(Number(own[1]))
    if (!r) throw new NeedsError(404, 'no such item')
    if (!r.doneAt) return
    if (openOwn().some((o) => o.area === r.area && same(o.title) === same(r.title))) throw new NeedsError(400, 'the same item is open already')
    db.prepare('UPDATE raven_needs SET doneAt = NULL, doneBy = NULL, updatedAt = ? WHERE id = ?').run(nowIso(), r.id)
  } else {
    db.prepare('DELETE FROM raven_needs WHERE key = ?').run(key)
  }
  bump()
}

/** Plain lines for Raven's prompt: how many rows wait, and its own open ones by id. '' when nothing waits. */
export function needsPromptLines(fmtDue: (due: string) => string, max = 15): string {
  const { items } = needsView()
  if (!items.length) return 'Needs you: nothing waits on Brendon.'
  const mine = items.filter((i) => i.source === 'raven')
  const lines = [`Needs you: ${items.length} open (${mine.length} of them yours, the rest listed by themselves: proposal cards, feature asks, tickets).`]
  for (const i of mine.slice(0, max)) {
    lines.push(`- id ${i.id}: ${i.title} (${i.areaLabel}, ${i.kind}${i.due ? `, due ${fmtDue(i.due)}${i.dueState === 'overdue' ? ', overdue' : ''}` : ''})`)
  }
  if (mine.length > max) lines.push(`- and ${mine.length - max} more: needs_list`)
  return lines.join('\n')
}
