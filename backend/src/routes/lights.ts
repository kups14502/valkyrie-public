import { Router } from 'express'
import jwt from 'jsonwebtoken'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type Database from 'better-sqlite3'
import { openDb } from '../lib/db.js'
import { createLightFollow } from '../lib/lightFollow.js'
import { createLightWatch, type WatchSunrise } from '../lib/lightWatch.js'
import { cyncReauth, type CyncFlow, type CyncSecret } from '../lib/cyncReauth.js'
import { apiBrightness, haBrightnessFor, pctFromApi, pctFromHa } from '../lib/lightScale.js'
import {
  buildSleep, DEFAULT_RAMP, defaultSunrise, mergeSchedule, nextDate, nextSleep, nyDateOf, ScheduleError, scheduleOf, sleepFactsOf, sunFacts, SLEEP_ID,
  type LightSchedule,
} from '../lib/lightSchedule.js'
import { buildSunrise, checkSunrise, nyInstant, ownSunrise, sunriseId, sunriseOf, SunriseError, sunriseWindowEnd, SUNRISE_ID_RE, type SunriseMeta } from '../lib/sunrise.js'
import { createScreenSync } from './screenSync.js'

const router = Router()
// HA_AUTH_FILE: the sunrise smoke points it at a fake Home Assistant
const AUTH_FILE = process.env.HA_AUTH_FILE || '/home/brendon/.config/homeassistant/claude_auth.json'
const LIGHTS = [
  'light.office_lamp',
  'light.dresser',
  'light.nightsand',
  'light.tv_strip',
  'light.kitche_light',
]

// What the UI calls each bulb, where the HA friendly_name is not the name
// Brendon uses for the room it is in.
const DISPLAY_NAMES: Record<string, string> = {
  'light.dresser': 'Bedroom',
  'light.nightsand': 'Table',
}

type HAConfig = { token_id: string; jwt_key: string; ha_url: string }
let cfgCache: HAConfig | null = null

function getConfig(): HAConfig {
  if (!cfgCache) cfgCache = JSON.parse(readFileSync(AUTH_FILE, 'utf8')) as HAConfig
  return cfgCache
}

// One signed token reused until shortly before it expires, not one per request.
let tokenCache: { token: string; exp: number } | null = null
function makeToken(): string {
  const now = Math.floor(Date.now() / 1000)
  if (tokenCache && tokenCache.exp - now > 120) return tokenCache.token
  const cfg = getConfig()
  const token = jwt.sign({ iss: cfg.token_id }, cfg.jwt_key, { algorithm: 'HS256', expiresIn: 1800 })
  tokenCache = { token, exp: now + 1800 }
  return token
}

const HA_TIMEOUT_MS = 8_000

export async function haRequest(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown): Promise<unknown> {
  const cfg = getConfig()
  const r = await fetch(`${cfg.ha_url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${makeToken()}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    // Without this a hung Home Assistant holds an Express handler (and the
    // bulb's queue behind it) open forever.
    signal: AbortSignal.timeout(HA_TIMEOUT_MS),
  })
  if (!r.ok) {
    const txt = await r.text().catch(() => '')
    throw new Error(`HA ${method} ${path} -> ${r.status} ${txt}`.trim())
  }
  return r.json()
}

/**
 * One request with its own time limit, answered with Home Assistant's status
 * and body instead of a throw (routes/vehicles.ts: a car command can wait
 * about 40 s while Home Assistant wakes the car, and its error text matters).
 * A timeout or a dead connection still throws.
 */
export async function haFetch(method: 'GET' | 'POST' | 'DELETE', path: string, body: unknown, timeoutMs: number): Promise<{ status: number; text: string }> {
  const cfg = getConfig()
  const r = await fetch(`${cfg.ha_url}${path}`, {
    method,
    headers: { Authorization: `Bearer ${makeToken()}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  return { status: r.status, text: await r.text().catch(() => '') }
}

// ---------------------------------------------------------------------------
// What the bulbs actually do (Home Assistant history and recorder, 2026-10-11
// to 10-18, and HA's own cync/light.py and pycync 0.5.0)
//
// 1. HA's Cync light sends every turn_on as ONE combo packet: on, brightness
//    and a color. Any field the call leaves out is filled from HA's cached
//    copy of the bulb. A brightness-only call re-sends the cached color; a
//    color-only call re-sends the cached brightness.
// 2. That cache is often old. The office lamp's own changes mostly never
//    reach HA as a push: HA only learns them from the Cync coordinator's 30 s
//    status poll, and every push from another bulb restarts that 30 s timer.
//    So the lamp's state in HA lands about 31.5 s after the last command of a
//    burst (02:07:57, 14:49:18, 01:36:04, 01:01:59, 19:50:46, 14:39:37,
//    19:54:29 and 20:00:22, each 31 to 32 s after the other bulbs reported).
//    The other four push within 0.3 to 3 s, so theirs is old only mid-burst.
// 3. Put together: on 10-18 at 14:38:59 Amber went out, and 2 s later a
//    brightness-only 100% went out while HA still held the lamp at red from
//    03:23, so HA sent it red again. The Warm and Amber taps just before had
//    gone out pinned to brightness 111 (this file pinned color commands to the
//    last brightness HA reported, which was the stale one), 2 s after the lamp
//    was set to 255.
// 4. HA's Cync scaling is not symmetric: it sends int(b / 255 * 100) and
//    reports round((level + 1) * 255 / 101). 49 of the 100 percentages came
//    back as a different number, so a bulb "did not go where it was set" by 1%.
//
// So Valkyrie keeps its own copy of what each bulb was told, completes every
// command to on + brightness + color from it (never from HA's cache), sends
// one command at a time per bulb with the newest target winning, holds the
// target as the displayed state until the bulb reports it, and converts
// brightness so each percent lands exactly.
// ---------------------------------------------------------------------------

export type RGB = [number, number, number]
export type Color = { rgb: RGB } | { kelvin: number }
/** A bulb's whole state as Valkyrie means it. pct is the bulb's own 1-100 level; null = unknown. */
export type Full = { on: boolean; pct: number | null; color: Color | null }
/** What one /lights/turn asks of one bulb: anything left out is completed from the bulb's target. */
export type Patch = { state: 'on' | 'off'; pct?: number; color?: Color }
export type HAState = { entity_id?: string; state?: string; attributes?: Record<string, any>; last_updated?: string; last_changed?: string }

export type LightRow = {
  entity_id: string
  name: string
  /** Home Assistant's own name for the bulb, when it reports one (Raven finds a light by either name) */
  friendly_name?: string
  on: boolean
  unavailable: boolean
  brightness: number | null
  rgb_color: RGB | null
  color_temp_kelvin: number | null
  color_mode: string | null
  supported_color_modes: string[]
  min_kelvin: number | null
  max_kelvin: number | null
  /** a command for this bulb has not been confirmed by the bulb yet: the row shows the target */
  pending: boolean
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n))

// ---- brightness ----
//
// The API's 0-255, the bulb's own percent and HA's 0-255 for this
// integration: lib/lightScale.ts, shared with the sunrises and Raven.

export { haBrightnessFor, pctFromHa, apiBrightness, pctFromApi }

// ---- color ----
//
// Bulbs report rgb scaled their own way (the office lamp reads [224, 0, 0] for
// red), so rgb is compared with the brightest channel scaled to 255.

const normRgb = (rgb: RGB): RGB => {
  const m = Math.max(rgb[0], rgb[1], rgb[2])
  if (m <= 0) return [0, 0, 0]
  return rgb.map((v) => clamp(Math.round((v * 255) / m), 0, 255)) as RGB
}
const RGB_TOL = 32
const KELVIN_TOL = 120

