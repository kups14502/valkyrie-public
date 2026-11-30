import type { LightRow } from '../routes/lights.js'
import { nyInstant, sunriseWindowEnd, type SunriseMeta } from './sunrise.js'

// Warnings in the inbox (source "lights") for what keeps the lights from
// doing what the schedule says:
// - a light Home Assistant has as unavailable for 5 minutes, or Home Assistant
//   not answering for 5 minutes. One item (tag "unavailable"), written again
//   only when the set of lights changes, and resolved when every light is back
// - a sunrise whose light is unavailable from 10 minutes before its start, and
//   a sunrise that did not reach its light (it ran while the light was
//   unavailable, or it never ran). One item per sunrise, tag "sunrise-<id>";
//   a "can't run" that turns out fine is resolved
//
// WHY. On 2026-11-30 HA's Cync sign-in expired at 6:07 AM ET, every bulb went
// unavailable, and the 8:30 AM default sunrise "finished" with every send
// failed. Nothing said so until Brendon noticed the lights.
//
// Pure apart from its deps: routes/lights.ts wires it to the engine, HA and
// the inbox, and the smoke test (scripts/lightScheduleSmoke.mts) to fakes.

export const LIGHT_DOWN_MS = 5 * 60_000
/** a sunrise's light down this long counts as "can't run", so a blip does not */
export const SUNRISE_DOWN_MS = 2 * 60_000
/** a sunrise's light is checked from this long before its start */
export const SUNRISE_LEAD_MS = 10 * 60_000
/** how it ended is read this long after its window closes */
export const SUNRISE_AFTER_MS = 2 * 60_000
export const CYNC_REAUTH = 'C:\\Thor\\scripts\\Cync-Reauth.ps1'

export type WatchPost = { level: 'warn'; title: string; body: string; tag: string; url: string }
export type WatchSunrise = { id: string; automation: string; meta: SunriseMeta; on: boolean; running: boolean }
export type WatchOutcome = 'finished' | 'stopped' | 'missed' | null
/** what the watch already said about each of today's sunrises */
type Said = Record<string, 'cannot' | 'missed' | 'done'>

export type WatchDeps = {
  /** the engine's rows; throws when HA does not answer */
  rows(): Promise<LightRow[]>
  /** today's sunrises in HA */
  sunrises(): Promise<WatchSunrise[]>
  outcome(s: WatchSunrise): Promise<WatchOutcome>
  /** HA's Cync entry when it is not loaded ("setup_error: User token invalid"); null when it is */
  cyncProblem(): Promise<string | null>
  post(p: WatchPost): Promise<void>
  resolve(tag: string): void
  load(): string | null
  save(v: string): void
  now(): number
  log?(msg: string, data?: unknown): void
}

