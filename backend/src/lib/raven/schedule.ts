import { AgentError, bump, getKv, setKv } from '../agentsStore.js'
import type { RavenFile } from './types.js'

// Raven's own clock. Brendon, 2026-12-06 3:33 AM ET: "I want you to start just working on things yourself like my
// employment without the need to prompt. Short reports and previews are nice. I'd love to wake up one day to see a
// valkyrie visual improvement, or a roblox game or optimizations to something." Until then Raven woke only on his
// messages, agent posts and session output, and borrowed an hourly session tend as its clock.
//
//   night   01:00 ET  the night shift: Raven reads 35-Raven/Backlog.md and starts up to 2 jobs (Claude sessions on
//                     thor, valkyrie or personal targets only), each with the job rules below in its prompt
//   watch   09:00, 13:00, 18:00 ET  the day check: what the features ask Raven to look at (their raven.watch), at most
//                     1 job started. A feature names the check too (Settings shows its name).
//   report  07:30 ET  one post in the Raven thread: what the jobs shipped since the last report, a line each with its
//                     screenshots and its undo; nothing shipped, no post (no run either: the post is built here)
//
// A slot fires once per New York day, when its time has come and at most its grace later (Valkyrie restarted over
// it), never for a day already past. Settings in kv raven:schedule (Settings > Raven schedule), the days fired in
// raven:schedule-fired, the jobs each wake started in raven:schedule-starts, the jobs' outcomes in raven:night-log.

export type SlotKind = 'night' | 'watch' | 'report'
export type WakeKind = Exclude<SlotKind, 'report'>
export type RavenSchedule = {
  /** the whole schedule: off, nothing fires */
  on: boolean
  /** "HH:MM" New York time, '' for no night shift */
  night: string
  /** the day check times, "HH:MM", sorted */
  watch: string[]
  /** the morning report, '' for none */
  report: string
}
export type Slot = { id: string; kind: SlotKind; at: string }
/** What a scheduled run carries on its context: the wake (slot and day) its job cap counts against. */
export type ScheduledWake = { wake: string; kind: WakeKind; at: string; day: string }

export const SCHEDULE_DEFAULT: RavenSchedule = { on: true, night: '01:00', watch: ['09:00', '13:00', '18:00'], report: '07:30' }
/** How many jobs (sessions Raven starts on its own) each wake may start. */
export const JOB_CAP: Record<WakeKind, number> = { night: 2, watch: 1 }
/** The launch targets a scheduled run may start a job in: never a work area, a client or a client's project. */
export const PROACTIVE_TARGETS = ['valkyrie', 'personal'] as const
/** No valkyrie-api restart in this window (lib/raven/run.ts job rules): odin's nightly jobs run then. */
export const NO_RESTART_ET = '4:35 to 4:55 AM ET'
const GRACE_MIN: Record<SlotKind, number> = { night: 180, watch: 90, report: 150 }
const WATCH_MAX = 6

const KEY = 'raven:schedule'
const FIRED_KEY = 'raven:schedule-fired'
const STARTS_KEY = 'raven:schedule-starts'
const LOG_KEY = 'raven:night-log'
const REPORTED_KEY = 'raven:night-reported'
const LOG_MAX = 100
const DAY_MS = 86_400_000

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

/** "9:00", "09:00", "9", " 21:30 " to "HH:MM"; '' stays ''; anything else null. */
export function cleanTime(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s) return ''
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(s)
  if (!m) return null
  const t = `${m[1].padStart(2, '0')}:${m[2] ?? '00'}`
  return HHMM.test(t) ? t : null
}

/** A schedule from anything stored or posted: bad fields fall back to base, so a broken kv value never stops the clock. */
export function normalizeSchedule(raw: unknown, base: RavenSchedule = SCHEDULE_DEFAULT): RavenSchedule {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const time = (v: unknown, d: string) => { const t = cleanTime(v); return t === null ? d : t }
  const watch = Array.isArray(r.watch)
    ? [...new Set(r.watch.map((v) => cleanTime(v)).filter((v): v is string => Boolean(v)))].sort().slice(0, WATCH_MAX)
    : base.watch
  return {
    on: typeof r.on === 'boolean' ? r.on : base.on,
    night: time(r.night, base.night),
    watch,
    report: time(r.report, base.report),
  }
}