function colorClose(want: Color, got: Color): boolean {
  if ('rgb' in want) {
    if (!('rgb' in got)) return false
    const a = normRgb(want.rgb)
    const b = normRgb(got.rgb)
    return a.every((v, i) => Math.abs(v - b[i]) <= RGB_TOL)
  }
  return 'kelvin' in got && Math.abs(want.kelvin - got.kelvin) <= KELVIN_TOL
}

// ---- one reading of one bulb, from HA ----

type Reading = {
  /** HA's last_updated: when the bulb last reported a change */
  at: number
  unavailable: boolean
  full: Full
  attrs: Record<string, any>
}

function readingOf(s: HAState | undefined): Reading {
  const a = s?.attributes ?? {}
  const on = s?.state === 'on'
  const mode = typeof a.color_mode === 'string' ? a.color_mode : null
  let color: Color | null = null
  if (mode === 'color_temp' && typeof a.color_temp_kelvin === 'number') color = { kelvin: a.color_temp_kelvin }
  else if (mode !== 'color_temp' && Array.isArray(a.rgb_color) && a.rgb_color.length === 3) color = { rgb: normRgb(a.rgb_color as RGB) }
  return {
    at: Date.parse(s?.last_updated ?? '') || 0,
    unavailable: !s || s.state === 'unavailable',
    // A Cync bulb reports no brightness for a beat while it changes mode: unknown, never a guess.
    full: { on, pct: on && typeof a.brightness === 'number' ? pctFromHa(a.brightness) : null, color: on ? color : null },
    attrs: a,
  }
}

/** Is the bulb where the target says? A field the bulb has not reported counts as not there yet. */
function matches(r: Reading, t: Full): boolean {
  if (r.unavailable) return false
  if (!t.on) return !r.full.on
  if (!r.full.on) return false
  if (t.pct != null && (r.full.pct == null || Math.abs(r.full.pct - t.pct) > 1)) return false
  if (t.color && (!r.full.color || !colorClose(t.color, r.full.color))) return false
  return true
}

// ---------------------------------------------------------------------------
// The engine: one per backend, every client's commands go through it
// ---------------------------------------------------------------------------

export type HAClient = {
  states(): Promise<HAState[]>
  call(service: 'turn_on' | 'turn_off', body: Record<string, unknown>): Promise<void>
  /** homeassistant.update_entity: makes the Cync coordinator poll now instead of in up to 30 s. Touches no light. */
  refresh(entities: string[]): Promise<void>
}

export type Clock = {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(t: unknown): void
}

export const TUNING = {
  /** least time between two sends to one bulb; newer targets wait and replace each other meanwhile */
  minGapMs: 350,
  /** a report this soon after a send can be the bulb catching up (or an older command's echo): not judged yet */
  graceMs: 3_500,
  /** how long a target owns a bulb that has not reported it; covers the office lamp's ~31.5 s poll lag */
  holdMs: 40_000,
  /** after a bulb confirms, a different report inside this window gets the target sent once more */
  stickyMs: 15_000,
  /** the engine's own Home Assistant read cadence while a target is pending */
  verifyMs: 1_000,
  /** a client read this soon after the last one reuses it */
  readTtlMs: 600,
  /** ask HA to poll a bulb this long after a send it has not confirmed */
  refreshAfterMs: 2_000,
  /** and not more often than this (HA's own debounce is 10 s) */
  refreshGapMs: 10_000,
  /** how long after asking HA to poll its answer is in the state (the hub answers in about a second) */
  pollSettleMs: 2_000,
}
export type Tuning = typeof TUNING

type Waiter = { resolve: () => void; reject: (err: unknown) => void }

type Bulb = {
  id: string
  reading: Reading | null
  /** what Valkyrie believes the bulb is: the last target it confirmed, or what it last reported on its own */
  known: Full | null
  /** the last lit state, so switching back on restores it */
  lit: { pct: number | null; color: Color | null }
  /** the newest target, until the bulb reports it */
  want: Full | null
  /** want changed since the last send */
  dirty: boolean
  inflight: boolean
  resends: number
  lastSendStart: number
  /** when HA accepted the last send, and the first send of the current target */
  sentAt: number
  firstSentAt: number
  /** readings from this time on reflect an HA poll Valkyrie asked for */
  polledAt: number
  pumpTimer: unknown | null
  /** set when the bulb confirms: a later different report inside the window gets the target once more */
  guard: { target: Full; at: number; until: number } | null
  waiters: Waiter[]
}

export type EngineOptions = {
  ha: HAClient
  lights: string[]
  names?: Record<string, string>
  clock?: Clock
  tuning?: Partial<Tuning>
  /** call HA's update_entity for a bulb that has not confirmed (default true) */
  refresh?: boolean
  log?: (msg: string, data?: unknown) => void
  /** every HA read's whole state list (the light schedule takes the sun and the automations from it) */
  onStates?: (states: HAState[]) => void
}

const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
}

