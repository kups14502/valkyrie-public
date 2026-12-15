import { checkSunrise, hmBefore, nyInstant, realHm, SUNRISE_MINUTES, SUNRISE_VERSION, type SunriseMeta } from './sunrise.js'

// Brendon's standing light schedule (asked for 2026-11-29). Pure: no Home
// Assistant, no clock. routes/lights.ts runs it:
// - a default sunrise on one light every morning, at one wake time on weekdays
//   and another on weekends. Each date's one is saved in HA as a sunrise
//   (lib/sunrise.ts, kind 'default') a day ahead, so it runs with Valkyrie
//   down. A one-time sunrise for that light and date has the same id and
//   takes its place; a canceled one is not put back.
// - follow the sun (lib/lightFollow.ts): a light that is on gets a white that
//   moves with the sun by day (Warm at sunrise and sunset, Cool at solar
//   noon), and after sunset an amber at full brightness that fades through
//   orange into a dim deep red by sleep time, where it stays until sunrise
// - sleep time: an HA automation switches every light off at one time on
//   weeknights and another on weekend nights
//
// The sun's times are HA's own sun.sun (New York, from HA's location).

export type RGB = [number, number, number]

export type LightSchedule = {
  version: 1
  /**
   * the daily default sunrise: wake times (HH:mm, the ramp ends there) on Mon-Fri and on Sat-Sun mornings; endKelvin
   * the white it ends on (it starts at DEFAULT_RAMP's 1% 2200K and ends at 100% endKelvin)
   */
  sunrise: { on: boolean; entity: string; weekday: string; weekend: string; minutes: number; endKelvin: number }
  /** lights that are on follow the sun: a white by day, amber fading into a dim deep red by night */
  follow: {
    on: boolean
    /** at sunrise and sunset */
    warmKelvin: number
    /** at solar noon */
    coolKelvin: number
    /** at sunset */
    nightFrom: { rgb: RGB; percent: number }
    /** at sleep time, and on until sunrise */
    nightTo: { rgb: RGB; percent: number }
  }
  /** every light off: weeknight on Mon-Fri mornings (Sun-Thu nights), weekend on Sat-Sun mornings (Fri-Sat nights) */
  sleep: { on: boolean; weeknight: string; weekend: string }
}

export const DEFAULT_SCHEDULE: LightSchedule = {
  version: 1,
  // ends on a warm yellow, not the Cool white (Brendon, 2026-12-15: "less white, more yellow like the sun")
  sunrise: { on: true, entity: 'light.dresser', weekday: '09:00', weekend: '10:00', minutes: 30, endKelvin: 3000 },
  follow: {
    on: true,
    // the app's Warm and Cool presets
    warmKelvin: 2200,
    coolKelvin: 6500,
    // the app's Amber preset
    nightFrom: { rgb: [255, 140, 40], percent: 100 },
    nightTo: { rgb: [255, 0, 0], percent: 10 },
  },
  sleep: { on: true, weeknight: '01:00', weekend: '02:00' },
}

/** Where every default sunrise starts and the brightness it ends at; the white it ends on is the schedule's sunrise.endKelvin. */
export const DEFAULT_RAMP = { fromPercent: 1, toPercent: 100, fromKelvin: 2200 } as const

export class ScheduleError extends Error {}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const isInt = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi
const isRgb = (v: unknown): v is RGB => Array.isArray(v) && v.length === 3 && v.every((n) => isInt(n, 0, 255))

/**
 * base with what patch sets, every field checked: a ScheduleError says which is wrong. A field the patch leaves out
 * keeps base's. lights: the entities a default sunrise can be on.
 */