export function ravenSchedule(): RavenSchedule {
  try {
    return normalizeSchedule(JSON.parse(getKv(KEY) ?? '{}'))
  } catch {
    return { ...SCHEDULE_DEFAULT, watch: [...SCHEDULE_DEFAULT.watch] }
  }
}

/** A change from Settings: { on?, night?, watch?, report?, reset? }. A time that is not "HH:MM" is refused, not dropped. */
export function setRavenSchedule(patch: unknown): RavenSchedule {
  const p = (patch && typeof patch === 'object' ? patch : {}) as Record<string, unknown>
  if (p.reset === true) {
    setKv(KEY, JSON.stringify(SCHEDULE_DEFAULT))
    bump()
    return ravenSchedule()
  }
  if ('on' in p && typeof p.on !== 'boolean') throw new AgentError(400, 'on is true or false')
  for (const k of ['night', 'report'] as const) {
    if (k in p && cleanTime(p[k]) === null) throw new AgentError(400, `${k} is a time like 01:00, or empty for none`)
  }
  if ('watch' in p) {
    if (!Array.isArray(p.watch) || p.watch.length > WATCH_MAX) throw new AgentError(400, `watch is a list of up to ${WATCH_MAX} times like 09:00`)
    if (p.watch.some((v) => !cleanTime(v))) throw new AgentError(400, 'every watch time is a time like 09:00')
  }
  const next = normalizeSchedule({ ...ravenSchedule(), ...p })
  setKv(KEY, JSON.stringify(next))
  bump()
  return next
}

/** Every slot the schedule has, in time order. */
export function slotsOf(s: RavenSchedule): Slot[] {
  const out: Slot[] = []
  if (s.night) out.push({ id: 'night', kind: 'night', at: s.night })
  for (const at of s.watch) out.push({ id: `watch-${at.replace(':', '')}`, kind: 'watch', at })
  if (s.report) out.push({ id: 'report', kind: 'report', at: s.report })
  return out.sort((a, b) => a.at.localeCompare(b.at))
}

const ET_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

/** The New York day ("2026-12-06") and minute of the day for an instant. */
export function etParts(ms: number): { day: string; min: number } {
  const p = Object.fromEntries(ET_PARTS.formatToParts(new Date(ms)).map((x) => [x.type, x.value]))
  return { day: `${p.year}-${p.month}-${p.day}`, min: (Number(p.hour) % 24) * 60 + Number(p.minute) }
}

const minOf = (at: string): number => Number(at.slice(0, 2)) * 60 + Number(at.slice(3, 5))

/** "1:00 AM", "6:00 PM" for "HH:MM". */
export function clock12(at: string): string {
  const h = Number(at.slice(0, 2))
  return `${h % 12 || 12}:${at.slice(3, 5)} ${h < 12 ? 'AM' : 'PM'}`
}

/** The slots due now: their time came today (New York) at most their grace ago, and today has not fired them. */
export function dueSlots(s: RavenSchedule, fired: Record<string, string>, now: number): Slot[] {
  if (!s.on) return []
  const { day, min } = etParts(now)
  return slotsOf(s).filter((x) => {
    const m = minOf(x.at)
    return min >= m && min - m <= GRACE_MIN[x.kind] && fired[x.id] !== day
  })
}

function readMap<T>(key: string): Record<string, T> {
  try {
    const v = JSON.parse(getKv(key) ?? '{}') as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, T> : {}
  } catch {
    return {}
  }
}

// ----------------------------------------------------------- job caps ----

/** A wake's key: its slot and New York day ("night@2026-12-07"). */
export const wakeKey = (slotId: string, day: string): string => `${slotId}@${day}`

export function jobsStarted(wake: string): number {
  return Number(readMap<number>(STARTS_KEY)[wake]) || 0
}

export const jobsLeft = (w: ScheduledWake): number => Math.max(0, JOB_CAP[w.kind] - jobsStarted(w.wake))

/** Counts one job against its wake; false when the cap is used. Entries older than 3 days go. */
export function takeJob(w: ScheduledWake, now = Date.now()): boolean {
  const map = readMap<number>(STARTS_KEY)
  const n = Number(map[w.wake]) || 0
  if (n >= JOB_CAP[w.kind]) return false
  const keep = etParts(now - 3 * DAY_MS).day
  for (const k of Object.keys(map)) if ((k.split('@')[1] ?? '') < keep) delete map[k]
  map[w.wake] = n + 1
  setKv(STARTS_KEY, JSON.stringify(map))
  return true
}