export function createLightEngine(o: EngineOptions) {
  const ha = o.ha
  const clock = o.clock ?? realClock
  const t: Tuning = { ...TUNING, ...o.tuning }
  const names = o.names ?? {}
  const log = o.log ?? ((msg: string, data?: unknown) => console.warn(`[lights] ${msg}`, data ?? ''))
  const refreshOn = o.refresh !== false

  const bulbs = new Map<string, Bulb>(o.lights.map((id) => [id, {
    id, reading: null, known: null, lit: { pct: null, color: null }, want: null, dirty: false, inflight: false,
    resends: 0, lastSendStart: -Infinity, sentAt: 0, firstSentAt: 0, polledAt: 0, pumpTimer: null, guard: null, waiters: [],
  }]))
  const all = () => [...bulbs.values()]

  let lastReadAt = -Infinity
  let reading: Promise<void> | null = null
  let readFailures = 0
  let lastRefreshAt = -Infinity
  let refreshWarned = false
  let loopTimer: unknown | null = null

  const describe = (f: Full | null) => (!f ? null : !f.on ? 'off' : `${f.pct ?? '?'}% ${!f.color ? '?' : 'rgb' in f.color ? `rgb(${f.color.rgb.join(',')})` : `${f.color.kelvin}K`}`)

  function remember(b: Bulb, f: Full) {
    if (!f.on) return
    if (f.pct != null) b.lit.pct = f.pct
    if (f.color) b.lit.color = f.color
  }

  function kelvinFor(b: Bulb, k: number): number {
    const a = b.reading?.attrs ?? {}
    const lo = typeof a.min_color_temp_kelvin === 'number' ? a.min_color_temp_kelvin : 2000
    const hi = typeof a.max_color_temp_kelvin === 'number' ? a.max_color_temp_kelvin : 6500
    return clamp(Math.round(k), lo, hi)
  }

  /** The one HA call for a target: off, or on with brightness and one color together. */
  function commandFor(b: Bulb, f: Full): { service: 'turn_on' | 'turn_off'; body: Record<string, unknown> } {
    if (!f.on) return { service: 'turn_off', body: { entity_id: b.id } }
    const body: Record<string, unknown> = { entity_id: b.id }
    if (f.pct != null) body.brightness = haBrightnessFor(f.pct)
    if (f.color && 'rgb' in f.color) body.rgb_color = f.color.rgb
    else if (f.color) body.color_temp_kelvin = kelvinFor(b, f.color.kelvin)
    return { service: 'turn_on', body }
  }

  function complete(b: Bulb, p: Patch): Full {
    const base = b.want ?? b.known ?? b.reading?.full ?? null
    const from = base?.on ? base : null
    const pct = p.pct ?? from?.pct ?? b.lit.pct ?? null
    const color = p.color ?? from?.color ?? b.lit.color ?? null
    return { on: p.state === 'on', pct, color }
  }

  function setWant(b: Bulb, target: Full, resends: number) {
    b.want = target
    b.dirty = true
    b.resends = resends
    b.guard = null
    remember(b, target)
    pump(b)
    ensureLoop()
  }

  function pump(b: Bulb) {
    if (b.inflight || !b.dirty || !b.want) return
    const now = clock.now()
    const wait = b.lastSendStart + t.minGapMs - now
    if (wait > 0) {
      if (b.pumpTimer === null) b.pumpTimer = clock.setTimeout(() => { b.pumpTimer = null; pump(b) }, wait)
      return
    }
    const target = b.want
    const waiters = b.waiters.splice(0)
    b.inflight = true
    b.dirty = false
    b.lastSendStart = now
    const { service, body } = commandFor(b, target)
    const resend = b.resends > 0
    ha.call(service, body).then(() => {
      b.sentAt = clock.now()
      if (!resend) b.firstSentAt = b.sentAt
      for (const w of waiters) w.resolve()
    }, (err: unknown) => {
      log('send failed', { entity: b.id, target: describe(target), error: (err as Error)?.message ?? String(err) })
      for (const w of waiters) w.reject(err)
      // nothing newer was asked: fall back to what the bulb reports
      if (b.want === target && !b.dirty) b.want = null
    }).finally(() => {
      b.inflight = false
      pump(b)
      ensureLoop()
    })
  }

  function settle(b: Bulb, r: Reading, now: number) {
    const target = b.want!
    b.known = target
    b.want = null
    b.resends = 0
    b.guard = { target, at: r.at, until: now + t.stickyMs }
  }

  function adopt(b: Bulb, r: Reading, why: string) {
    log(why, { entity: b.id, wanted: describe(b.want), got: describe(r.full) })
    b.known = r.full
    b.want = null
    b.resends = 0
    b.guard = null
  }

  function reconcile(b: Bulb, r: Reading, now: number) {
    b.reading = r
    if (b.want) {
      // a newer target has not gone out yet: nothing to judge against
      if (b.inflight || b.dirty) return
      if (r.unavailable) { adopt(b, r, 'unavailable'); return }
      if (matches(r, b.want)) { settle(b, r, now); return }
      const since = now - b.sentAt
      // Has the bulb said anything since it was asked? A report after the first
      // send, or an HA poll Valkyrie asked for after this one. Without either,
      // HA's copy is just old (the office lamp) and proves nothing.
      const heard = r.at > b.firstSentAt || (b.polledAt > b.sentAt && now >= b.polledAt)
      if (heard && since >= t.graceMs) {
        // it has, and it is somewhere else
        if (b.resends < 1) { log('settled elsewhere, sending once more', { entity: b.id, wanted: describe(b.want), got: describe(r.full) }); setWant(b, b.want, 1); return }
        adopt(b, r, 'settled elsewhere twice, showing what it reports')
        return
      }
      if (since >= t.holdMs) {
        if (b.resends < 1) { log('never reported, sending once more', { entity: b.id, wanted: describe(b.want) }); setWant(b, b.want, 1); return }
        adopt(b, r, 'never reported, showing what HA has')
      }
      return
    }
    if (b.guard) {
      if (now >= b.guard.until) b.guard = null
      else if (r.at > b.guard.at && !r.unavailable && !matches(r, b.guard.target)) {
        // an older command's late report, or a bulb that wandered off right after confirming
        const target = b.guard.target
        log('moved after confirming, sending once more', { entity: b.id, wanted: describe(target), got: describe(r.full) })
        setWant(b, target, 1)
        return
      }
    }
    if (!b.known || !matches(r, b.known)) b.known = r.full
    if (!r.unavailable) remember(b, b.known)
  }

  function rowFor(b: Bulb): LightRow {
    const r = b.reading
    const a = r?.attrs ?? {}
    const shown = b.want ?? (b.known && r && matches(r, b.known) ? b.known : r?.full ?? null)
    const exact = !!b.want || shown === b.known
    const on = !!shown?.on
    const color = on ? shown?.color ?? null : null
    const raw = !exact && on ? a : {}
    return {
      entity_id: b.id,
      name: names[b.id] ?? a.friendly_name ?? b.id,
      ...(typeof a.friendly_name === 'string' ? { friendly_name: a.friendly_name } : {}),
      on,
      unavailable: r ? r.unavailable : true,
      brightness: on && shown?.pct != null ? apiBrightness(shown.pct) : null,
      rgb_color: color && 'rgb' in color ? color.rgb : Array.isArray(raw.rgb_color) ? raw.rgb_color as RGB : null,
      color_temp_kelvin: color && 'kelvin' in color ? color.kelvin : null,
      color_mode: color ? ('rgb' in color ? 'rgb' : 'color_temp') : on && typeof a.color_mode === 'string' ? a.color_mode : null,
      supported_color_modes: Array.isArray(a.supported_color_modes) ? a.supported_color_modes : [],
      min_kelvin: typeof a.min_color_temp_kelvin === 'number' ? a.min_color_temp_kelvin : null,
      max_kelvin: typeof a.max_color_temp_kelvin === 'number' ? a.max_color_temp_kelvin : null,
      pending: !!b.want,
    }
  }

  const rows = () => all().map(rowFor)
  const haveRead = () => lastReadAt > -Infinity

  async function readNow(): Promise<void> {
    const states = await ha.states()
    o.onStates?.(states)
    const byId = new Map(states.map((s) => [s.entity_id, s]))
    const now = clock.now()
    lastReadAt = now
    for (const b of all()) reconcile(b, readingOf(byId.get(b.id)), now)
  }

  /** One HA read shared by everyone asking at once; `fresh` skips the reuse window. */
  function read(fresh = false): Promise<void> {
    if (reading) return reading
    if (!fresh && clock.now() - lastReadAt < t.readTtlMs) return Promise.resolve()
    reading = readNow().finally(() => { reading = null })
    return reading
  }

  const busy = (b: Bulb) => !!b.want || b.inflight || (!!b.guard && clock.now() < b.guard.until)

  function ensureLoop() {
    if (loopTimer !== null || !all().some(busy)) return
    const wait = readFailures > 0 ? Math.min(10_000, t.verifyMs * 2 ** readFailures) : t.verifyMs
    loopTimer = clock.setTimeout(() => { void tick() }, wait)
  }

  async function tick() {
    try {
      await read(true)
      readFailures = 0
      await maybeRefresh()
    } catch {
      readFailures = Math.min(4, readFailures + 1)
    } finally {
      loopTimer = null
      ensureLoop()
    }
  }

  // A bulb that has not confirmed a couple of seconds after its send is most
  // likely the office lamp waiting on HA's 30 s poll. Asking HA to poll now
  // reads the bulbs; it sends them nothing.
  async function maybeRefresh() {
    if (!refreshOn) return
    const now = clock.now()
    if (now - lastRefreshAt < t.refreshGapMs) return
    const ids = all().filter((b) => b.want && !b.inflight && !b.dirty && now - b.sentAt >= t.refreshAfterMs).map((b) => b.id)
    if (!ids.length) return
    lastRefreshAt = now
    try {
      await ha.refresh(ids)
      const at = clock.now() + t.pollSettleMs
      for (const id of ids) bulbs.get(id)!.polledAt = at
    } catch (err) {
      if (!refreshWarned) { refreshWarned = true; log('update_entity failed, waiting on HA\'s own poll', (err as Error)?.message ?? String(err)) }
    }
  }

  return {
    /** Every bulb as the UI should show it: a pending target over the bulb's report. fresh: past the reuse window. */
    async lights(fresh = false): Promise<LightRow[]> {
      await read(fresh)
      return rows()
    },
    /** The last rows, for when HA does not answer. */
    lastRows(): LightRow[] | null {
      return haveRead() ? rows() : null
    },
    /** Resolves when the send carrying this patch is accepted by HA; rejects when that send fails. */
    async submit(id: string, p: Patch): Promise<void> {
      const b = bulbs.get(id)
      if (!b) throw new Error(`unknown light ${id}`)
      // The first command after a start learns the bulb first, so it completes from a real state.
      if (!haveRead()) await read(true).catch(() => null)
      const target = complete(b, p)
      return new Promise<void>((resolve, reject) => {
        b.waiters.push({ resolve, reject })
        setWant(b, target, 0)
      })
    },
    /** test hook: a bulb's internal state */
    inspect(id: string) {
      const b = bulbs.get(id)!
      return { want: b.want, known: b.known, lit: { ...b.lit }, resends: b.resends, inflight: b.inflight, dirty: b.dirty, guard: b.guard }
    },
    /** test hook: stop every timer */
    stop() {
      if (loopTimer !== null) clock.clearTimeout(loopTimer)
      loopTimer = null
      for (const b of all()) if (b.pumpTimer !== null) { clock.clearTimeout(b.pumpTimer); b.pumpTimer = null }
    },
  }
}

