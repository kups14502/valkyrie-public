import { followTarget, looksLike, movedFrom, sameLook, wantFor, type FollowTarget, type LightSchedule, type Look, type RGB, type SunFacts } from './lightSchedule.js'
import type { Color, LightRow, Patch } from '../routes/lights.js'
import { pctFromApi } from './lightScale.js'

// Follow the sun (lib/lightSchedule.ts says where the sun puts a light): every
// tick, each light that is on gets the sun's white by day, or the night's
// amber-to-red, through the light engine like any other command. It never
// switches a light on or off, and it leaves a light alone:
// - while a sunrise has it (its window, with a margin each side)
// - while it is in thor's screen sync
// - after a change by hand: a percent or a color from the app or Raven
//   (routes/lights.ts says so), or the light found somewhere other than where
//   this last put it (the Cync app, Home Assistant). That pause lasts until
//   the light is next switched on.
// A plain on from the app or Raven for a light that is off comes on where the
// sun says (turnOn), so it never shows its old color first.
//
// Before a send it asks Home Assistant to poll the bulbs and reads them again:
// the office lamp's state reaches HA up to ~31 s late, and a turn_on sent to a
// bulb just switched off in the Cync app would switch it back on.

export type FollowDeps = {
  /** the engine's rows; fresh: past the engine's short reuse window */
  rows(fresh?: boolean): Promise<LightRow[]>
  submit(id: string, p: Patch): Promise<void>
  /** the lit state the engine restores when an off bulb is switched on */
  lit(id: string): { pct: number | null; color: Color | null }
  /** ask HA to poll these bulbs now; resolves when the answer can be read */
  poll(ids: string[]): Promise<void>
  screenBulbs(): string[]
  sun(): SunFacts | null
  /** a sunrise has this light now */
  sunriseHolds(row: LightRow, now: number): Promise<boolean>
  schedule(): LightSchedule
  load(): string | null
  save(v: string): void
  now(): number
  log?(msg: string, data?: unknown): void
}

/** An off that comes back as it was this soon after is HA's restart (it writes every Cync light off first), not a switch. */
const BLIP_MS = 120_000

type Sent = Look & { at: number }
type Paused = { at: number; why: string }
type LightState = {
  /** null: not known yet (since start, or only seen unavailable) */
  on: boolean | null
  offAt: number
  /** how it looked when it went off, to tell an HA restart's blip from a switch */
  before: Look | null
  look: Look | null
  /** the last send, while the light stays on */
  sent: Sent | null
  paused: Paused | null
  /** why it was left alone on the last tick */
  why: string
}

export type FollowLight = { entity: string; name: string; follow: 'following' | 'paused' | 'sunrise' | 'screen sync' | 'off' | 'unavailable' | 'waiting' | 'idle'; pausedAt?: string; why?: string }

export const lookOf = (r: Pick<LightRow, 'on' | 'brightness' | 'color_temp_kelvin' | 'rgb_color'>): Look => ({
  pct: r.on && r.brightness != null ? pctFromApi(r.brightness) : null,
  kelvin: r.on ? r.color_temp_kelvin : null,
  rgb: r.on && r.color_temp_kelvin == null ? r.rgb_color : null,
})
const lookOfColor = (pct: number | null, color: Color | null): Look => ({
  pct, kelvin: color && 'kelvin' in color ? color.kelvin : null, rgb: color && 'rgb' in color ? color.rgb : null,
})
const patchOf = (w: Look): Patch => ({
  state: 'on', ...(w.pct != null ? { pct: w.pct } : {}), color: w.rgb ? { rgb: [...w.rgb] as RGB } : { kelvin: w.kelvin! },
})

