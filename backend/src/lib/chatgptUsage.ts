import { promises as fs } from 'node:fs'
import path from 'node:path'

// The ChatGPT subscription (the one Codex CLI signs in with), shown beside the
// Claude accounts on the AI usage cards. Shown only: it is never in aiClients,
// so the Claude account switcher, its rotation and the alerts never see it.
//
// Transport is the host-stats bridge (routes/hosts.ts): a Windows host that
// holds a Codex sign-in runs Publish-CodexUsage.ps1 every 5 minutes. That script
// asks the ChatGPT backend for the subscription's usage with Codex's own sign-in
// (the request Codex's /status makes: no API key, no paid credits) and writes a
// small JSON with no token in it to bifrost/codex-usage/<host>.json. odin only
// reads that file off its own disk. The token never leaves the host it lives on.
//
// The file is written by another machine, so every field is re-validated, and a
// missing, old or failed reading comes back as a named state, never as zeros.

const USAGE_DIR = process.env.CODEX_USAGE_DIR || '/home/brendon/bifrost/codex-usage'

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

/** Every host's document from the bridge folder, then the card's view of them. Never throws. */
export async function readChatGPTUsage(dir = USAGE_DIR, now = Date.now()): Promise<ChatGPTUsage> {
  const docs: Doc[] = []
  let names: string[] = []
  try { names = await fs.readdir(dir) } catch { names = [] }
  for (const name of names) {
    if (!/^[a-z0-9-]{1,40}\.json$/.test(name)) continue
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
