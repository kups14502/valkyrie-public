import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

// The ChatGPT subscription (the one Codex CLI signs in with), shown beside the
// Claude accounts on the AI usage cards. Shown only: it is never in aiClients,
// so the Claude account switcher, its rotation and the alerts never see it.
//
// Read on odin, like the Claude subscriptions (2026-12-15: the card went stale
// whenever mimir was off the home network). odin keeps a copy of the Codex
// sign-in in CHATGPT_CODEX_HOME (default ~/.codex-accounts/chatgpt/auth.json,
// beside ~/.claude-accounts, mode 600) and asks the ChatGPT backend for the
// subscription's usage itself, at most every 5 minutes: the request Codex's
// /status makes, no API key, no paid credits.
//
// odin never refreshes that sign-in. The copy is thor's ~/.codex-plus one, and
// a refresh rotates the refresh token, so the next refresh on thor would post a
// spent token and the whole sign-in would be revoked. Thor's Codex refreshes it
// on its own runs; an hourly odin user timer copies the newer token over,
// read-only over SFTP.
//
// Fallback: the old host bridge. A Windows host that holds a Codex sign-in
// (mimir, Publish-CodexUsage.ps1) writes bifrost/codex-usage/<host>.json. Those
// files are written by another machine, so every field is re-validated. The
// newest good reading of all of them wins, and a missing, old or failed reading
// comes back as a named state, never as zeros.

const USAGE_DIR = process.env.CODEX_USAGE_DIR || '/home/brendon/bifrost/codex-usage'
const CODEX_HOME = process.env.CHATGPT_CODEX_HOME || path.join(homedir(), '.codex-accounts', 'chatgpt')
const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
/** odin's own reading is taken at most this often (the Claude cards' cache is 5 minutes too) */
const OWN_TTL_MS = 5 * 60_000

// The publisher runs every 5 minutes; past this the reading is no longer live.
export const CHATGPT_STALE_MS = 20 * 60_000
const MAX_BYTES = 64 * 1024

export type ChatGPTState = 'ok' | 'stale' | 'expired' | 'signed_out' | 'missing'

export type ChatGPTUsage = {
  id: 'chatgpt'
  kind: 'chatgpt'
  label: string
  /** "Plus", "Pro"; null before the first good reading */
  plan: string | null
  email: string | null
  state: ChatGPTState
  /** what is wrong, in words, when state is not ok */
  note: string | null
  /** null when there are no numbers to show (never signed in, expired, nothing read yet) */
  quota: {
    sessionPct: number | null
    weeklyPct: number | null
    sessionResetsAt: string | null
    weeklyResetsAt: string | null
    /** true when the reading has a weekly window but no 5-hour one: the plan (Prolite, for one) has no 5-hour limit,
     *  so the card says so instead of a blank percent */
    sessionNone: boolean
  } | null
  limitReached: boolean
  /** when the numbers shown were read */
  readAt: string | null
  /** when the host last tried */
  checkedAt: string | null
  host: string | null
}

type Win = { pct: number; resetsAt: string | null }
type Doc = {
  host: string
  ts: number
  state: 'ok' | 'error' | 'expired' | 'signed_out'
  why: string | null
  plan: string | null
  email: string | null
  limitReached: boolean
  five: Win | null
  week: Win | null
  lastOkAt: number | null
}

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : null)
const time = (v: unknown): number | null => {
  const t = typeof v === 'string' ? Date.parse(v) : NaN
  return Number.isFinite(t) ? t : null
}
const win = (v: unknown): Win | null => {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const pct = typeof o.pct === 'number' && Number.isFinite(o.pct) ? Math.max(0, Math.min(100, o.pct)) : null
  if (pct === null) return null
  const at = time(o.resetsAt)
  return { pct, resetsAt: at === null ? null : new Date(at).toISOString() }
}

/** One host's file, validated; null when it is not a usable document. */
export function parseDoc(raw: string): Doc | null {
  let j: Record<string, unknown>
  try { j = JSON.parse(raw.replace(/^﻿/, '')) } catch { return null }
  if (!j || typeof j !== 'object' || j.v !== 1) return null
  const ts = time(j.ts)
  const host = str(j.host, 40)
  if (ts === null || !host) return null
  const state = j.state === 'ok' || j.state === 'expired' || j.state === 'signed_out' ? j.state : 'error'
  return {
    host,
    ts,
    state,
    why: str(j.why, 240),
    plan: str(j.plan, 40),
    email: str(j.email),
    limitReached: j.limitReached === true,
    five: win(j.five),
    week: win(j.week),
    lastOkAt: time(j.lastOkAt),
  }
}