export function createLightFollow(d: FollowDeps) {
  const log = d.log ?? ((msg: string, data?: unknown) => console.warn(`[lights follow] ${msg}`, data ?? ''))
  const states = new Map<string, LightState>()
  let dirty = false
  let ticking = false

  // what survives a restart: on or off, the last send and the pause
  try {
    const v = JSON.parse(d.load() ?? '{}') as Record<string, Partial<LightState>>
    for (const [id, s] of Object.entries(v && typeof v === 'object' ? v : {})) {
      states.set(id, { on: typeof s.on === 'boolean' ? s.on : null, offAt: 0, before: null, look: null, sent: s.sent ?? null, paused: s.paused ?? null, why: '' })
    }
  } catch { /* a bad record starts clean */ }

  const stateOf = (id: string): LightState => {
    let s = states.get(id)
    if (!s) { s = { on: null, offAt: 0, before: null, look: null, sent: null, paused: null, why: '' }; states.set(id, s) }
    return s
  }
  const persist = () => {
    if (!dirty) return
    dirty = false
    const out: Record<string, unknown> = {}
    for (const [id, s] of states) out[id] = { on: s.on, sent: s.sent, paused: s.paused }
    try { d.save(JSON.stringify(out)) } catch (e) { log('could not save', (e as Error).message) }
  }
  const pause = (s: LightState, id: string, why: string, now: number) => {
    if (s.paused) return
    s.paused = { at: now, why }
    s.sent = null
    dirty = true
    log('paused', { entity: id, why })
  }

  const target = (now: number): FollowTarget | null => {
    const s = d.schedule()
    const sun = d.sun()
    return s.follow.on && sun ? followTarget(s, now, sun) : null
  }

  /** One light this tick: what it should get, or null to leave it. */
  async function judge(row: LightRow, now: number, t: FollowTarget | null, sync: Set<string>): Promise<Look | null> {
    const s = stateOf(row.entity_id)
    if (row.unavailable) { s.why = 'unavailable'; return null }
    const look = lookOf(row)
    if (!row.on) {
      if (s.on !== false) { s.on = false; s.offAt = now; s.before = s.look; s.sent = null; dirty = true }
      s.look = null
      s.why = 'off'
      return null
    }
    if (s.on === false) {
      const blip = now - s.offAt < BLIP_MS && !!s.before && sameLook(s.before, look)
      // switched on: a pause ends, and nothing was sent to it yet
      if (!blip) { s.paused = null; s.sent = null }
      dirty = true
    }
    if (s.on !== true) dirty = true
    s.on = true
    s.look = look
    if (!t) { s.why = 'idle'; return null }
    if (row.pending) { s.why = 'waiting'; return null }
    if (sync.has(row.entity_id)) { s.sent = null; s.why = 'screen sync'; return null }
    if (await d.sunriseHolds(row, now)) { s.sent = null; s.why = 'sunrise'; return null }
    if (s.paused) { s.why = 'paused'; return null }
    if (s.sent && !looksLike(look, s.sent)) { pause(s, row.entity_id, 'changed outside Valkyrie', now); s.why = 'paused'; return null }
    s.why = ''
    const want = wantFor(t, look)
    if (s.sent ? !movedFrom(s.sent, want) : looksLike(look, want)) {
      if (!s.sent) { s.sent = { ...want, at: now }; dirty = true }
      return null
    }
    return want
  }

  async function tick(): Promise<void> {
    if (ticking) return
    ticking = true
    try {
      const now = d.now()
      const t = target(now)
      const sync = new Set(d.screenBulbs())
      const rows = await d.rows()
      const due = new Map<string, Look>()
      for (const row of rows) {
        const w = await judge(row, now, t, sync)
        if (w) due.set(row.entity_id, w)
      }
      if (due.size) {
        // read the bulbs fresh: one just switched off by hand must not be switched back on
        await d.poll([...due.keys()]).catch(() => undefined)
        const again = await d.rows(true)
        for (const [id, want] of due) {
          const row = again.find((r) => r.entity_id === id)
          const s = stateOf(id)
          if (row && !row.on && !row.unavailable) {
            // switched off: the next on is a switch on
            s.on = false; s.offAt = now; s.before = s.look; s.look = null; s.sent = null; s.why = 'off'
            dirty = true
            continue
          }
          if (!row || row.unavailable || row.pending) continue
          // it moved by hand since the first read
          if (s.look && !sameLook(s.look, lookOf(row))) continue
          const at = d.now()
          s.sent = { ...want, at }
          dirty = true
          d.submit(id, patchOf(want)).catch((e: unknown) => {
            log('send failed', { entity: id, error: (e as Error)?.message ?? String(e) })
            if (s.sent?.at === at) s.sent = null
          })
        }
      }
    } finally {
      ticking = false
      persist()
    }
  }

  return {
    tick,
    /**
     * A plain on for a light that is off, from the app or Raven: the patch that brings it on where the sun says, or null
     * to send the plain on (follow-the-sun off, no sun facts yet, a sunrise or screen sync has it).
     */
    async turnOn(row: LightRow): Promise<Patch | null> {
      const now = d.now()
      const s = stateOf(row.entity_id)
      s.paused = null
      s.sent = null
      dirty = true
      try {
        const t = target(now)
        if (!t || row.unavailable || d.screenBulbs().includes(row.entity_id) || await d.sunriseHolds(row, now)) return null
        const lit = d.lit(row.entity_id)
        const want = wantFor(t, lookOfColor(lit.pct, lit.color))
        s.sent = { ...want, at: now }
        s.on = true
        s.look = null
        return patchOf(want)
      } finally {
        persist()
      }
    },
    /** A percent or a color by hand (the app or Raven): leave these lights until they are next switched on. */
    manual(ids: string[]): void {
      const now = d.now()
      for (const id of ids) {
        const s = stateOf(id)
        // a light that was off starts a pause of its own: one left from before it went off is over
        s.paused = s.on !== false && s.paused ? s.paused : { at: now, why: 'set by hand' }
        s.sent = null
        // it is on now: a later on with no off between is not a switch on
        s.on = true
        s.why = 'paused'
        dirty = true
      }
      persist()
    },
    /**
     * Brendon's resume (the app's Lights screen): these lights follow the sun again from the next tick, as if switched
     * on. Returns the ones that were paused.
     */
    resume(ids: string[]): string[] {
      const was: string[] = []
      for (const id of ids) {
        const s = stateOf(id)
        if (s.paused) was.push(id)
        s.paused = null
        s.sent = null
        if (s.why === 'paused') s.why = ''
        dirty = true
      }
      if (was.length) log('resumed', { entities: was })
      persist()
      return was
    },
    /** Each light's follow state, as of the last tick. */
    status(rows: LightRow[]): FollowLight[] {
      return rows.map((r) => {
        const s = states.get(r.entity_id)
        const follow: FollowLight['follow'] = r.unavailable ? 'unavailable' : !r.on ? 'off' : s?.paused ? 'paused'
          : s?.why === 'sunrise' ? 'sunrise' : s?.why === 'screen sync' ? 'screen sync' : s?.why === 'waiting' ? 'waiting' : s?.why === 'idle' ? 'idle' : 'following'
        return {
          entity: r.entity_id, name: r.name, follow,
          ...(s?.paused && r.on ? { pausedAt: new Date(s.paused.at).toISOString(), why: s.paused.why } : {}),
        }
      })
    },
    /** Where the sun puts a light now (null: follow-the-sun is off or HA's sun is not known yet). */
    target,
    /** test hook */
    inspect: (id: string) => ({ ...stateOf(id) }),
  }
}

export type LightFollow = ReturnType<typeof createLightFollow>