// ---------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------

// The sun and the automations as of the engine's last HA read (the light schedule's, at the end of this file)
let haSeen: { sun: HAState | null; autos: HAState[] } = { sun: null, autos: [] }

const engine = createLightEngine({
  lights: LIGHTS,
  names: DISPLAY_NAMES,
  onStates: (states) => {
    haSeen = { sun: states.find((s) => s.entity_id === 'sun.sun') ?? null, autos: states.filter((s) => s.entity_id?.startsWith('automation.')) }
  },
  ha: {
    states: async () => await haRequest('GET', '/api/states') as HAState[],
    call: async (service, body) => { await haRequest('POST', `/api/services/light/${service}`, body) },
    refresh: async (entities) => { await haRequest('POST', '/api/services/homeassistant/update_entity', { entity_id: entities }) },
  },
})

// The bulbs following thor's main monitor (screenSync.ts). thor posts the
// frames; everything about when a bulb gets a command lives there.
const screenSync = createScreenSync({
  rows: () => engine.lights(),
  submit: (id, p) => engine.submit(id, p),
})

router.get('/lights', async (_req, res) => {
  try {
    res.json(await engine.lights())
  } catch (err) {
    // The last rows beat a 503 that blanks the page: the client can tell the
    // difference from the timestamps it already polls on. Raven has none of
    // those, so the header says it.
    const rows = engine.lastRows()
    if (rows) return res.set('x-lights-stale', '1').json(rows)
    res.status(503).json({ error: 'HA unreachable', detail: (err as Error).message })
  }
})

const isRgb = (v: unknown): v is unknown[] => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(Number(n)))

router.post('/lights/turn', async (req, res) => {
  const { entity_id, state, brightness, rgb_color, color_temp_kelvin } = req.body ?? {}
  const entities: string[] = Array.isArray(entity_id) ? entity_id : [entity_id]
  if (!entities.length || entities.some((e) => !LIGHTS.includes(e))) {
    return res.status(400).json({ error: 'invalid entity_id' })
  }
  if (state !== 'on' && state !== 'off') {
    return res.status(400).json({ error: 'state must be on or off' })
  }
  if (rgb_color !== undefined && typeof color_temp_kelvin === 'number') {
    return res.status(400).json({ error: 'send rgb_color or color_temp_kelvin, not both' })
  }

  // brightness is the API's 0-255 (round(pct * 2.55)); the engine works in the bulb's percent
  const patch: Patch = { state }
  if (state === 'on') {
    if (typeof brightness === 'number' && Number.isFinite(brightness)) patch.pct = pctFromApi(Math.max(1, brightness))
    if (isRgb(rgb_color)) patch.color = { rgb: rgb_color.map((n) => clamp(Math.round(Number(n)), 0, 255)) as RGB }
    else if (typeof color_temp_kelvin === 'number' && Number.isFinite(color_temp_kelvin)) patch.color = { kelvin: color_temp_kelvin }
  }

  // A bulb changed by hand leaves a running screen sync and keeps the change.
  screenSync.release(entities)

  // Follow the sun: a plain on for a bulb that is off comes on where the sun says; a percent or a color is
  // Brendon's own, and follow-the-sun leaves that bulb until it is next switched on.
  const patches = new Map<string, Patch>(entities.map((e) => [e, patch]))
  if (state === 'on' && (patch.pct !== undefined || patch.color)) follow?.manual(entities)
  else if (state === 'on' && follow) {
    const now = await engine.lights().catch(() => null)
    for (const e of entities) {
      const row = now?.find((r) => r.entity_id === e)
      if (!row || row.on) continue
      const p = await follow.turnOn(row).catch(() => null)
      if (p) patches.set(e, p)
    }
  }

  // Per bulb: each completes the patch from its own target, so a preset keeps
  // every bulb at its own level, and each has its own queue.
  const results = await Promise.allSettled(entities.map((e) => engine.submit(e, patches.get(e)!)))

  const failed = results
    .map((r, i) => (r.status === 'rejected' ? entities[i] : null))
    .filter((e): e is string => e !== null)

  if (failed.length === entities.length) {
    const first = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
    return res.status(503).json({ error: 'HA call failed', detail: first ? String(first.reason?.message ?? first.reason) : 'unknown' })
  }
  // A partial failure is reported, not rolled back: the bulbs that obeyed
  // should stay where the user put them.
  res.json({ ok: true, ...(failed.length ? { failed } : {}) })
})

const unit = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? clamp(v, 0, 1) : null

router.get('/lights/screen', (_req, res) => {
  res.json(screenSync.status())
})

router.post('/lights/screen/frame', async (req, res) => {
  const { rgb, sat, level } = req.body ?? {}
  const s = unit(sat)
  const l = unit(level)
  if (!isRgb(rgb) || s == null || l == null) {
    return res.status(400).json({ error: 'send rgb [r, g, b], sat 0-1 and level 0-1' })
  }
  try {
    await screenSync.frame({ rgb: rgb.map((n) => clamp(Math.round(Number(n)), 0, 255)) as RGB, sat: s, level: l })
    const st = screenSync.status()
    res.json({ ok: true, active: st.active, bulbs: st.bulbs.length })
  } catch (err) {
    res.status(503).json({ error: 'HA unreachable', detail: (err as Error).message })
  }
})

router.post('/lights/screen/stop', async (_req, res) => {
  await screenSync.stop('thor ended the sync')
  res.json({ ok: true })
})

// ---------------------------------------------------------------------------
// Sunrises: one-time Home Assistant automations that ramp a bulb up by a wake
// time (lib/sunrise.ts builds them; Raven's light_sunrise plans them). They
// live in HA's own automation config, one id per light per date, so they run
// with Valkyrie down. Saving an id again replaces that one; HA reloads only it.
// ---------------------------------------------------------------------------

export type SunriseRow = {
  id: string
  /** the automation's entity id */
  automation: string
  /** enabled: a sunrise switches itself off when it is done or when the light was changed by hand during it */
  on: boolean
  running: boolean
  /** when it was last switched on or off (HA's last_changed, which every HA restart also sets) */
  changedAt: string | null
  lastTriggered: string | null
  /** what it does; null when its config cannot be read as a sunrise */
  sunrise: SunriseMeta | null
  /** it carries this feature's facts block (made by Valkyrie, not by hand) */
  own: boolean
  /** an off one: how its run ended, from the line it wrote in HA's logbook; null with no such line */
  outcome: SunriseOutcome
}
/** missed: it ran, but the light was not on at the end (unavailable all along) */
export type SunriseOutcome = 'finished' | 'stopped' | 'missed' | null