/** ChatGPT's own plan ids whose name on the card is not the id capitalized: "prolite" is the $100 a month Pro plan,
 *  sold as Pro 100, so the card never says "Prolite" */
const PLAN_NAMES: Record<string, string> = { prolite: 'Pro 100' }
/** "plus" -> "Plus", "prolite" -> "Pro 100" */
export const planName = (p: string | null): string | null =>
  (p ? PLAN_NAMES[p.toLowerCase()] ?? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : null)

function ago(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000))
  if (m < 60) return `${m} min`
  const h = Math.round(m / 60)
  if (h < 48) return `${h} h`
  return `${Math.round(h / 24)} days`
}

/** The card's view of the newest document; `now` is a parameter for tests. */
export function toUsage(docs: Doc[], now = Date.now()): ChatGPTUsage {
  const base = { id: 'chatgpt' as const, kind: 'chatgpt' as const, label: 'ChatGPT' }
  if (!docs.length) {
    return { ...base, plan: null, email: null, state: 'missing', note: 'No reading yet from the Codex sign-in', quota: null, limitReached: false, readAt: null, checkedAt: null, host: null }
  }
  // The host with the newest good numbers; failing that, the newest attempt.
  const d = [...docs].sort((a, b) => (b.lastOkAt ?? 0) - (a.lastOkAt ?? 0) || b.ts - a.ts)[0]
  const plan = planName(d.plan)
  const common = { ...base, plan, email: d.email, checkedAt: new Date(d.ts).toISOString(), host: d.host }

  if (d.state === 'signed_out' || d.state === 'expired') {
    const note = d.state === 'expired' ? 'Sign-in expired' : 'Not signed in'
    return { ...common, state: d.state, note: d.why ? `${note}: ${d.why}` : note, quota: null, limitReached: false, readAt: d.lastOkAt ? new Date(d.lastOkAt).toISOString() : null }
  }

  const readAt = d.state === 'ok' ? d.ts : d.lastOkAt
  if (readAt === null || (!d.five && !d.week)) {
    return { ...common, state: 'missing', note: d.why ?? 'No reading yet from the Codex sign-in', quota: null, limitReached: false, readAt: null }
  }
  const age = now - readAt
  const fresh = d.state === 'ok' && now - d.ts < CHATGPT_STALE_MS
  // A window whose reset has passed since the reading started over: its old figure is no longer true.
  const live = (w: Win | null) => (w && (fresh || !w.resetsAt || Date.parse(w.resetsAt) > now) ? w : null)
  const five = live(d.five)
  const week = live(d.week)
  const why = d.state === 'ok' ? `${d.host} has not published` : (d.why ?? 'ChatGPT did not answer')
  return {
    ...common,
    state: fresh ? 'ok' : 'stale',
    note: fresh ? null : `Stale: ${why}, numbers from ${ago(age)} ago`,
    quota: {
      sessionPct: five ? Math.round(five.pct) : null,
      weeklyPct: week ? Math.round(week.pct) : null,
      sessionResetsAt: five?.resetsAt ?? null,
      weeklyResetsAt: week?.resetsAt ?? null,
      // the reading itself had no 5-hour window (not an old one dropped above): ChatGPT sent only the week
      sessionNone: !d.five && !!d.week,
    },
    limitReached: fresh && d.limitReached,
    readAt: new Date(readAt).toISOString(),
  }
}

// ---- odin's own reading -------------------------------------------------------------------

type Json = Record<string, unknown>
const obj = (v: unknown): Json | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Json : null)
const isoSec = (sec: unknown): string | null =>
  (typeof sec === 'number' && Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : null)

/** The ChatGPT backend's wham/usage answer as a bridge document (the shape Publish-CodexUsage.ps1 writes). */
export function docFromUsage(u: unknown, host: string, ts: number): Doc {
  const j = obj(u) ?? {}
  const rl = obj(j.rate_limit)
  let five: Win | null = null
  let week: Win | null = null
  // each window by its length, not its slot: about 5 hours and about a week
  for (const raw of [rl?.primary_window, rl?.secondary_window]) {
    const w = obj(raw)
    if (!w || typeof w.used_percent !== 'number' || !Number.isFinite(w.used_percent)) continue
    const win: Win = { pct: Math.max(0, Math.min(100, w.used_percent)), resetsAt: isoSec(w.reset_at) }
    if (typeof w.limit_window_seconds === 'number' && w.limit_window_seconds >= 86_400) { if (!week) week = win }
    else if (!five) five = win
  }
  return {
    host, ts, state: 'ok', why: null,
    plan: str(j.plan_type, 40), email: str(j.email), limitReached: rl?.limit_reached === true,
    five, week, lastOkAt: ts,
  }
}