/** Gives a job back (its pane never opened). */
export function returnJob(w: ScheduledWake): void {
  const map = readMap<number>(STARTS_KEY)
  const n = Number(map[w.wake]) || 0
  if (n <= 0) return
  map[w.wake] = n - 1
  setKv(STARTS_KEY, JSON.stringify(map))
}

// ---------------------------------------------------------- night log ----

export type NightEntry = {
  at: string
  title: string
  shipped: boolean
  version?: string
  commit?: string
  undo?: string
  /** Raven file ids of its screenshots (POST /api/raven/files) */
  files: string[]
  session?: string
  note?: string
}

export function nightLog(): NightEntry[] {
  try {
    const v = JSON.parse(getKv(LOG_KEY) ?? '[]') as unknown
    return Array.isArray(v) ? v.filter((e): e is NightEntry => Boolean(e) && typeof (e as NightEntry).title === 'string') : []
  } catch {
    return []
  }
}

export function addNightLog(e: Omit<NightEntry, 'at'> & { at?: string }): NightEntry {
  const entry: NightEntry = { ...e, at: e.at ?? new Date().toISOString(), files: [...new Set(e.files)].slice(0, 6) }
  setKv(LOG_KEY, JSON.stringify([...nightLog(), entry].slice(-LOG_MAX)))
  bump()
  return entry
}

/**
 * The morning post: every job that shipped since the last report (at most a day back), a line each. null when none
 * did. files: the screenshots that exist, attached under the post.
 */
export function morningReport(now: number, fileOf: (id: string) => RavenFile | null): { text: string; files: RavenFile[]; count: number } | null {
  const since = Math.max(Number(getKv(REPORTED_KEY)) || 0, now - DAY_MS)
  const shipped = nightLog().filter((e) => e.shipped && Date.parse(e.at) > since && Date.parse(e.at) <= now)
  if (!shipped.length) return null
  const files: RavenFile[] = []
  const lines = shipped.map((e) => {
    const shots = e.files.map(fileOf).filter((f): f is RavenFile => Boolean(f))
    files.push(...shots)
    const ver = e.version || e.commit ? ` (${[e.version, e.commit].filter(Boolean).join(', ')})` : ''
    const shot = shots.length ? ` Screenshot${shots.length === 1 ? '' : 's'}: ${shots.map((f) => f.name).join(', ')}.` : ''
    const undo = e.undo ? ` Undo: \`${e.undo}\`` : ' Undo: none recorded.'
    return `- ${e.title.replace(/\.$/, '')}${ver}.${shot}${undo}`
  })
  return { text: [`Shipped overnight (${shipped.length}):`, ...lines].join('\n'), files: files.slice(0, 10), count: shipped.length }
}

export const markReported = (now: number): void => setKv(REPORTED_KEY, String(now))

// ----------------------------------------------------------- job rules ----

/** Where a job uploads its screenshots: Valkyrie's tailnet listener, which thor reaches with no login. */
export const filesUploadUrl = (): string => process.env.RAVEN_FILES_URL
  || `http://${process.env.TAILNET_BIND || '<odin tailnet address>'}:${process.env.TAILNET_PORT || 8420}/api/raven/files`

/** What every job a scheduled run starts gets after its prompt (session_start adds it; Raven never has to). */
export function jobRules(w: ScheduledWake): string {
  return [
    `Raven's ${w.kind === 'night' ? 'night shift' : watchLabel()} started this job on its own while Brendon is away. Rules for this job:`,
    '1. Work on your own branch in your own git worktree, never in a checkout another session is using.',
    '2. Tests must pass: the type check and every smoke or e2e test that covers what you changed. If they fail, do not ship; say why.',
    '3. Ship it live the way the repo does it (Valkyrie: commit, rebase on odin\'s main, push, backend build and API restart, scripts/ship.sh for app changes). '
      + `Never restart valkyrie-api from ${NO_RESTART_ET}.`,
    '4. Keep a one-command undo (for example: git revert --no-edit <sha>, then the same deploy) and check that it applies cleanly.',
    '5. Take a before and an after screenshot of what changed (Edge Playwright on thor). Upload each: curl -s -X POST --data-binary @after.png '
      + `-H "content-type: image/png" -H "x-file-name: after.png" ${filesUploadUrl()} and keep the id it answers.`,
    '6. Heavy compute (builds, renders, CPU-heavy tests) runs on thor or mimir, never on odin; on odin only the deploy steps themselves.',
    '7. Never spend money, never send anything outward (no mail, messages, posts, publishing or purchases), never touch his '
      + 'employer\'s work (the work areas, their clients, tickets and mail).',
    '8. End your last answer with these lines: SHIPPED or NOT SHIPPED; What: one line Brendon reads in the morning; Version: (or the commit); '
      + 'Undo: the command; Screenshots: the file ids.',
  ].join(' ')
}