const URL = '/m/lights'
const UNAVAILABLE = 'unavailable'
const tagOf = (id: string) => `sunrise-${id}`

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' })
const etClock = (ms: number) => `${NY.format(ms)} ET`
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const h12 = (hm: string) => { const h = Number(hm.slice(0, 2)); return { t: `${h % 12 || 12}:${hm.slice(3, 5)}`, ap: h < 12 ? 'AM' : 'PM' } }
/** "Mon Nov 30, 8:30 to 9:00 AM ET" */
export function sunriseWhen(m: Pick<SunriseMeta, 'date' | 'start' | 'end'>): string {
  const [y, mo, d] = m.date.split('-').map(Number)
  const s = h12(m.start)
  const e = h12(m.end)
  return `${DOW[new Date(Date.UTC(y, mo - 1, d, 12)).getUTCDay()]} ${MON[mo - 1]} ${d}, ${s.ap === e.ap ? s.t : `${s.t} ${s.ap}`} to ${e.t} ${e.ap} ET`
}
const listWords = (xs: string[]) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`)

export function createLightWatch(d: WatchDeps) {
  const downSince = new Map<string, number>()
  let haDownSince: number | null = null
  /** the lights in the open "unavailable" item; null: not known since start, so the first all-clear resolves any left over */
  let posted: string | null = null

  function readSaid(): Said {
    try {
      const v = JSON.parse(d.load() ?? '{}') as Said
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
    } catch {
      return {}
    }
  }

  async function lightsItem(rows: LightRow[] | null, now: number): Promise<void> {
    let key = ''
    let title = ''
    let body = ''
    if (!rows) {
      if (haDownSince !== null && now - haDownSince >= LIGHT_DOWN_MS) {
        key = 'ha'
        title = 'Home Assistant does not answer'
        body = `Valkyrie has not reached Home Assistant since ${etClock(haDownSince)}. No light, sunrise or sleep time runs while it is down. Check the homeassistant container on odin.`
      }
    } else {
      const long = rows.filter((r) => r.unavailable && now - (downSince.get(r.entity_id) ?? now) >= LIGHT_DOWN_MS)
      if (long.length) {
        key = long.map((r) => r.entity_id).sort().join(',')
        const all = long.length === rows.length
        const cync = all ? await d.cyncProblem().catch(() => null) : null
        title = all ? 'Every light is unavailable in Home Assistant' : `${listWords(long.map((r) => r.name))} ${long.length === 1 ? 'is' : 'are'} unavailable in Home Assistant`
        body = cync
          ? `Home Assistant's Cync sign-in failed (${cync}). On thor, run ${CYNC_REAUTH} and enter the code Cync emails. Sunrises, follow the sun and sleep time do nothing until then.`
          : all
            ? `Every bulb dropped at once. That is most often Home Assistant's Cync sign-in expiring (its log says "Unable to refresh user token"): on thor, run ${CYNC_REAUTH}. If Cync is signed in, check the bulbs have power.`
            : 'Check each one has power (its wall switch) and Wi-Fi. The other lights are fine.'
      }
    }
    if (key && key !== posted) {
      await d.post({ level: 'warn', title, body, tag: UNAVAILABLE, url: URL })
      posted = key
      d.log?.('warned: lights unavailable', key)
    } else if (!key && posted !== '' && rows && !rows.some((r) => r.unavailable)) {
      d.resolve(UNAVAILABLE)
      posted = ''
    }
  }

  async function sunriseItems(rows: LightRow[], now: number): Promise<void> {
    const list = await d.sunrises()
    const said = readSaid()
    const before = JSON.stringify(said)
    // only today's are kept
    for (const id of Object.keys(said)) if (!list.some((s) => s.id === id)) delete said[id]
    for (const s of list) {
      const m = s.meta
      const start = nyInstant(m.date, m.start)
      const close = nyInstant(m.date, sunriseWindowEnd(m.end))
      const row = rows.find((r) => r.entity_id === m.entity)
      const down = !!row?.unavailable && now - (downSince.get(m.entity) ?? now) >= SUNRISE_DOWN_MS
      if (!said[s.id] && (s.on || s.running) && now >= start - SUNRISE_LEAD_MS && now < close && down) {
        await d.post({
          level: 'warn', tag: tagOf(s.id), url: URL,
          title: `Sunrise can't run: ${m.light} is unavailable`,
          body: `${sunriseWhen(m)}. Home Assistant has ${m.light} unavailable, so the sunrise has nothing to send to. It runs if the light comes back before its end.`,
        })
        said[s.id] = 'cannot'
        d.log?.('warned: a sunrise cannot run', s.id)
        continue
      }
      if (said[s.id] === 'missed' || said[s.id] === 'done' || s.running || now < close + SUNRISE_AFTER_MS) continue
      // still on past its window: Home Assistant never ran it
      const o = s.on ? 'missed' : await d.outcome(s)
      if (o === 'missed') {
        await d.post({
          level: 'warn', tag: tagOf(s.id), url: URL,
          title: `Sunrise missed: ${m.light}`,
          body: s.on
            ? `${sunriseWhen(m)}. Home Assistant never ran it.`
            : `${sunriseWhen(m)}. It ran, but ${m.light} was unavailable, so the light never came on.`,
        })
        said[s.id] = 'missed'
        d.log?.('warned: a sunrise was missed', s.id)
      } else {
        if (said[s.id] === 'cannot') d.resolve(tagOf(s.id))
        said[s.id] = 'done'
      }
    }
    if (JSON.stringify(said) !== before) d.save(JSON.stringify(said))
  }

  return {
    async tick(): Promise<void> {
      const now = d.now()
      let rows: LightRow[] | null = null
      try {
        rows = await d.rows()
        haDownSince = null
      } catch {
        haDownSince ??= now
      }
      if (rows) {
        for (const r of rows) {
          if (!r.unavailable) downSince.delete(r.entity_id)
          else if (!downSince.has(r.entity_id)) downSince.set(r.entity_id, now)
        }
      }
      await lightsItem(rows, now)
      if (rows) await sunriseItems(rows, now)
    },
  }
}