const jwtExp = (jwt: string): number | null => {
  try {
    const c = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Json
    return typeof c.exp === 'number' ? c.exp * 1000 : null
  } catch { return null }
}

/** One reading with odin's copy of the sign-in. The token is only sent to chatgpt.com; nothing here logs or keeps it. */
export async function readOwn(home = CODEX_HOME, host = 'odin', now = Date.now(), fetchImpl: typeof fetch = fetch): Promise<Doc | null> {
  const fail = (state: Doc['state'], why: string): Doc =>
    ({ host, ts: now, state, why, plan: null, email: null, limitReached: false, five: null, week: null, lastOkAt: null })
  let auth: Json | null
  try { auth = obj(JSON.parse(await fs.readFile(path.join(home, 'auth.json'), 'utf8'))) } catch { return null } // no sign-in here: bridge only
  const tok = obj(auth?.tokens)
  const access = typeof tok?.access_token === 'string' ? tok.access_token : null
  if (auth?.auth_mode !== 'chatgpt' || !access) return fail('signed_out', 'odin\'s Codex sign-in is not a ChatGPT one')
  const exp = jwtExp(access)
  if (exp !== null && now >= exp) return fail('expired', 'odin\'s copy of the Codex sign-in expired; it renews when thor\'s Codex runs')
  const headers: Record<string, string> = { Authorization: `Bearer ${access}`, 'User-Agent': 'codex_cli_rs', originator: 'codex_cli_rs' }
  if (typeof tok?.account_id === 'string') headers['ChatGPT-Account-Id'] = tok.account_id
  let resp: Response
  try {
    resp = await fetchImpl(USAGE_URL, { headers, signal: AbortSignal.timeout(20_000) })
  } catch {
    return fail('error', 'ChatGPT did not answer')
  }
  if (resp.status === 401 || resp.status === 403) return fail('expired', `ChatGPT refused the sign-in (${resp.status})`)
  if (!resp.ok) return fail('error', `ChatGPT answered ${resp.status}`)
  try { return docFromUsage(await resp.json(), host, now) } catch { return fail('error', 'ChatGPT sent no usage') }
}

let own: { at: number; doc: Doc | null; good: Doc | null } | null = null
let ownInFlight: Promise<void> | null = null

/** odin's reading, taken at most every OWN_TTL_MS; a failed one keeps the last good numbers as lastOk, like the bridge. */
async function ownDoc(now = Date.now()): Promise<Doc | null> {
  if (!own || now - own.at >= OWN_TTL_MS) {
    ownInFlight ??= (async () => {
      const d = await readOwn().catch(() => null)
      const good = d?.state === 'ok' ? d : own?.good ?? null
      own = { at: Date.now(), doc: d, good }
    })().finally(() => { ownInFlight = null })
    // the first reading is waited for; later ones refresh behind the cached one
    if (!own) await ownInFlight
  }
  const d = own?.doc ?? null
  if (!d || d.state === 'ok' || !own?.good) return d
  const g = own.good
  return { ...d, plan: d.plan ?? g.plan, email: d.email ?? g.email, five: g.five, week: g.week, lastOkAt: g.lastOkAt }
}

/** odin's own reading plus every host's document from the bridge folder, then the card's view of them. Never throws. */
export async function readChatGPTUsage(dir = USAGE_DIR, now = Date.now()): Promise<ChatGPTUsage> {
  const docs: Doc[] = []
  const mine = await ownDoc(now).catch(() => null)
  if (mine) docs.push(mine)
  let names: string[] = []
  try { names = await fs.readdir(dir) } catch { names = [] }
  for (const name of names) {
    if (!/^[a-z0-9-]{1,40}\.json$/.test(name) || name === 'odin.json') continue
    const p = path.join(dir, name)
    try {
      const st = await fs.stat(p)
      if (!st.isFile() || st.size > MAX_BYTES) continue
      const doc = parseDoc(await fs.readFile(p, 'utf8'))
      if (doc) docs.push(doc)
    } catch { /* unreadable: skip it */ }
  }
  return toUsage(docs, now)
}