const automationPath = (id: string) => `/api/config/automation/config/${id}`
const haStates = async () => await haRequest('GET', '/api/states') as HAState[]
const automationOf = (states: HAState[], id: string) =>
  states.find((s) => s.entity_id?.startsWith('automation.') && s.attributes?.id === id)

/**
 * The last "finished:", "missed:" or "stopped ..." line the sunrise wrote in HA's logbook, from its start to well past
 * its window. HA's last_changed cannot tell: every restart sets it anew. A sunrise saved before 2026-11-30 wrote
 * "finished" even with every send failed, so a "finished" also needs the light on at that moment, from HA's history.
 */
async function sunriseOutcome(automation: string, m: SunriseMeta): Promise<SunriseOutcome> {
  const from = new Date(nyInstant(m.date, m.start) - 60_000).toISOString()
  const to = new Date(nyInstant(m.date, sunriseWindowEnd(m.end)) + 30 * 60_000).toISOString()
  const r = await haFetch('GET', `/api/logbook/${encodeURIComponent(from)}?entity=${encodeURIComponent(automation)}&end_time=${encodeURIComponent(to)}`, undefined, HA_TIMEOUT_MS)
  if (r.status !== 200) return null
  const entries = JSON.parse(r.text) as { message?: unknown; when?: unknown }[]
  for (let i = entries.length - 1; i >= 0; i--) {
    const line = typeof entries[i]?.message === 'string' ? entries[i].message as string : ''
    if (line.startsWith('missed:')) return 'missed'
    if (line.startsWith('stopped ')) return 'stopped'
    if (line.startsWith('finished:')) {
      const when = entries[i].when
      const state = typeof when === 'string' ? await lightStateAt(m.entity, from, when).catch(() => null) : null
      return state && state !== 'on' ? 'missed' : 'finished'
    }
  }
  return null
}

/** The light's state in HA's history at an instant (the last change at or before it); null when HA has none. */
async function lightStateAt(entity: string, from: string, at: string): Promise<string | null> {
  const r = await haFetch('GET', `/api/history/period/${encodeURIComponent(from)}?filter_entity_id=${encodeURIComponent(entity)}`
    + `&end_time=${encodeURIComponent(at)}&minimal_response&no_attributes`, undefined, HA_TIMEOUT_MS)
  if (r.status !== 200) return null
  const rows = (JSON.parse(r.text) as { state?: unknown }[][])[0] ?? []
  const last = rows[rows.length - 1]
  return typeof last?.state === 'string' ? last.state : null
}

async function automationConfig(id: string): Promise<Record<string, unknown> | null> {
  const r = await haFetch('GET', automationPath(id), undefined, HA_TIMEOUT_MS)
  if (r.status === 404) return null
  if (r.status !== 200) throw new Error(`HA GET ${automationPath(id)} -> ${r.status} ${r.text}`.trim())
  return JSON.parse(r.text) as Record<string, unknown>
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * HA reloads a saved automation after it answers, and a reloaded automation keeps the on or off it had: a sunrise
 * that switched itself off when it finished would stay off. So wait for the reload (the state is written anew),
 * then switch it on. True when it is on. The wait has a deadline, not a count of reads: with the reads and the save
 * before it, the route answers inside Raven's 60 s.
 */
const SUNRISE_ENABLE_MS = 10_000
async function enableSunrise(id: string, before: string | null): Promise<boolean> {
  const until = Date.now() + SUNRISE_ENABLE_MS
  let s: HAState | undefined
  while (Date.now() < until) {
    await pause(500)
    const r = await haFetch('GET', '/api/states', undefined, Math.max(500, Math.min(HA_TIMEOUT_MS, until - Date.now())))
    if (r.status !== 200) throw new Error(`HA GET /api/states -> ${r.status} ${r.text}`.trim())
    s = automationOf(JSON.parse(r.text) as HAState[], id)
    if (s && s.last_updated !== before) break
  }
  if (!s) return false
  if (s.state !== 'on') await haRequest('POST', '/api/services/automation/turn_on', { entity_id: s.entity_id })
  return true
}

router.get('/lights/sunrises', async (_req, res) => {
  try {
    const autos = (await haStates()).filter((s) => s.entity_id?.startsWith('automation.') && SUNRISE_ID_RE.test(String(s.attributes?.id ?? '')))
    const sunrises: SunriseRow[] = await Promise.all(autos.map(async (s) => {
      const id = String(s.attributes!.id)
      const config = await automationConfig(id).catch(() => null)
      const sunrise = config ? sunriseOf(config) : null
      const on = s.state === 'on'
      return {
        id,
        automation: s.entity_id!,
        on,
        running: Number(s.attributes?.current) > 0,
        changedAt: s.last_changed ?? null,
        lastTriggered: typeof s.attributes?.last_triggered === 'string' ? s.attributes.last_triggered : null,
        sunrise,
        own: ownSunrise(config),
        outcome: !on && sunrise ? await sunriseOutcome(s.entity_id!, sunrise).catch(() => null) : null,
      }
    }))
    const key = (r: SunriseRow) => (r.sunrise ? `${r.sunrise.date}T${r.sunrise.start}` : `~${r.id}`)
    res.json({ sunrises: sunrises.sort((a, b) => key(a).localeCompare(key(b))) })
  } catch (err) {
    res.status(503).json({ error: 'HA unreachable', detail: (err as Error).message })
  }
})

// body: { sunrise: SunriseMeta }. The automation is always built here, from those facts, never taken whole from a caller.
router.post('/lights/sunrise', async (req, res) => {
  let m: SunriseMeta
  try {
    m = checkSunrise(req.body?.sunrise, LIGHTS)
  } catch (err) {
    if (err instanceof SunriseError) return res.status(400).json({ error: err.message })
    throw err
  }
  try {
    res.json(await saveSunrise(m))
  } catch (err) {
    res.status(503).json({ error: 'HA did not take the sunrise', detail: (err as Error).message })
  }
})

type Saved = { ok: true; id: string; replaced: boolean; replacedKind: 'default' | 'one-time' | null; enabled: boolean; sunrise: SunriseMeta; warning?: string }

/** Save a checked sunrise in HA and switch it on. Throws when HA did not take it; saved but not on is ok with enabled false. */
async function saveSunrise(m0: SunriseMeta): Promise<Saved> {
  // the light's own name names the id, so one light has one sunrise per date whoever asks
  const row = (await engine.lights()).find((r) => r.entity_id === m0.entity)
  const m = { ...m0, light: row?.name ?? m0.light }
  const id = sunriseId(m.light, m.date)
  const old = await automationConfig(id)
  const replaced = old !== null
  const replacedKind = !old ? null : sunriseOf(old)?.kind === 'default' ? 'default' : 'one-time'
  const before = automationOf(await haStates(), id)?.last_updated ?? null
  await haRequest('POST', automationPath(id), buildSunrise(m))
  // saved: from here a failure only means HA has not switched it on
  try {
    return { ok: true, id, replaced, replacedKind, enabled: await enableSunrise(id, before), sunrise: m }
  } catch (err) {
    return { ok: true, id, replaced, replacedKind, enabled: false, sunrise: m, warning: `switching it on failed: ${(err as Error).message}` }
  }
}

// Deleting a running sunrise stops it where it is: the light keeps its last step.
router.delete('/lights/sunrise/:id', async (req, res) => {
  const id = String(req.params.id)
  if (!SUNRISE_ID_RE.test(id)) return res.status(400).json({ error: `${id} is not a sunrise id (sunrise_<light>_<YYYY>_<MM>_<DD>)` })
  try {
    const config = await automationConfig(id)
    if (!config) return res.status(404).json({ error: `no sunrise ${id}` })
    const wasRunning = Number(automationOf(await haStates(), id)?.attributes?.current) > 0
    await haRequest('DELETE', automationPath(id))
    res.json({ ok: true, id, wasRunning, sunrise: sunriseOf(config) })
  } catch (err) {
    res.status(503).json({ error: 'HA did not remove the sunrise', detail: (err as Error).message })
  }
})

// ---------------------------------------------------------------------------
// The standing light schedule (lib/lightSchedule.ts): a default sunrise every
// morning, follow the sun (lib/lightFollow.ts), and every light off at sleep
// time. The schedule itself is kept in Valkyrie's data (lights.sqlite). The
// default sunrises and sleep time are HA automations built from it, so they
// run with Valkyrie down; following the sun runs here, through the engine.
// startLightSchedule (index.ts) starts it; until then nothing here runs and
// the turn route sends a plain on as it is.
// ---------------------------------------------------------------------------

let kvDb: Database.Database | null = null
const kvStore = () => (kvDb ??= openDb('lights', 'CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)'))
const kvGet = (k: string): string | null => (kvStore().prepare('SELECT v FROM kv WHERE k = ?').get(k) as { v: string } | undefined)?.v ?? null
const kvSet = (k: string, v: string): void => { kvStore().prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v) }
const SCHEDULE_KEY = 'lights:schedule'
const FOLLOW_KEY = 'lights:follow'
/** the dates the default sunrise has seen to: 'default' it saved one, 'other' a sunrise was there already */
const DEFAULTS_KEY = 'lights:default-sunrises'
type Handled = Record<string, 'default' | 'other'>