export function mergeSchedule(base: LightSchedule, patch: unknown, lights?: readonly string[]): LightSchedule {
  const p = isObj(patch) ? patch : {}
  const bad = (what: string): never => { throw new ScheduleError(what) }
  const part = <K extends 'sunrise' | 'follow' | 'sleep'>(k: K): Record<string, unknown> => (isObj(p[k]) ? p[k] as Record<string, unknown> : {})
  const sr = { ...base.sunrise, ...part('sunrise') }
  const fo = { ...base.follow, ...part('follow') }
  const sl = { ...base.sleep, ...part('sleep') }
  if (typeof sr.on !== 'boolean' || typeof fo.on !== 'boolean' || typeof sl.on !== 'boolean') bad('on must be true or false')
  if (typeof sr.entity !== 'string' || !/^light\.[a-z0-9_]+$/.test(sr.entity) || (lights && !lights.includes(sr.entity))) bad('the sunrise light is not one of the lights')
  if (![sr.weekday, sr.weekend].every((t) => typeof t === 'string' && realHm(t))) bad('wake times must be real HH:mm times')
  if (!isInt(sr.minutes, SUNRISE_MINUTES.min, SUNRISE_MINUTES.max)) bad(`the ramp is ${SUNRISE_MINUTES.min} to ${SUNRISE_MINUTES.max} minutes`)
  for (const t of [sr.weekday, sr.weekend] as string[]) {
    if (!hmBefore(t, sr.minutes as number)) bad(`a ${sr.minutes}-minute sunrise ending at ${t} would start the day before`)
    if (t > '23:53') bad('a wake time must be 23:53 or earlier')
  }
  if (!isInt(sr.endKelvin, 2000, 7000)) bad('the sunrise\'s end kelvin is a whole number 2000 to 7000')
  if (!isInt(fo.warmKelvin, 2000, 7000) || !isInt(fo.coolKelvin, 2000, 7000)) bad('kelvins are whole numbers 2000 to 7000')
  for (const n of [fo.nightFrom, fo.nightTo]) {
    if (!isObj(n) || !isRgb(n.rgb) || !isInt(n.percent, 1, 100)) bad('a night color is rgb [r, g, b] 0 to 255 and a percent 1 to 100')
  }
  if (![sl.weeknight, sl.weekend].every((t) => typeof t === 'string' && realHm(t))) bad('sleep times must be real HH:mm times')
  // the night's fade runs from sunset to sleep time on the next morning: a sleep time in the evening would end it before it began
  if (![sl.weeknight, sl.weekend].every((t) => (t as string) <= '06:00')) bad('sleep times are after midnight: 00:00 to 06:00')
  const night = (n: { rgb: RGB; percent: number }) => ({ rgb: [...n.rgb] as RGB, percent: n.percent })
  return {
    version: 1,
    sunrise: { on: sr.on as boolean, entity: sr.entity as string, weekday: sr.weekday as string, weekend: sr.weekend as string, minutes: sr.minutes as number,
      endKelvin: sr.endKelvin as number,
    },
    follow: {
      on: fo.on as boolean, warmKelvin: fo.warmKelvin as number, coolKelvin: fo.coolKelvin as number,
      nightFrom: night(fo.nightFrom as LightSchedule['follow']['nightFrom']), nightTo: night(fo.nightTo as LightSchedule['follow']['nightTo']),
    },
    sleep: { on: sl.on as boolean, weeknight: sl.weeknight as string, weekend: sl.weekend as string },
  }
}

/** A stored schedule over the defaults; the defaults when it does not read. */
export function scheduleOf(stored: string | null): LightSchedule {
  if (!stored) return DEFAULT_SCHEDULE
  try {
    return mergeSchedule(DEFAULT_SCHEDULE, JSON.parse(stored))
  } catch {
    return DEFAULT_SCHEDULE
  }
}

// ---- New York days ----

const DAY_MS = 86_400_000
const NY_DATE = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
/** The New York date (YYYY-MM-DD) at an instant. */
export const nyDateOf = (ms: number): string => NY_DATE.format(ms)
export const nextDate = (date: string): string => new Date(Date.parse(`${date}T12:00:00Z`) + DAY_MS).toISOString().slice(0, 10)
const dowOf = (date: string) => new Date(Date.parse(`${date}T12:00:00Z`)).getUTCDay()
export const isWeekend = (date: string): boolean => { const d = dowOf(date); return d === 0 || d === 6 }

/** The default sunrise's wake time on a date. */
export const defaultWake = (s: LightSchedule, date: string): string => (isWeekend(date) ? s.sunrise.weekend : s.sunrise.weekday)
/** Sleep time on the morning of a date: Sat and Sun mornings are weekend nights (Fri and Sat). */
export const sleepTimeOn = (s: LightSchedule, morning: string): string => (isWeekend(morning) ? s.sleep.weekend : s.sleep.weeknight)

