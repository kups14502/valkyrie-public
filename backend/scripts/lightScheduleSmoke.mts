/**
 * Light schedule smoke test: the standing schedule (lib/lightSchedule.ts), follow the sun (lib/lightFollow.ts) with
 * fake lights and a driven clock, and the schedule routes in routes/lights.ts (GET and POST /lights/schedule, the
 * default sunrises and the sleep-time automation they save, and a plain on through /lights/turn) against a fake Home
 * Assistant. Nothing here talks to the real Home Assistant. Run from backend/:
 *   npx tsx scripts/lightScheduleSmoke.mts
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import express from 'express'

let pass = 0, fail = 0
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) pass += 1
  else { fail += 1; console.log('FAIL', name, JSON.stringify(got)?.slice(0, 900)) }
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'light-schedule-smoke-'))
process.env.VALKYRIE_DATA_DIR = scratch

const ls = await import('../src/lib/lightSchedule.ts')
const lf = await import('../src/lib/lightFollow.ts')
const sr = await import('../src/lib/sunrise.ts')
const scale = await import('../src/lib/lightScale.ts')
const S = ls.DEFAULT_SCHEDULE
const ny = (date: string, hm: string) => sr.nyInstant(date, hm)

// ------------------------------------------------------------ the schedule ---

{
  const mon = ls.defaultSunrise(S, '2026-11-30', 'Bedroom')
  check('default: Monday ends 9:00, 30 minutes, the one-time ramp, kind default', !!mon && mon.start === '08:30' && mon.end === '09:00' && mon.armed === '08:30:00'
    && mon.kind === 'default' && mon.entity === 'light.dresser' && mon.fromPercent === 1 && mon.toPercent === 100 && mon.fromKelvin === 2200 && mon.toKelvin === 6500, mon)
  const sun = ls.defaultSunrise(S, '2026-11-29', 'Bedroom')
  const sat = ls.defaultSunrise(S, '2026-12-05', 'Bedroom')
  check('default: Saturday and Sunday end 10:00', sun?.start === '09:30' && sun.end === '10:00' && sat?.end === '10:00', [sun, sat])
  check('default: Friday is a weekday', ls.defaultSunrise(S, '2026-12-04', 'Bedroom')?.end === '09:00')
  check('sleep: Mon-Fri mornings 1:00, Sat-Sun mornings 2:00', ['2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'].every((d) => ls.sleepTimeOn(S, d) === '01:00')
    && ls.sleepTimeOn(S, '2026-12-05') === '02:00' && ls.sleepTimeOn(S, '2026-12-06') === '02:00')
  check('sleep: next after Sun 2:39 AM is Mon 1:00 AM', ls.nextSleep(S, ny('2026-11-29', '02:39')) === ny('2026-11-30', '01:00'))
  check('sleep: next after Fri 11 PM is Sat 2:00 AM, after Sat 1:30 AM the same 2:00', ls.nextSleep(S, ny('2026-12-04', '23:00')) === ny('2026-12-05', '02:00')
    && ls.nextSleep(S, ny('2026-12-05', '01:30')) === ny('2026-12-05', '02:00'))

  const s2 = ls.mergeSchedule(S, { sunrise: { weekday: '08:15' }, sleep: { on: false } })
  check('merge: changes only what it names', s2.sunrise.weekday === '08:15' && s2.sunrise.weekend === '10:00' && s2.sleep.on === false && s2.sleep.weeknight === '01:00'
    && s2.follow.on === true && isDeepStrictEqual(s2.follow, S.follow), s2)
  const refuse: [string, unknown, RegExp][] = [
    ['a wake time that is not one', { sunrise: { weekday: '25:00' } }, /wake times/],
    ['a ramp of 3 minutes', { sunrise: { minutes: 3 } }, /ramp/],
    ['a ramp into the day before', { sunrise: { weekday: '00:10' } }, /day before/],
    ['a sleep time in the evening', { sleep: { weeknight: '23:00' } }, /after midnight/],
    ['an on that is not true or false', { follow: { on: 'yes' } }, /true or false/],
    ['an unknown light', { sunrise: { entity: 'light.garage' } }, /not one of the lights/],
  ]
  for (const [what, patch, want] of refuse) {
    let msg = ''
    try { ls.mergeSchedule(S, patch, ['light.dresser']) } catch (e) { msg = e instanceof ls.ScheduleError ? e.message : `not a ScheduleError: ${e}` }
    check(`merge: refuses ${what}`, want.test(msg), msg)
  }
  check('stored: a bad record is the defaults', isDeepStrictEqual(ls.scheduleOf('{nope'), S) && isDeepStrictEqual(ls.scheduleOf(null), S)
    && ls.scheduleOf(JSON.stringify(s2)).sunrise.weekday === '08:15')

  const built = sr.buildSunrise(mon!)
  check('sunrise: a default one says so in its alias and description, and reads back as one', built.alias === 'Sunrise: Bedroom, Mon 2026-11-30 8:30-9:00 AM (default)'
    && String(built.description).startsWith('Daily default sunrise (Valkyrie light schedule) on light.dresser, 2026-11-30 08:30:00')
    && sr.sunriseOf(built)?.kind === 'default' && built.id === 'sunrise_bedroom_2026_11_30', [built.alias, built.description])
  const one = sr.buildSunrise({ ...mon!, kind: undefined })
  check('sunrise: a one-time one is as before', one.alias === 'Sunrise: Bedroom, Mon 2026-11-30 8:30-9:00 AM' && String(one.description).startsWith('One-time sunrise on')
    && !('kind' in (sr.sunriseOf(one) ?? {})), one.alias)

  const sleep = ls.buildSleep(S, ['light.a', 'light.b'])
  const acts = sleep.actions as { action: string; continue_on_error?: boolean; target?: { entity_id: string } }[]
  check('sleep automation: 1:00 on Mon-Fri mornings, 2:00 on Sat-Sun', isDeepStrictEqual(sleep.triggers, [{ trigger: 'time', at: '01:00:00', id: 'weeknight' }, { trigger: 'time', at: '02:00:00', id: 'weekend' }])
    && JSON.stringify(sleep.conditions).includes('"id":"weeknight"},{"condition":"time","weekday":["mon","tue","wed","thu","fri"]}')
    && JSON.stringify(sleep.conditions).includes('"id":"weekend"},{"condition":"time","weekday":["sat","sun"]}'), sleep)
  check('sleep automation: each light off on its own, a failure does not stop the rest', acts.filter((x) => x.action === 'light.turn_off').length === 2
    && acts.every((x) => x.action !== 'light.turn_off' || x.continue_on_error === true) && !acts.some((x) => x.action === 'light.turn_on'), acts)
  check('sleep automation: its facts', isDeepStrictEqual(ls.sleepFactsOf(sleep), { version: 1, weeknight: '01:00', weekend: '02:00', lights: ['light.a', 'light.b'] }))
}

// ------------------------------------------------------------ the sun ---

// sun.sun on odin at 2:39 AM ET, Sun 2026-11-29
const sunNight = { state: 'below_horizon', attributes: { next_rising: '2026-11-29T11:58:13.660373+00:00', next_setting: '2026-11-29T21:30:16.995691+00:00' } }
{
  const f = ls.sunFacts(sunNight)!
  check('sun: at night the last sunset was a day before the next', f.up === false && f.rise === Date.parse('2026-11-29T11:58:13.660Z')
    && Math.abs(f.set - Date.parse('2026-11-28T21:30:17Z')) < 2000, f)
  const day = ls.sunFacts({ state: 'above_horizon', attributes: { next_rising: '2026-11-30T11:59:10+00:00', next_setting: '2026-11-29T21:30:17+00:00' } })!
  check('sun: by day this morning\'s rise was a day before the next', day.up === true && day.rise === Date.parse('2026-11-29T11:59:10Z') && day.set === Date.parse('2026-11-29T21:30:17Z'), day)
  check('sun: no facts without both times', ls.sunFacts({ attributes: { next_rising: 'x' } }) === null && ls.sunFacts(null) === null)

  const rise = Date.parse('2026-11-29T12:00:00Z')
  const set = Date.parse('2026-11-29T21:30:00Z')
  const D = { up: true, rise, set }
  const at = (ms: number) => ls.followTarget(S, ms, D)
  check('day: Warm at sunrise, Cool at solar noon, Warm again at sunset', isDeepStrictEqual(at(rise), { mode: 'day', kelvin: 2200 })
    && isDeepStrictEqual(at((rise + set) / 2), { mode: 'day', kelvin: 6500 }) && isDeepStrictEqual(at(set), { mode: 'day', kelvin: 2200 }), [at(rise), at((rise + set) / 2)])
  const nine = at(ny('2026-11-29', '09:00'))
  check('day: 9 AM in late November is a neutral white', nine.mode === 'day' && nine.kelvin > 4000 && nine.kelvin < 5200, nine)

  // Sunday evening: the fade ends at 1:00 AM Monday
  const N = { up: false, rise: Date.parse('2026-11-30T12:00:00Z'), set }
  const bed = ny('2026-11-30', '01:00')
  const n0 = ls.followTarget(S, set, N)
  const nEnd = ls.followTarget(S, bed, N)
  const nAfter = ls.followTarget(S, ny('2026-11-30', '04:00'), N)
  const mid = ls.followTarget(S, (set + bed) / 2, N)
  check('night: amber at full brightness at sunset', n0.mode === 'night' && n0.percent === 100 && isDeepStrictEqual(n0.rgb, [255, 140, 40]) && n0.bedtime === bed, n0)
  check('night: deep red at 10% at sleep time, and after it till sunrise', nEnd.mode === 'night' && nEnd.percent === 10 && isDeepStrictEqual(nEnd.rgb, [255, 0, 0])
    && isDeepStrictEqual(nAfter, nEnd), [nEnd, nAfter])
  check('night: halfway it is 55%, still more orange than red (the color lags the dimming)', mid.mode === 'night' && mid.percent === 55 && mid.rgb[0] === 255 && Math.abs(mid.rgb[1] - 90) <= 1 && mid.rgb[2] === 26, mid)
  const fri = ls.followTarget(S, Date.parse('2026-12-04T21:30:00Z'), { up: false, rise: Date.parse('2026-12-05T12:00:00Z'), set: Date.parse('2026-12-04T21:30:00Z') })
  check('night: Friday\'s fade runs to 2:00 AM Saturday', fri.mode === 'night' && fri.bedtime === ny('2026-12-05', '02:00'), fri)

  check('want: by day a white, at full brightness only out of a night color', isDeepStrictEqual(ls.wantFor({ mode: 'day', kelvin: 4000 }, { pct: 40, kelvin: 3000 }), { kelvin: 4000 })
    && isDeepStrictEqual(ls.wantFor({ mode: 'day', kelvin: 4000 }, { pct: 10, rgb: [255, 0, 0] }), { pct: 100, kelvin: 4000 }))
  check('want: by night the color and the percent', isDeepStrictEqual(ls.wantFor({ mode: 'night', rgb: [255, 90, 26], percent: 55, bedtime: 0 }, { pct: 80, kelvin: 3000 }), { pct: 55, rgb: [255, 90, 26] }))
  check('steps: 100K, 3%, 12 a channel', !ls.movedFrom({ kelvin: 4000 }, { kelvin: 4090 }) && ls.movedFrom({ kelvin: 4000 }, { kelvin: 4100 })
    && !ls.movedFrom({ pct: 50, rgb: [255, 90, 26] }, { pct: 48, rgb: [255, 80, 20] }) && ls.movedFrom({ pct: 50, rgb: [255, 90, 26] }, { pct: 47, rgb: [255, 90, 26] })
    && ls.movedFrom({ pct: 50, rgb: [255, 90, 26] }, { pct: 50, rgb: [255, 78, 26] }) && ls.movedFrom({ kelvin: 4000 }, { pct: 100, rgb: [255, 140, 40] }))
  check('looks: a bulb\'s own red reads as red', ls.looksLike({ pct: 10, rgb: [224, 0, 0] }, { pct: 10, rgb: [255, 0, 0] }) && !ls.looksLike({ pct: 10, kelvin: 2200 }, { rgb: [255, 0, 0] }))
}

// ------------------------------------------------------------ follow the sun ---

type Row = import('../src/routes/lights.ts').LightRow
const mkRow = (entity_id: string, name: string, o: Partial<Row> = {}): Row => ({
  entity_id, name, on: false, unavailable: false, brightness: null, rgb_color: null, color_temp_kelvin: null, color_mode: null,
  supported_color_modes: ['color_temp', 'rgb'], min_kelvin: 2000, max_kelvin: 7000, pending: false, ...o,
})
const white = (pct: number, k: number): Partial<Row> => ({ on: true, brightness: scale.apiBrightness(pct), color_temp_kelvin: k, rgb_color: null, color_mode: 'color_temp' })
const colored = (pct: number, rgb: [number, number, number]): Partial<Row> => ({ on: true, brightness: scale.apiBrightness(pct), color_temp_kelvin: null, rgb_color: rgb, color_mode: 'rgb' })
const off: Partial<Row> = { on: false, brightness: null, color_temp_kelvin: null, rgb_color: null, color_mode: null }

function rig(o: { stored?: string | null } = {}) {
  const rows = [mkRow('light.office_lamp', 'Office lamp'), mkRow('light.dresser', 'Bedroom'), mkRow('light.nightsand', 'Table')]
  const R = (id: string) => rows.find((r) => r.entity_id === id)!
  const sent: { id: string; p: any }[] = []
  const polls: string[][] = []
  const lit = new Map<string, { pct: number | null; color: any }>()
  const env = {
    t: Date.parse('2026-11-29T15:00:00Z'),
    sun: { up: true, rise: Date.parse('2026-11-29T12:00:00Z'), set: Date.parse('2026-11-29T21:30:00Z') } as ReturnType<typeof ls.sunFacts>,
    holds: new Set<string>(), sync: [] as string[], schedule: S, saved: o.stored ?? null as string | null,
    // what a poll learns: a bulb switched off in the Cync app that HA had not heard of yet
    onPoll: null as null | (() => void),
  }
  const follow = lf.createLightFollow({
    rows: async () => rows.map((r) => ({ ...r })),
    submit: async (id, p) => {
      sent.push({ id, p })
      const r = R(id)
      if (p.state === 'off') Object.assign(r, off)
      else {
        const pct = p.pct ?? (r.brightness != null ? scale.pctFromApi(r.brightness) : 100)
        Object.assign(r, 'rgb' in (p.color ?? {}) ? colored(pct, p.color.rgb) : white(pct, p.color?.kelvin ?? r.color_temp_kelvin ?? 3000))
      }
    },
    lit: (id) => lit.get(id) ?? { pct: null, color: null },
    poll: async (ids) => { polls.push(ids); env.onPoll?.(); env.onPoll = null },
    screenBulbs: () => env.sync,
    sun: () => env.sun,
    sunriseHolds: async (row) => env.holds.has(row.entity_id),
    schedule: () => env.schedule,
    load: () => env.saved,
    save: (v) => { env.saved = v },
    now: () => env.t,
    log: () => undefined,
  })
  return { rows, R, sent, polls, lit, env, follow }
}

{
  const { R, sent, polls, env, follow } = rig()
  const kNow = () => (follow.target(env.t) as { kelvin: number }).kelvin
  await follow.tick()
  check('follow: lights that are off get nothing, ever', sent.length === 0, sent)

  // on at startup (on or off not known yet): it follows
  Object.assign(R('light.office_lamp'), white(60, 3000))
  await follow.tick()
  check('follow: a light that is on gets the sun\'s white, its percent kept', sent.length === 1 && sent[0].id === 'light.office_lamp'
    && isDeepStrictEqual(sent[0].p, { state: 'on', color: { kelvin: kNow() } }) && scale.pctFromApi(R('light.office_lamp').brightness!) === 60, sent)
  check('follow: it read the bulbs fresh before the send', isDeepStrictEqual(polls, [['light.office_lamp']]), polls)
  await follow.tick()
  check('follow: no send while the target has not moved a step', sent.length === 1, sent.length)
  env.t += 20 * 60_000
  await follow.tick()
  check('follow: a send once it has moved a step', sent.length === 2 && Math.abs(sent[1].p.color.kelvin - kNow()) === 0, sent)

  // switched off in the Cync app, HA has not heard yet: the poll before the send shows it off, so nothing goes out
  env.t += 30 * 60_000
  env.onPoll = () => Object.assign(R('light.office_lamp'), off)
  await follow.tick()
  check('follow: a light the fresh read finds off is not sent anything (never switched back on)', sent.length === 2 && !R('light.office_lamp').on, sent.length)

  // switched on again in the Cync app
  Object.assign(R('light.office_lamp'), white(80, 2700))
  await follow.tick()
  check('follow: switched on outside Valkyrie, it follows', sent.length === 3 && sent[2].p.color.kelvin === kNow(), sent[2])

  // a change in the Cync app: left alone
  Object.assign(R('light.office_lamp'), white(80, 2700))
  env.t += 30 * 60_000
  await follow.tick()
  check('follow: a change by hand outside Valkyrie pauses it, nothing sent', sent.length === 3 && follow.inspect('light.office_lamp').paused?.why === 'changed outside Valkyrie', follow.inspect('light.office_lamp'))
  env.t += 60 * 60_000
  await follow.tick()
  check('follow: still paused later', sent.length === 3 && follow.status([R('light.office_lamp')])[0].follow === 'paused')

  // HA restarted: it writes the light off, then back as it was; that is no switch, so the pause stays
  Object.assign(R('light.office_lamp'), off)
  await follow.tick()
  env.t += 40_000
  Object.assign(R('light.office_lamp'), white(80, 2700))
  await follow.tick()
  check('follow: an off and back as it was within 2 minutes (an HA restart) keeps the pause', sent.length === 3 && !!follow.inspect('light.office_lamp').paused, follow.inspect('light.office_lamp'))

  // switched off and on for real: it follows again
  Object.assign(R('light.office_lamp'), off)
  await follow.tick()
  env.t += 5 * 60_000
  Object.assign(R('light.office_lamp'), white(80, 2700))
  await follow.tick()
  check('follow: off and on again ends the pause', sent.length === 4 && !follow.inspect('light.office_lamp').paused, follow.inspect('light.office_lamp'))

  // a percent or color from the app or Raven
  follow.manual(['light.office_lamp'])
  Object.assign(R('light.office_lamp'), white(30, 6500))
  env.t += 60 * 60_000
  await follow.tick()
  check('follow: set by hand in Valkyrie, left alone', sent.length === 4 && follow.inspect('light.office_lamp').paused?.why === 'set by hand')

  // a sunrise, a screen sync, a pending change
  Object.assign(R('light.dresser'), white(1, 2200))
  Object.assign(R('light.nightsand'), white(50, 3000))
  env.holds.add('light.dresser')
  env.sync = ['light.nightsand']
  await follow.tick()
  check('follow: never inside a sunrise or a screen sync', sent.length === 4, sent.slice(4))
  const st = follow.status([R('light.dresser'), R('light.nightsand'), R('light.office_lamp')])
  check('follow: status says why', st[0].follow === 'sunrise' && st[1].follow === 'screen sync' && st[2].follow === 'paused' && st[2].why === 'set by hand', st)
  // the sunrise ends at full Cool, its window closes: it follows from there
  Object.assign(R('light.dresser'), white(100, 6500))
  env.holds.clear()
  env.sync = []
  R('light.nightsand').pending = true
  await follow.tick()
  check('follow: after the sunrise it follows; a pending light waits', sent.length === 5 && sent[4].id === 'light.dresser' && scale.pctFromApi(R('light.dresser').brightness!) === 100, sent.slice(4))
  R('light.nightsand').pending = false

  // night
  env.sun = { up: false, rise: Date.parse('2026-11-30T12:00:00Z'), set: Date.parse('2026-11-29T21:30:00Z') }
  env.t = Date.parse('2026-11-29T21:31:00Z')
  const n = sent.length
  await follow.tick()
  const night = sent.slice(n)
  check('night: lights that follow go amber at full brightness at sunset', night.length === 2 && night.every((x) => x.p.pct === 100 && x.p.color.rgb[1] >= 138)
    && !night.some((x) => x.id === 'light.office_lamp'), night)
  env.t = ny('2026-11-30', '00:30')
  await follow.tick()
  const late = sent.slice(n + 2)
  check('night: by 12:30 AM a dim red', late.length === 2 && late.every((x) => x.p.pct < 20 && x.p.color.rgb[1] < 20), late)

  // the store
  const again = lf.createLightFollow({
    rows: async () => [], submit: async () => undefined, lit: () => ({ pct: null, color: null }), poll: async () => undefined, screenBulbs: () => [],
    sun: () => null, sunriseHolds: async () => false, schedule: () => S, load: () => env.saved, save: () => undefined, now: () => env.t,
  })
  check('store: a pause survives a restart', again.inspect('light.office_lamp').paused?.why === 'set by hand' && again.inspect('light.dresser').on === true, again.inspect('light.office_lamp'))

  // follow off: nothing moves
  env.schedule = ls.mergeSchedule(S, { follow: { on: false } })
  env.t = ny('2026-11-30', '00:50')
  const m = sent.length
  await follow.tick()
  check('follow off: nothing sent', sent.length === m && follow.target(env.t) === null)
}

{
  // a plain on from the app or Raven
  const { R, lit, env, follow } = rig()
  env.sun = { up: false, rise: Date.parse('2026-11-30T12:00:00Z'), set: Date.parse('2026-11-29T21:30:00Z') }
  env.t = ny('2026-11-29', '21:00')
  follow.manual(['light.dresser'])
  const p = await follow.turnOn(R('light.dresser'))
  const t = follow.target(env.t) as { rgb: number[]; percent: number }
  check('turn on at night: it comes on in the night color, and a pause ends', isDeepStrictEqual(p, { state: 'on', pct: t.percent, color: { rgb: t.rgb } })
    && !follow.inspect('light.dresser').paused, p)
  env.sun = { up: true, rise: Date.parse('2026-11-30T12:00:00Z'), set: Date.parse('2026-11-30T21:30:00Z') }
  env.t = Date.parse('2026-11-30T15:00:00Z')
  lit.set('light.nightsand', { pct: 10, color: { rgb: [255, 0, 0] } })
  lit.set('light.office_lamp', { pct: 40, color: { kelvin: 3000 } })
  const k = (follow.target(env.t) as { kelvin: number }).kelvin
  check('turn on by day: out of a night red at full brightness', isDeepStrictEqual(await follow.turnOn(R('light.nightsand')), { state: 'on', pct: 100, color: { kelvin: k } }))
  check('turn on by day: a white keeps its percent', isDeepStrictEqual(await follow.turnOn(R('light.office_lamp')), { state: 'on', color: { kelvin: k } }))
  env.holds.add('light.dresser')
  check('turn on: a sunrise has it, a plain on', await follow.turnOn(R('light.dresser')) === null)
}

// ------------------------------------------------------------ the routes ---

type St = { entity_id: string; state: string; attributes: Record<string, unknown>; last_updated: string; last_changed: string }
const stamp = () => new Date(Date.now() + Math.random()).toISOString()
const light = (entity_id: string, friendly_name: string): St => ({
  entity_id, state: 'off', last_updated: stamp(), last_changed: stamp(),
  attributes: { friendly_name, supported_color_modes: ['color_temp', 'rgb'], min_color_temp_kelvin: 2000, max_color_temp_kelvin: 7000 },
})
const realNow = Date.now()
const iso = (ms: number) => new Date(ms).toISOString()
const sunState: St = { entity_id: 'sun.sun', state: 'below_horizon', attributes: { next_rising: iso(realNow + 4 * 3600_000), next_setting: iso(realNow + 14 * 3600_000) }, last_updated: stamp(), last_changed: stamp() }
const states: St[] = [
  light('light.office_lamp', 'Office lamp'), light('light.dresser', 'Dresser'), light('light.nightsand', 'Nightsand'),
  light('light.tv_strip', 'TV Strip'), light('light.kitche_light', 'Kitchen Light'), sunState,
]
const configs = new Map<string, Record<string, unknown>>()
const lightCalls: { service: string; body: any }[] = []
const autoOf = (id: string) => states.find((s) => s.entity_id.startsWith('automation.') && s.attributes.id === id)
const ha = express(); ha.use(express.json({ limit: '1mb' }))
ha.get('/api/states', (_q, r) => r.json(states))
ha.get('/api/config/automation/config/:id', (q, r) => { const c = configs.get(q.params.id); return c ? r.json(c) : r.status(404).json({ message: 'Resource not found' }) })
ha.post('/api/config/automation/config/:id', (q, r) => {
  const id = q.params.id
  configs.set(id, { ...q.body, id })
  setTimeout(() => {
    const old = autoOf(id)
    const slug = String(q.body.alias).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    const s: St = { entity_id: old?.entity_id ?? `automation.${slug}`, state: old?.state ?? 'on', attributes: { id, current: 0 }, last_updated: stamp(), last_changed: stamp() }
    if (old) states.splice(states.indexOf(old), 1, s)
    else states.push(s)
  }, 100)
  r.json({ result: 'ok' })
})
ha.delete('/api/config/automation/config/:id', (q, r) => {
  if (!configs.delete(q.params.id)) return r.status(400).json({ message: 'Resource not found' })
  const s = autoOf(q.params.id)
  if (s) states.splice(states.indexOf(s), 1)
  r.json({ result: 'ok' })
})
ha.post('/api/services/automation/turn_on', (q, r) => { const s = states.find((x) => x.entity_id === q.body.entity_id); if (s) s.state = 'on'; r.json([]) })
ha.post('/api/services/homeassistant/update_entity', (_q, r) => r.json([]))
ha.post('/api/services/light/:service', (q, r) => {
  lightCalls.push({ service: q.params.service, body: q.body })
  const s = states.find((x) => x.entity_id === q.body.entity_id)!
  if (q.params.service === 'turn_off') Object.assign(s, { state: 'off', last_updated: stamp() })
  else {
    const a = s.attributes
    if (q.body.brightness !== undefined) a.brightness = q.body.brightness
    if (q.body.rgb_color) Object.assign(a, { rgb_color: q.body.rgb_color, color_mode: 'rgb', color_temp_kelvin: null })
    if (q.body.color_temp_kelvin) Object.assign(a, { color_temp_kelvin: q.body.color_temp_kelvin, color_mode: 'color_temp', rgb_color: null })
    a.brightness ??= 255
    Object.assign(s, { state: 'on', last_updated: stamp() })
  }
  r.json([])
})
const haSrv = ha.listen(0, '127.0.0.1')
await new Promise((r) => haSrv.once('listening', r))
const authFile = path.join(scratch, 'ha_auth.json')
fs.writeFileSync(authFile, JSON.stringify({ token_id: 'smoke', jwt_key: 'smoke-key', ha_url: `http://127.0.0.1:${(haSrv.address() as { port: number }).port}` }))
process.env.HA_AUTH_FILE = authFile

const route = await import('../src/routes/lights.ts')
const app = express(); app.use(express.json()); app.use('/api', route.default)
const appSrv = app.listen(0, '127.0.0.1')
await new Promise((r) => appSrv.once('listening', r))
const base = `http://127.0.0.1:${(appSrv.address() as { port: number }).port}/api`
const req = async (method: string, p: string, body?: unknown) => {
  const r = await fetch(`${base}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
  return { status: r.status, body: await r.json().catch(() => null) as any }
}

{
  const today = ls.nyDateOf(realNow)
  const tomorrow = ls.nextDate(today)
  // today already has a one-time sunrise: the default must not take its place
  const oneTime = { version: 1, entity: 'light.dresser', light: 'Bedroom', date: today, start: '23:00', end: '23:30', armed: '23:00:00', fromPercent: 1, toPercent: 100, fromKelvin: 2200, toKelvin: 6500 }
  let r = await req('POST', '/lights/sunrise', { sunrise: oneTime })
  check('routes: a one-time sunrise for today', r.status === 200 && r.body.replacedKind === null, r.body)

  // a plain on before the schedule starts: sent as it is
  r = await req('POST', '/lights/turn', { entity_id: 'light.tv_strip', state: 'on' })
  check('turn: before the schedule starts a plain on goes out as it is', r.status === 200 && lightCalls.length === 1 && lightCalls[0].body.rgb_color === undefined, lightCalls)

  route.startLightSchedule()
  r = await req('POST', '/lights/schedule', {})
  const tomorrowDefault = ls.defaultSunrise(S, tomorrow, 'Bedroom')!
  const tid = sr.sunriseId('Bedroom', tomorrow)
  check('schedule: saves tomorrow\'s default sunrise in HA', r.status === 200 && r.body.ok === true && sr.sunriseOf(configs.get(tid))?.kind === 'default'
    && sr.sunriseOf(configs.get(tid))?.end === tomorrowDefault.end, { body: r.body, config: configs.get(tid) })
  check('schedule: today\'s one-time sunrise stays, no default over it', sr.sunriseOf(configs.get(sr.sunriseId('Bedroom', today)))?.start === '23:00'
    && !sr.sunriseOf(configs.get(sr.sunriseId('Bedroom', today)))?.kind, configs.get(sr.sunriseId('Bedroom', today)))
  check('schedule: the sleep automation in HA', isDeepStrictEqual(ls.sleepFactsOf(configs.get(ls.SLEEP_ID)), { version: 1, weeknight: '01:00', weekend: '02:00', lights: ['light.office_lamp', 'light.dresser', 'light.nightsand', 'light.tv_strip', 'light.kitche_light'] }), configs.get(ls.SLEEP_ID))
  const mornings = r.body?.sunrise?.mornings ?? []
  check('schedule: the coming mornings say what runs', mornings.find((m: any) => m.date === tomorrow)?.runs === 'the default'
    && mornings.find((m: any) => m.date === today)?.runs === 'a one-time sunrise in its place', mornings)
  check('schedule: the view has follow and sleep', r.body?.follow?.on === true && r.body.follow.running === true && r.body.follow.now?.mode === 'night'
    && /^every light off at 1:00 AM ET Sun-Thu nights and 2:00 AM ET Fri-Sat nights$/.test(r.body.sleep?.words ?? '') && !!r.body.sleep.next, r.body?.follow)

  // light_sunrise for tomorrow takes the default's place
  r = await req('POST', '/lights/sunrise', { sunrise: { ...oneTime, date: tomorrow, start: '07:00', end: '07:30', armed: '07:00:00' } })
  check('routes: a one-time sunrise replaces the default and says so', r.status === 200 && r.body.replacedKind === 'default' && !sr.sunriseOf(configs.get(tid))?.kind, r.body)
  r = await req('POST', '/lights/schedule', { sunrise: { weekday: '08:00', weekend: '08:00' } })
  check('schedule: a new wake time leaves a one-time sunrise alone', r.status === 200 && sr.sunriseOf(configs.get(tid))?.end === '07:30', configs.get(tid))

  // back to the default for tomorrow: cancel the one-time one, then the default is not put back (the date was seen to)
  r = await req('DELETE', `/lights/sunrise/${tid}`)
  r = await req('POST', '/lights/schedule', {})
  check('schedule: a date seen to is not filled again after a cancel', !configs.has(tid) && r.body.sunrise.mornings.find((m: any) => m.date === tomorrow)?.runs === 'none: canceled for this date', r.body?.sunrise?.mornings)

  r = await req('POST', '/lights/schedule', { sleep: { weeknight: '00:30' } })
  check('schedule: a new sleep time rewrites the automation', r.status === 200 && (configs.get(ls.SLEEP_ID)?.triggers as any[])?.[0]?.at === '00:30:00', configs.get(ls.SLEEP_ID))
  r = await req('POST', '/lights/schedule', { sleep: { on: false } })
  check('schedule: sleep off removes it', r.status === 200 && !configs.has(ls.SLEEP_ID) && r.body.schedule.sleep.on === false)
  r = await req('POST', '/lights/schedule', { sleep: { weeknight: '22:00' } })
  check('schedule: refuses a bad time, keeps the rest', r.status === 400 && /after midnight/.test(r.body?.error ?? ''), r)

  // a plain on at night now comes on in the night color; a percent pauses
  await new Promise((res) => setTimeout(res, 800))
  lightCalls.length = 0
  r = await req('POST', '/lights/turn', { entity_id: 'light.kitche_light', state: 'on' })
  const sentOn = lightCalls.find((c) => c.body.entity_id === 'light.kitche_light')
  check('turn: a plain on at night comes on in the night color', r.status === 200 && sentOn?.service === 'turn_on' && Array.isArray(sentOn.body.rgb_color)
    && typeof sentOn.body.brightness === 'number', lightCalls)
  r = await req('POST', '/lights/turn', { entity_id: 'light.kitche_light', state: 'on', brightness: 200 })
  r = await req('GET', '/lights/schedule')
  check('turn: a brightness by hand pauses that light', r.body?.follow?.lights?.find((l: any) => l.entity === 'light.kitche_light')?.follow === 'paused', r.body?.follow?.lights)
}

appSrv.close()
haSrv.close()
try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* the lights db is still open on Windows */ }
console.log(`lightScheduleSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