const currentSchedule = (): LightSchedule => scheduleOf(kvGet(SCHEDULE_KEY))
function readHandled(): Handled {
  try {
    const v = JSON.parse(kvGet(DEFAULTS_KEY) ?? '{}') as Handled
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}
const slog = (msg: string, data?: unknown) => console.warn(`[lights schedule] ${msg}`, data ?? '')

const sunriseConfigs = new Map<string, { stamp: string; meta: SunriseMeta | null }>()
/** The sunrise an automation state is, read once per change of the state; undefined when HA did not answer. */
async function sunriseMetaOf(a: HAState): Promise<SunriseMeta | null | undefined> {
  const id = String(a.attributes?.id ?? '')
  const stamp = String(a.last_updated ?? '')
  let c = sunriseConfigs.get(id)
  if (!c || c.stamp !== stamp) {
    const config = await automationConfig(id).catch(() => undefined)
    if (config === undefined) return undefined
    c = { stamp, meta: config ? sunriseOf(config) : null }
    sunriseConfigs.set(id, c)
  }
  return c.meta
}

/** A sunrise has this light now: running, or switched on and from 3 minutes before its start to 2 past its window. */
async function sunriseHolds(row: LightRow, now: number): Promise<boolean> {
  const a = automationOf(haSeen.autos, sunriseId(row.name, nyDateOf(now)))
  if (!a || a.state === 'unavailable') return false
  if (Number(a.attributes?.current) > 0) return true
  if (a.state !== 'on') return false
  const m = await sunriseMetaOf(a)
  // not known: leave the light to it this time
  if (m === undefined) return true
  return !!m && now >= nyInstant(m.date, m.start) - 3 * 60_000 && now < nyInstant(m.date, sunriseWindowEnd(m.end)) + 2 * 60_000
}

/** Today's sunrises in HA, for the warnings (lib/lightWatch.ts). */
async function todaysSunrises(now = Date.now()): Promise<WatchSunrise[]> {
  const today = nyDateOf(now)
  const out: WatchSunrise[] = []
  for (const a of haSeen.autos) {
    const id = String(a.attributes?.id ?? '')
    if (!SUNRISE_ID_RE.test(id) || id.slice(-10).replaceAll('_', '-') !== today) continue
    const meta = await sunriseMetaOf(a)
    if (meta) out.push({ id, automation: a.entity_id!, meta, on: a.state === 'on', running: Number(a.attributes?.current) > 0 })
  }
  return out
}

/** HA's Cync entry when it is not loaded, as "<state>: <reason>"; null when it is loaded or there is none. */
async function cyncProblem(): Promise<string | null> {
  const entries = await haRequest('GET', '/api/config/config_entries/entry?domain=cync') as { state?: string; reason?: string | null }[]
  const e = entries[0]
  return !e || e.state === 'loaded' ? null : `${e.state}${e.reason ? `: ${e.reason}` : ''}`
}

let follow: ReturnType<typeof createLightFollow> | null = null

const sunriseLight = async (s: LightSchedule): Promise<string> =>
  (await engine.lights().catch(() => engine.lastRows() ?? [])).find((r) => r.entity_id === s.sunrise.entity)?.name ?? DISPLAY_NAMES[s.sunrise.entity] ?? s.sunrise.entity

/**
 * Save each coming default sunrise (today's while its start is ahead, and tomorrow's) unless that date has a sunrise
 * already; a date seen to once is never done again, so a canceled one stays canceled. Then clear away past ones.
 */
async function ensureDefaults(now = Date.now()): Promise<void> {
  const s = currentSchedule()
  const handled = readHandled()
  const today = nyDateOf(now)
  for (const k of Object.keys(handled)) if (k < today) delete handled[k]
  try {
    if (s.sunrise.on) {
      const name = await sunriseLight(s)
      for (const date of [today, nextDate(today)]) {
        if (handled[date]) continue
        const m = defaultSunrise(s, date, name)
        // never one that would begin partway
        if (!m || nyInstant(date, m.start) <= now) continue
        const old = await automationConfig(sunriseId(name, date))
        if (old) {
          handled[date] = sunriseOf(old)?.kind === 'default' ? 'default' : 'other'
          continue
        }
        const r = await saveSunrise(m)
        handled[date] = 'default'
        slog('saved the default sunrise', { id: r.id, start: m.start, end: m.end, enabled: r.enabled, warning: r.warning })
      }
    }
  } finally {
    kvSet(DEFAULTS_KEY, JSON.stringify(handled))
  }
  // a default sunrise from before today goes: one a day would pile up in HA
  for (const a of haSeen.autos) {
    const id = String(a.attributes?.id ?? '')
    if (!SUNRISE_ID_RE.test(id) || Number(a.attributes?.current) > 0 || id.slice(-10).replaceAll('_', '-') >= today) continue
    const config = await automationConfig(id).catch(() => null)
    if (config && ownSunrise(config) && sunriseOf(config)?.kind === 'default') {
      await haRequest('DELETE', automationPath(id)).then(() => slog('removed a past default sunrise', id), () => null)
    }
  }
}

/** The parts of a sunrise the schedule decides: a saved default that differs in one was built from another schedule. */
const RAMP_KEYS = ['entity', 'date', 'start', 'end', 'armed', 'fromPercent', 'toPercent', 'fromKelvin', 'toKelvin'] as const
const sameRamp = (a: SunriseMeta, b: SunriseMeta) => RAMP_KEYS.every((k) => a[k] === b[k])

/**
 * After the schedule changed: the default sunrises already saved that have not begun take the new times, or go.
 * onlyChanged (the standing pass every 10 minutes): only a saved default that differs from what the schedule makes
 * now is saved again (a new build's schedule default, such as the 2026-12-15 end kelvin, reaches the ones in HA), and
 * none is removed.
 */
async function reapplyDefaults(s: LightSchedule, now = Date.now(), onlyChanged = false): Promise<void> {
  if (onlyChanged && !s.sunrise.on) return
  const handled = readHandled()
  const name = await sunriseLight(s)
  const today = nyDateOf(now)
  try {
    for (const date of [today, nextDate(today)]) {
      if (handled[date] !== 'default') continue
      const id = sunriseId(name, date)
      const config = await automationConfig(id)
      const old = config ? sunriseOf(config) : null
      // canceled, or a one-time sunrise took its place
      if (!config || !old || old.kind !== 'default') {
        if (config) handled[date] = 'other'
        continue
      }
      const st = automationOf(await haStates(), id)
      if (Number(st?.attributes?.current) > 0 || now >= nyInstant(date, old.start) - 60_000) continue
      const m = s.sunrise.on ? defaultSunrise(s, date, name) : null
      if (onlyChanged) {
        if (m && nyInstant(date, m.start) > now && !sameRamp(old, m)) {
          const r = await saveSunrise(m)
          slog('saved a default sunrise again as the schedule makes it now', { id: r.id, toKelvin: m.toKelvin, was: old.toKelvin })
        }
        continue
      }
      if (m && nyInstant(date, m.start) > now) {
        await saveSunrise(m)
      } else {
        await haRequest('DELETE', automationPath(id))
        delete handled[date]
      }
    }
  } finally {
    kvSet(DEFAULTS_KEY, JSON.stringify(handled))
  }
}

/** The sleep-time automation in HA as the schedule says: built anew when its facts differ, removed when sleep time is off. */
async function ensureSleep(): Promise<void> {
  const s = currentSchedule()
  const have = await automationConfig(SLEEP_ID)
  if (!s.sleep.on) {
    if (have) await haRequest('DELETE', automationPath(SLEEP_ID))
    return
  }
  const want = buildSleep(s, LIGHTS)
  if (have && isDeepStrictEqual(sleepFactsOf(have), sleepFactsOf(want))) return
  await haRequest('POST', automationPath(SLEEP_ID), want)
  slog('saved the sleep-time automation', { weeknight: s.sleep.weeknight, weekend: s.sleep.weekend })
}

/**
 * A sunrise of ours, switched on and more than 5 minutes from its start, that an older builder made is saved again
 * as this one makes it (the 2026-11-30 fixes reach the ones already in HA). A reload keeps it on.
 */
async function refreshSunrises(now = Date.now()): Promise<void> {
  for (const a of haSeen.autos) {
    const id = String(a.attributes?.id ?? '')
    if (!SUNRISE_ID_RE.test(id) || a.state !== 'on' || Number(a.attributes?.current) > 0) continue
    const config = await automationConfig(id)
    const m = config && ownSunrise(config) ? sunriseOf(config) : null
    if (!m || now >= nyInstant(m.date, m.start) - 5 * 60_000) continue
    const want = buildSunrise(m)
    if (isDeepStrictEqual(config, want)) continue
    await haRequest('POST', automationPath(id), want)
    slog('saved a sunrise again with the current builder', id)
  }
}

/** The standing pass (every 10 minutes, and 5 s after start); exported for the smoke test. */
export async function ensureStanding(): Promise<string[]> {
  const failed: string[] = []
  await ensureSleep().catch((e: Error) => { failed.push(`sleep time: ${e.message}`); slog('sleep time not saved', e.message) })
  await ensureDefaults().catch((e: Error) => { failed.push(`default sunrise: ${e.message}`); slog('default sunrise not saved', e.message) })
  await reapplyDefaults(currentSchedule(), Date.now(), true)
    .catch((e: Error) => { failed.push(`default sunrise update: ${e.message}`); slog('default sunrise not updated', e.message) })
  await refreshSunrises().catch((e: Error) => { failed.push(`sunrise update: ${e.message}`); slog('sunrise not updated', e.message) })
  return failed
}

// Signing Cync in again on its own (lib/cyncReauth.ts): the stored password, and the code Cync mails, read by
// scripts/cyncCode.py from the mailbox. CYNC_AUTH_FILE and CYNC_CODE_SCRIPT point elsewhere in a test.
const CYNC_AUTH_FILE = process.env.CYNC_AUTH_FILE || '/home/brendon/.config/valkyrie/cync-auth.json'
const CYNC_CODE_SCRIPT = process.env.CYNC_CODE_SCRIPT || fileURLToPath(new URL('../../scripts/cyncCode.py', import.meta.url))

function cyncSecret(): CyncSecret | null {
  try {
    const v = JSON.parse(readFileSync(CYNC_AUTH_FILE, 'utf8')) as Partial<CyncSecret>
    return typeof v.email === 'string' && typeof v.password === 'string' ? { email: v.email, password: v.password } : null
  } catch {
    return null
  }
}

/** HA's open config flows; its REST API has no list of them, so over the websocket */
function haFlows(): Promise<CyncFlow[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${getConfig().ha_url.replace(/^http/, 'ws')}/api/websocket`)
    const timer = setTimeout(() => { ws.close(); reject(new Error('HA websocket timed out')) }, HA_TIMEOUT_MS)
    const done = (f: () => void) => { clearTimeout(timer); ws.close(); f() }
    ws.onerror = () => done(() => reject(new Error('HA websocket failed')))
    ws.onmessage = (m) => {
      const d = JSON.parse(String(m.data)) as { type?: string; id?: number; success?: boolean; result?: CyncFlow[] }
      if (d.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: makeToken() }))
      else if (d.type === 'auth_ok') ws.send(JSON.stringify({ id: 1, type: 'config_entries/flow/progress' }))
      else if (d.type === 'auth_invalid') done(() => reject(new Error('HA refused the token')))
      else if (d.id === 1) done(() => (d.success === false ? reject(new Error('HA would not list its flows')) : resolve(d.result ?? [])))
    }
  })
}

/** The code Cync mailed after since (unix seconds), waiting up to 4 minutes; null when none came. */
function cyncMailCode(since: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('python3', [CYNC_CODE_SCRIPT, '--since', String(since), '--wait', '240'], { timeout: 270_000 }, (err, stdout, stderr) => {
      const code = String(stdout ?? '').trim()
      if (/^\d{6}$/.test(code)) return resolve(code)
      slog('no Cync code from the mail', (stderr || (err as Error | null)?.message || '').toString().trim().slice(0, 200))
      resolve(null)
    })
  })
}

/** Sign Cync in again now (the watch calls it; exported for a live probe) */
export const signCyncIn = () => cyncReauth({
  ha: (method, path, body) => haFetch(method, path, body, 30_000),
  flows: haFlows,
  secret: cyncSecret,
  mailCode: cyncMailCode,
  now: () => Date.now(),
  pause: async (ms) => { await pause(ms) },
})

const WARNED_KEY = 'lights:warned'
let watch: ReturnType<typeof createLightWatch> | null = null

/** Start following the sun and keeping the default sunrises and sleep time in HA. */
export function startLightSchedule(): void {
  if (follow) return
  follow = createLightFollow({
    rows: (fresh) => engine.lights(fresh),
    submit: (id, p) => engine.submit(id, p),
    lit: (id) => engine.inspect(id).lit,
    poll: async (ids) => {
      await haRequest('POST', '/api/services/homeassistant/update_entity', { entity_id: ids })
      await pause(2_000)
    },
    screenBulbs: () => { const st = screenSync.status(); return st.active ? st.bulbs : [] },
    sun: () => sunFacts(haSeen.sun),
    sunriseHolds,
    schedule: currentSchedule,
    load: () => kvGet(FOLLOW_KEY),
    save: (v) => kvSet(FOLLOW_KEY, v),
    now: () => Date.now(),
  })
  const f = follow
  const tick = () => { f.tick().catch((e: Error) => slog('follow tick failed', e.message)) }
  setInterval(tick, 10_000).unref()
  setTimeout(tick, 2_000).unref()
  setTimeout(() => { void ensureStanding() }, 5_000).unref()
  setInterval(() => { void ensureStanding() }, 10 * 60_000).unref()

  // inbox warnings: a light unavailable, a sunrise that cannot run or did not reach its light
  watch = createLightWatch({
    rows: () => engine.lights(),
    sunrises: () => todaysSunrises(),
    outcome: (s) => sunriseOutcome(s.automation, s.meta),
    cyncProblem,
    reauth: signCyncIn,
    post: async (p) => {
      const { postInbox } = await import('../lib/inboxStore.js')
      await postInbox({ source: 'lights', ...p })
    },
    resolve: (tag) => { void import('../lib/inboxStore.js').then((m) => m.resolveInbox('lights', tag)) },
    load: () => kvGet(WARNED_KEY),
    save: (v) => kvSet(WARNED_KEY, v),
    now: () => Date.now(),
    log: slog,
  })
  const w = watch
  const watchTick = () => { w.tick().catch((e: Error) => slog('watch tick failed', e.message)) }
  setInterval(watchTick, 60_000).unref()
  setTimeout(watchTick, 15_000).unref()
}

const hm12 = (hm: string) => { const h = Number(hm.slice(0, 2)); return `${h % 12 || 12}:${hm.slice(3, 5)} ${h < 12 ? 'AM' : 'PM'}` }

/** The schedule and what it is doing now, for the lights tool. */
async function scheduleView(now = Date.now()) {
  const s = currentSchedule()
  const rows = await engine.lights().catch(() => engine.lastRows() ?? [])
  const name = rows.find((r) => r.entity_id === s.sunrise.entity)?.name ?? DISPLAY_NAMES[s.sunrise.entity] ?? s.sunrise.entity
  const handled = readHandled()
  const today = nyDateOf(now)
  const mornings: Record<string, unknown>[] = []
  for (const date of [today, nextDate(today)]) {
    const m = defaultSunrise(s, date, name)
    if (date === today && m && nyInstant(date, m.end) <= now) continue
    const config = await automationConfig(sunriseId(name, date)).catch(() => undefined)
    const there = config ? sunriseOf(config) : null
    const runs = config === undefined ? 'not known: Home Assistant did not answer'
      : there?.kind === 'default' ? 'the default'
        : there ? 'a one-time sunrise in its place'
          : !s.sunrise.on ? 'none: the default sunrise is off'
            : handled[date] ? 'none: canceled for this date'
              : !m ? 'none: no default this date (a clock change)'
                : nyInstant(date, m.start) <= now ? 'none: its start passed before it was saved'
                  : 'the default (Valkyrie saves it in Home Assistant a day ahead)'
    mornings.push({
      date, light: name,
      default: m ? { start: m.start, end: m.end, from: `${m.fromPercent}% ${m.fromKelvin}K`, to: `${m.toPercent}% ${m.toKelvin}K` } : null,
      runs,
      ...(there ? { set: { start: there.start, end: there.end, kind: there.kind ?? 'one-time', from: `${there.fromPercent}% ${there.fromKelvin}K`, to: `${there.toPercent}% ${there.toKelvin}K` } } : {}),
    })
  }
  const sun = sunFacts(haSeen.sun)
  const t = follow?.target(now) ?? null
  const sleepAuto = haSeen.autos.find((a) => a.attributes?.id === SLEEP_ID)
  return {
    schedule: s,
    sunrise: {
      on: s.sunrise.on, light: name,
      words: `${name}, ${s.sunrise.minutes}-minute ramp from ${DEFAULT_RAMP.fromPercent}% ${DEFAULT_RAMP.fromKelvin}K to ${DEFAULT_RAMP.toPercent}% `
        + `${s.sunrise.endKelvin}K, ending ${hm12(s.sunrise.weekday)} ET Mon-Fri and ${hm12(s.sunrise.weekend)} ET Sat-Sun`,
      mornings,
    },
    follow: {
      on: s.follow.on, running: !!follow,
      now: !t ? null : t.mode === 'day' ? { mode: 'day' as const, kelvin: t.kelvin } : { mode: 'night' as const, percent: t.percent, rgb: t.rgb, bedtime: new Date(t.bedtime).toISOString() },
      sun: sun ? { up: sun.up, sunrise: new Date(sun.rise).toISOString(), sunset: new Date(sun.set).toISOString() } : null,
      lights: follow ? follow.status(rows) : [],
    },
    sleep: {
      on: s.sleep.on,
      words: `every light off at ${hm12(s.sleep.weeknight)} ET Sun-Thu nights and ${hm12(s.sleep.weekend)} ET Fri-Sat nights`,
      next: s.sleep.on ? new Date(nextSleep(s, now)).toISOString() : null,
      automation: sleepAuto ? { entity: sleepAuto.entity_id, state: sleepAuto.state } : null,
    },
  }
}
export type ScheduleView = Awaited<ReturnType<typeof scheduleView>>

router.get('/lights/schedule', async (_req, res) => {
  try {
    res.json(await scheduleView())
  } catch (err) {
    res.status(503).json({ error: 'the schedule could not be read', detail: (err as Error).message })
  }
})

// body: the parts to change, { sunrise?: {on, weekday, weekend, minutes, endKelvin}, follow?: {on}, sleep?: {on, weeknight, weekend} }
router.post('/lights/schedule', async (req, res) => {
  let next: LightSchedule
  try {
    next = mergeSchedule(currentSchedule(), req.body, LIGHTS)
  } catch (err) {
    if (err instanceof ScheduleError) return res.status(400).json({ error: err.message })
    throw err
  }
  kvSet(SCHEDULE_KEY, JSON.stringify(next))
  const failed: string[] = []
  await reapplyDefaults(next).catch((e: Error) => { failed.push(`default sunrises: ${e.message}`) })
  failed.push(...await ensureStanding())
  if (follow) void follow.tick().catch(() => null)
  try {
    res.json({ ok: true, ...(failed.length ? { warning: `saved, but Home Assistant did not take all of it: ${failed.join('; ')}` } : {}), ...await scheduleView() })
  } catch (err) {
    res.json({ ok: true, warning: `saved; the schedule could not be read back: ${(err as Error).message}` })
  }
})

// A light set by hand is left alone until it is next switched on (lib/lightFollow.ts); this hands it back to the sun
// now. body: { entity_id: one light or a list }. Returns the schedule as GET /lights/schedule does.
router.post('/lights/follow/resume', async (req, res) => {
  const { entity_id } = req.body ?? {}
  const entities: unknown[] = Array.isArray(entity_id) ? entity_id : [entity_id]
  if (!entities.length || entities.some((e) => typeof e !== 'string' || !LIGHTS.includes(e))) {
    return res.status(400).json({ error: 'invalid entity_id' })
  }
  if (!follow) return res.status(503).json({ error: 'follow the sun is not running yet' })
  const resumed = follow.resume(entities as string[])
  // the sun's color now, not on the next 10 s tick
  await follow.tick().catch(() => null)
  try {
    res.json({ ok: true, resumed, ...await scheduleView() })
  } catch (err) {
    res.json({ ok: true, resumed, warning: `resumed; the schedule could not be read back: ${(err as Error).message}` })
  }
})

export default router