/** The default sunrise for a date, or null when the schedule cannot make one that day (a clock change in its window). */
export function defaultSunrise(s: LightSchedule, date: string, light: string): SunriseMeta | null {
  const end = defaultWake(s, date)
  const start = hmBefore(end, s.sunrise.minutes)
  if (!start) return null
  try {
    return checkSunrise({ version: SUNRISE_VERSION, entity: s.sunrise.entity, light, date, start, end, armed: `${start}:00`, ...DEFAULT_RAMP, toKelvin: s.sunrise.endKelvin, kind: 'default' })
  } catch {
    return null
  }
}

/** The first sleep time after an instant. */
export function nextSleep(s: LightSchedule, ms: number): number {
  let d = nyDateOf(ms)
  for (let i = 0; i < 3; i++, d = nextDate(d)) {
    const at = nyInstant(d, sleepTimeOn(s, d))
    if (at > ms) return at
  }
  return ms + DAY_MS
}

// ---- the sun ----

export type SunState = { state?: string; attributes?: Record<string, unknown> }
/** up: the sun is above the horizon, rise to set is this day. down: set is the last sunset, rise the next sunrise. */
export type SunFacts = { up: boolean; rise: number; set: number }

/**
 * Today's sun from HA's sun.sun. Its next_rising and next_setting are the next ones: by day the next setting comes
 * first and this morning's rising was a day before the next one; by night the next rising comes first and the last
 * setting was a day before the next one (a day apart they differ by a minute or two, which no color shows).
 */
export function sunFacts(sun: SunState | null | undefined): SunFacts | null {
  const a = sun?.attributes
  const nr = Date.parse(String(a?.next_rising ?? ''))
  const ns = Date.parse(String(a?.next_setting ?? ''))
  if (!Number.isFinite(nr) || !Number.isFinite(ns)) return null
  return ns < nr ? { up: true, rise: nr - DAY_MS, set: ns } : { up: false, rise: nr, set: ns - DAY_MS }
}

export type FollowTarget =
  | { mode: 'day'; kelvin: number }
  | { mode: 'night'; rgb: RGB; percent: number; /** sleep time, where the fade ends */ bedtime: number }

const clamp01 = (x: number) => Math.max(0, Math.min(1, x))

/**
 * Where the sun puts a light now. Day: Warm at sunrise and sunset, Cool at solar noon, on a sine of the share of the
 * day gone (the sun's height, near enough). Night: from sunset to the next sleep time the brightness falls in a
 * straight line from nightFrom's to nightTo's percent, and the color moves from amber to deep red on the 1.5 power
 * of that share, so it stays amber through the early evening and reaches red near sleep time. After sleep time it
 * stays at nightTo until sunrise.
 */
export function followTarget(s: LightSchedule, now: number, sun: SunFacts): FollowTarget {
  const f = s.follow
  if (sun.up) {
    const x = clamp01((now - sun.rise) / Math.max(1, sun.set - sun.rise))
    return { mode: 'day', kelvin: Math.round(f.warmKelvin + (f.coolKelvin - f.warmKelvin) * Math.sin(Math.PI * x)) }
  }
  const morning = nextDate(nyDateOf(sun.set))
  const bedtime = nyInstant(morning, sleepTimeOn(s, morning))
  const x = clamp01((now - sun.set) / Math.max(1, bedtime - sun.set))
  const c = x ** 1.5
  const rgb = f.nightFrom.rgb.map((v, i) => Math.round(v + (f.nightTo.rgb[i] - v) * c)) as RGB
  return { mode: 'night', rgb, percent: Math.round(f.nightFrom.percent + (f.nightTo.percent - f.nightFrom.percent) * x), bedtime }
}

// ---- what a light is sent, and when it moved ----

/** What follow-the-sun sends one light: a kelvin, or an rgb with a percent; a percent by day only when it leaves a night color. */
export type Look = { pct?: number | null; kelvin?: number | null; rgb?: RGB | null }

/** The send for a light that shows `cur`: by day only its white (at full brightness when it comes out of a night color). */
export function wantFor(t: FollowTarget, cur: Look): Look {
  if (t.mode === 'night') return { pct: t.percent, rgb: t.rgb }
  return cur.rgb ? { pct: 100, kelvin: t.kelvin } : { kelvin: t.kelvin }
}