/** What Raven does with a scheduled job's answers: on its watch, after any follow-up Raven gave. */
export function jobFollowUp(label: string, extra?: string): string {
  return [
    extra?.trim() ?? '',
    `Night-shift job "${label}": when it reports, night_log it (shipped only when it is live and its tests passed; version or commit, undo, `
      + 'screenshot ids), backlog_mark its item done (or open, with why), then session_stop it. Tell Brendon nothing now unless it needs him: '
      + 'the morning report carries it.',
  ].filter(Boolean).join(' ').slice(0, 1000)
}

// ------------------------------------------------------- the check name ----

let watchName = 'day check'
/** The day check's name, as the features call it (startRaven sets it from their raven.watch label). */
export const watchLabel = (): string => watchName
export function setWatchLabel(name: string | undefined): void {
  watchName = name?.trim().slice(0, 40) || 'day check'
}

// -------------------------------------------------------------- clock ----

export type ScheduleHandlers = {
  /** a night shift or a day check: queue Raven's run */
  wake: (w: ScheduledWake) => void
  /** the morning report */
  report: (now: number) => void
  now?: () => number
}

let timer: NodeJS.Timeout | null = null
let handlers: ScheduleHandlers | null = null

/** One look at the clock: fires what is due. Exported for the smoke test. */
export function scheduleTick(h: ScheduleHandlers | null = handlers): Slot[] {
  if (!h) return []
  const now = h.now?.() ?? Date.now()
  const s = ravenSchedule()
  const fired = readMap<string>(FIRED_KEY)
  const due = dueSlots(s, fired, now)
  if (!due.length) return []
  const { day } = etParts(now)
  const ids = new Set(slotsOf(s).map((x) => x.id))
  for (const k of Object.keys(fired)) if (!ids.has(k)) delete fired[k]
  // marked first: a handler that throws never fires the slot twice
  for (const x of due) fired[x.id] = day
  setKv(FIRED_KEY, JSON.stringify(fired))
  for (const x of due) {
    try {
      if (x.kind === 'report') h.report(now)
      else h.wake({ wake: wakeKey(x.id, day), kind: x.kind, at: x.at, day })
    } catch (e) {
      console.error(`[raven-schedule] ${x.id}:`, (e as Error).message)
    }
  }
  return due
}

/** Starts the clock (every 30 s). Called once by startRaven. */
export function startRavenSchedule(h: ScheduleHandlers): void {
  handlers = h
  if (timer) return
  timer = setInterval(() => { scheduleTick() }, 30_000)
  timer.unref?.()
}

/** For Settings and GET /api/raven/schedule: the schedule, the caps, the next slot and what the jobs did lately. */
export function scheduleView(now = Date.now()): {
  schedule: RavenSchedule; caps: Record<WakeKind, number>; targets: readonly string[]; next: { kind: SlotKind; at: string; label: string } | null
  recent: NightEntry[]; watchLabel: string
} {
  const s = ravenSchedule()
  const { min } = etParts(now)
  const slots = slotsOf(s)
  const n = s.on ? (slots.find((x) => minOf(x.at) > min) ?? slots[0] ?? null) : null
  return {
    schedule: s, caps: JOB_CAP, targets: PROACTIVE_TARGETS,
    next: n ? { kind: n.kind, at: n.at, label: `${clock12(n.at)} ET` } : null,
    recent: nightLog().slice(-5).reverse(),
    watchLabel: watchLabel(),
  }
}