const normRgb = (rgb: RGB): RGB => {
  const m = Math.max(...rgb)
  return m <= 0 ? [0, 0, 0] : rgb.map((v) => Math.round((v * 255) / m)) as RGB
}

/** Thresholds: a send moves a light at least this far (Cync bulbs cannot fade, so every send is a visible step). */
export const FOLLOW_STEP = { kelvin: 100, rgb: 12, pct: 3 } as const
/** A light reads as what was sent within these (a bulb reports its own rounding). */
const LOOK_TOL = { kelvin: 150, rgb: 40, pct: 2 } as const

/** Does a light show what was sent? Only the fields sent are compared. */
export function looksLike(cur: Look, sent: Look): boolean {
  if (sent.pct != null && (cur.pct == null || Math.abs(cur.pct - sent.pct) > LOOK_TOL.pct)) return false
  if (sent.kelvin != null && (cur.kelvin == null || Math.abs(cur.kelvin - sent.kelvin) > LOOK_TOL.kelvin)) return false
  if (sent.rgb != null) {
    if (!cur.rgb) return false
    const a = normRgb(cur.rgb)
    const b = normRgb(sent.rgb)
    if (a.some((v, i) => Math.abs(v - b[i]) > LOOK_TOL.rgb)) return false
  }
  return true
}

/** Has the target moved a whole step from what was sent last? */
export function movedFrom(sent: Look, want: Look): boolean {
  if ((sent.kelvin == null) !== (want.kelvin == null) || (sent.rgb == null) !== (want.rgb == null)) return true
  if (want.pct != null && (sent.pct == null || Math.abs(sent.pct - want.pct) >= FOLLOW_STEP.pct)) return true
  if (want.kelvin != null && Math.abs(sent.kelvin! - want.kelvin) >= FOLLOW_STEP.kelvin) return true
  if (want.rgb != null && want.rgb.some((v, i) => Math.abs(v - sent.rgb![i]) >= FOLLOW_STEP.rgb)) return true
  return false
}

/** Two looks of one light are the same state (it came back as it was). */
export const sameLook = (a: Look, b: Look): boolean => looksLike(a, b) && looksLike(b, a)

// ---- sleep time in Home Assistant ----

export const SLEEP_ID = 'valkyrie_lights_sleep'
export const SLEEP_VERSION = 1

/** The HA automation that switches every light off at sleep time. Its facts block says what it was built from. */
export function buildSleep(s: LightSchedule, lights: readonly string[]): Record<string, unknown> {
  const { weeknight, weekend } = s.sleep
  return {
    id: SLEEP_ID,
    alias: 'Lights: off at sleep time (Valkyrie)',
    description: `Valkyrie's light schedule: every light off at ${weeknight} on Mon-Fri mornings (Sun-Thu nights) and at ${weekend} on `
      + 'Sat-Sun mornings (Fri-Sat nights), New York time. Valkyrie writes this automation from its schedule (Raven\'s light_schedule) '
      + 'and puts it back if it goes missing: change the times there, not here.',
    mode: 'single',
    variables: { lightSleep: { version: SLEEP_VERSION, weeknight, weekend, lights: [...lights] } },
    triggers: [{ trigger: 'time', at: `${weeknight}:00`, id: 'weeknight' }, { trigger: 'time', at: `${weekend}:00`, id: 'weekend' }],
    conditions: [{
      condition: 'or',
      conditions: [
        { condition: 'and', conditions: [{ condition: 'trigger', id: 'weeknight' }, { condition: 'time', weekday: ['mon', 'tue', 'wed', 'thu', 'fri'] }] },
        { condition: 'and', conditions: [{ condition: 'trigger', id: 'weekend' }, { condition: 'time', weekday: ['sat', 'sun'] }] },
      ],
    }],
    // one light at a time: one that does not answer does not keep the others on
    actions: [
      ...lights.map((e) => ({ action: 'light.turn_off', continue_on_error: true, target: { entity_id: e } })),
      { action: 'logbook.log', data: { name: 'Lights: sleep time', message: 'switched every light off', entity_id: '{{ this.entity_id }}' } },
    ],
  }
}

/** The facts block of a saved sleep automation, to compare with the one the schedule builds. */
export const sleepFactsOf = (config: unknown): unknown => (config as { variables?: { lightSleep?: unknown } } | null)?.variables?.lightSleep ?? null
