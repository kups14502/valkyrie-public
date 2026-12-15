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
    && mon.kind === 'default' && mon.entity === 'light.dresser' && mon.fromPercent === 1 && mon.toPercent === 100 && mon.fromKelvin === 2200 && mon.toKelvin === 3000, mon)
  check('default: ends on 3000K, a warm yellow (2026-12-15), and the schedule says so', S.sunrise.endKelvin === 3000, S.sunrise)
  const cool = ls.mergeSchedule(S, { sunrise: { endKelvin: 6500 } })
  check('default: endKelvin can be changed, the start stays 1% 2200K', ls.defaultSunrise(cool, '2026-11-30', 'Bedroom')?.toKelvin === 6500
    && ls.defaultSunrise(cool, '2026-11-30', 'Bedroom')?.fromKelvin === 2200 && cool.sunrise.weekday === '09:00', cool.sunrise)
  const oldStored = JSON.stringify({ ...S, sunrise: { on: true, entity: 'light.dresser', weekday: '09:00', weekend: '10:00', minutes: 30 } })
  check('default: a schedule stored before endKelvin keeps its times and ends on 3000K', ls.scheduleOf(oldStored).sunrise.endKelvin === 3000
    && ls.scheduleOf(oldStored).sunrise.minutes === 30, ls.scheduleOf(oldStored).sunrise)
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
    ['an end kelvin of 9000', { sunrise: { endKelvin: 9000 } }, /end kelvin/],
    ['an end kelvin that is not a number', { sunrise: { endKelvin: 'warm' } }, /end kelvin/],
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
  // resume from the app: a light set by hand follows again on the next tick, without being switched off and on
  const { R, sent, env, follow } = rig()
  Object.assign(R('light.office_lamp'), white(60, 3000))
  Object.assign(R('light.dresser'), white(40, 3000))
  await follow.tick()
  follow.manual(['light.office_lamp', 'light.dresser'])
  Object.assign(R('light.office_lamp'), white(30, 6500))
  Object.assign(R('light.dresser'), white(30, 6500))
  env.t += 30 * 60_000
  const n = sent.length
  await follow.tick()
  check('resume: both paused, nothing sent', sent.length === n && follow.status([R('light.office_lamp'), R('light.dresser')]).every((l) => l.follow === 'paused'))
  const was = follow.resume(['light.office_lamp', 'light.nightsand'])
  check('resume: it says which were paused', isDeepStrictEqual(was, ['light.office_lamp']), was)
  check('resume: the light reads following at once, the other stays paused', follow.status([R('light.office_lamp'), R('light.dresser')]).map((l) => l.follow).join() === 'following,paused')
  await follow.tick()
  const k = (follow.target(env.t) as { kelvin: number }).kelvin
  const out = sent.slice(n)
  check('resume: the next tick sends the sun\'s white to that light only', out.length === 1 && out[0].id === 'light.office_lamp' && out[0].p.color.kelvin === k, out)
  check('resume: it is saved', !JSON.parse(env.saved!)['light.office_lamp'].paused && !!JSON.parse(env.saved!)['light.dresser'].paused)

  // a pause from before a light went off ends with the off: set by hand as it comes back on, the pause starts then
  const first = follow.inspect('light.dresser').paused!.at
  Object.assign(R('light.dresser'), off)
  await follow.tick()
  env.t += 10 * 60 * 60_000
  follow.manual(['light.dresser'])
  check('manual: a light that was off gets a fresh pause, not the old one', follow.inspect('light.dresser').paused?.at === env.t && env.t !== first, follow.inspect('light.dresser'))
  // and on a light that is on, a second change by hand keeps the first pause's time
  const at = env.t
  env.t += 60_000
  follow.manual(['light.dresser'])
  check('manual: a second change by hand keeps the pause', follow.inspect('light.dresser').paused?.at === at)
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

// ------------------------------------------------------------ inbox warnings ---

{
  const lw = await import('../src/lib/lightWatch.ts')
  const MIN = 60_000
  const rows = [mkRow('light.office_lamp', 'Office lamp'), mkRow('light.dresser', 'Bedroom'), mkRow('light.nightsand', 'Table')]
  const meta = { ...ls.defaultSunrise(S, '2026-11-30', 'Bedroom')!, armed: '08:30:00' }
  const env = {
    t: ny('2026-11-30', '06:00'),
    haDown: false,
    cync: 'setup_error: User token invalid' as string | null,
    sunrises: [{ id: 'sunrise_bedroom_2026_11_30', automation: 'automation.sr', meta, on: true, running: false }],
    outcome: 'missed' as 'finished' | 'missed' | null,
    posts: [] as { title: string; body: string; tag: string }[],
    resolved: [] as string[],
    kv: null as string | null,
  }
  const w = lw.createLightWatch({
    rows: async () => { if (env.haDown) throw new Error('down'); return rows.map((r) => ({ ...r })) },
    sunrises: async () => env.sunrises,
    outcome: async () => env.outcome,
    cyncProblem: async () => env.cync,
    post: async (p) => { env.posts.push(p) },
    resolve: (tag) => { env.resolved.push(tag) },
    load: () => env.kv,
    save: (v) => { env.kv = v },
    now: () => env.t,
  })
  const at = async (hm: string) => { env.t = ny('2026-11-30', hm); await w.tick() }

  await at('06:00')
  check('watch: all clear at start resolves any item left from before', env.posts.length === 0 && isDeepStrictEqual(env.resolved, ['unavailable']), env)
  env.resolved.length = 0
  for (const r of rows) r.unavailable = true
  await at('06:07')
  await at('06:11')
  check('watch: unavailable under 5 minutes says nothing', env.posts.length === 0, env.posts)
  await at('06:12')
  check('watch: every light down 5 minutes with Cync not loaded: one warn naming the re-auth script',
    env.posts.length === 1 && env.posts[0].tag === 'unavailable' && env.posts[0].title === 'Every light is unavailable in Home Assistant'
    && env.posts[0].body.includes('User token invalid') && env.posts[0].body.includes('Cync-Reauth.ps1'), env.posts)
  await at('06:13')
  check('watch: the same lights do not post again', env.posts.length === 1, env.posts)

  await at('08:19')
  check('watch: a sunrise more than 10 minutes off says nothing', env.posts.length === 1, env.posts)
  await at('08:20')
  check('watch: its light down 10 minutes before its start: can\'t run', env.posts.length === 2 && env.posts[1].tag === 'sunrise-sunrise_bedroom_2026_11_30'
    && env.posts[1].title === 'Sunrise can\'t run: Bedroom is unavailable' && env.posts[1].body.startsWith('Mon Nov 30, 8:30 to 9:00 AM ET'), env.posts[1])
  await at('08:40')
  check('watch: can\'t run is said once', env.posts.length === 2, env.posts)
  env.sunrises[0].on = false
  await at('09:06')
  check('watch: not read before 2 minutes past its window', env.posts.length === 2, env.posts)
  await at('09:07')
  check('watch: ran with the light unavailable: missed, same tag', env.posts.length === 3 && env.posts[2].title === 'Sunrise missed: Bedroom'
    && env.posts[2].tag === 'sunrise-sunrise_bedroom_2026_11_30' && /unavailable, so the light never came on/.test(env.posts[2].body), env.posts[2])
  await at('09:30')
  check('watch: missed is said once, and kept across a restart', env.posts.length === 3 && JSON.parse(env.kv!).sunrise_bedroom_2026_11_30 === 'missed', env.kv)

  rows[0].unavailable = false
  await at('09:31')
  check('watch: a light back: the item names the rest', env.posts.length === 4 && env.posts[3].title === 'Bedroom and Table are unavailable in Home Assistant', env.posts[3])
  for (const r of rows) r.unavailable = false
  await at('09:32')
  check('watch: every light back resolves the item', isDeepStrictEqual(env.resolved, ['unavailable']) && env.posts.length === 4, env)

  env.haDown = true
  await at('10:00')
  await at('10:05')
  check('watch: HA not answering 5 minutes', env.posts.length === 5 && env.posts[4].title === 'Home Assistant does not answer' && env.posts[4].body.includes('10:00 AM ET'), env.posts[4])
  env.haDown = false

  // a can't-run that came back in time is resolved
  const m2 = { ...meta, date: '2026-11-30', start: '11:00', end: '11:30', armed: '11:00:00' }
  env.sunrises = [{ id: 'sunrise_table_2026_11_30', automation: 'automation.sr2', meta: { ...m2, entity: 'light.nightsand', light: 'Table' }, on: true, running: false }]
  env.resolved.length = 0
  rows[2].unavailable = true
  await at('10:50')
  await at('10:53')
  check('watch: old ids are dropped, a new can\'t run', env.posts.at(-1)?.title === 'Sunrise can\'t run: Table is unavailable' && !('sunrise_bedroom_2026_11_30' in JSON.parse(env.kv!)), { p: env.posts.at(-1), kv: env.kv })
  rows[2].unavailable = false
  env.sunrises[0].on = false
  env.outcome = 'finished'
  const n = env.posts.length
  await at('11:40')
  check('watch: it finished after all: the can\'t run item is resolved, nothing new', env.posts.length === n && env.resolved.includes('sunrise-sunrise_table_2026_11_30'), env)
  check('watch: words', lw.sunriseWhen({ date: '2026-12-05', start: '11:45', end: '12:15' }) === 'Sat Dec 5, 11:45 AM to 12:15 PM ET', lw.sunriseWhen({ date: '2026-12-05', start: '11:45', end: '12:15' }))
}

// ------------------------------------------------------------ Cync sign-in ---

{
  const cr = await import('../src/lib/cyncReauth.ts')
  type Call = { method: string; path: string; body?: any }
  const fake = (o: { flowsBefore?: boolean; flowAfter?: boolean; creds?: any; code?: string | null; final?: any; secret?: any } = {}) => {
    const calls: Call[] = []
    let reloaded = false
    const codeAsks: number[] = []
    const deps = {
      ha: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body })
        if (path.startsWith('/api/config/config_entries/entry?')) return { status: 200, text: JSON.stringify([{ entry_id: 'e1', state: 'setup_error' }]) }
        if (path.endsWith('/reload')) { reloaded = true; return { status: 200, text: '{"require_restart":false}' } }
        if (method === 'DELETE') return { status: 200, text: '{}' }
        if (path === '/api/config/config_entries/flow/new' && (body as any)?.password) return { status: 200, text: JSON.stringify(o.creds ?? { type: 'form', step_id: 'two_factor', errors: {} }) }
        if (path === '/api/config/config_entries/flow/new' && (body as any)?.two_factor_code) return { status: 200, text: JSON.stringify(o.final ?? { type: 'abort', reason: 'reauth_successful' }) }
        return { status: 404, text: '' }
      },
      flows: async () => [
        ...(o.flowsBefore !== false && !reloaded ? [{ flow_id: 'old', handler: 'cync', context: { source: 'reauth' } }] : []),
        ...(reloaded && o.flowAfter !== false ? [{ flow_id: 'new', handler: 'cync', context: { source: 'reauth' } }] : []),
        { flow_id: 'bt', handler: 'bluetooth', context: { source: 'integration_discovery' } },
      ],
      secret: () => (o.secret === undefined ? { email: 'someone@example.com', password: 'pw' } : o.secret),
      mailCode: async (since: number) => { codeAsks.push(since); return o.code === undefined ? '123456' : o.code },
      now: () => Date.parse('2026-11-30T15:00:00Z'),
      pause: async () => {},
    }
    return { deps, calls, codeAsks }
  }

  let f = fake()
  let r = await cr.cyncReauth(f.deps)
  const posts = f.calls.filter((c) => c.method === 'POST').map((c) => c.path)
  check('cync: the old flow goes, the entry reloads, password then the mailed code: signed in', isDeepStrictEqual(r, { ok: true })
    && f.calls.some((c) => c.method === 'DELETE' && c.path.endsWith('/flow/old'))
    && isDeepStrictEqual(posts, ['/api/config/config_entries/entry/e1/reload', '/api/config/config_entries/flow/new', '/api/config/config_entries/flow/new'])
    && f.calls[f.calls.length - 2].body.password === 'pw' && f.calls[f.calls.length - 1].body.two_factor_code === '123456'
    && isDeepStrictEqual(f.codeAsks, [Date.parse('2026-11-30T15:00:00Z') / 1000]), { r, calls: f.calls })
  f = fake({ flowAfter: false })
  check('cync: the entry loads after a reload: no sign-in needed (null)', await cr.cyncReauth(f.deps) === null && !f.calls.some((c) => c.body?.password))
  f = fake({ creds: { type: 'form', step_id: 'reauth_confirm', errors: { base: 'invalid_auth' } } })
  r = await cr.cyncReauth(f.deps)
  check('cync: a wrong password fails and says so', r?.ok === false && /reauth_confirm/.test((r as any).reason) && /invalid_auth/.test((r as any).reason) && f.codeAsks.length === 0, r)
  f = fake({ code: null })
  r = await cr.cyncReauth(f.deps)
  check('cync: no code in the mail fails', r?.ok === false && /none reached the mailbox/.test((r as any).reason) && !f.calls.some((c) => c.body?.two_factor_code), r)
  f = fake({ secret: null })
  r = await cr.cyncReauth(f.deps)
  check('cync: no stored password fails before touching HA', r?.ok === false && /no Cync password is stored/.test((r as any).reason) && f.calls.length === 0, r)
  f = fake({ creds: { type: 'abort', reason: 'reauth_successful' } })
  check('cync: no code asked for: signed in on the password', isDeepStrictEqual(await cr.cyncReauth(f.deps), { ok: true }) && f.codeAsks.length === 0)

  // the watch: every light down 2 minutes signs Cync in first; the inbox hears only of a failure
  const lw = await import('../src/lib/lightWatch.ts')
  const run = async (results: (null | { ok: true } | { ok: false; reason: string })[]) => {
    const rows = [mkRow('light.office_lamp', 'Office lamp'), mkRow('light.dresser', 'Bedroom')]
    const env = { t: ny('2026-12-01', '06:00'), posts: [] as any[], resolved: [] as string[], tries: 0 }
    const w = lw.createLightWatch({
      rows: async () => rows.map((r) => ({ ...r })),
      sunrises: async () => [],
      outcome: async () => null,
      cyncProblem: async () => 'setup_error: User token invalid',
      reauth: async () => { const res = results[Math.min(env.tries, results.length - 1)]; env.tries += 1; return res },
      post: async (p) => { env.posts.push(p) },
      resolve: (tag) => { env.resolved.push(tag) },
      load: () => null,
      save: () => {},
      now: () => env.t,
    })
    const at = async (hm: string) => { env.t = ny('2026-12-01', hm); await w.tick() }
    return { rows, env, at }
  }
  {
    const { rows, env, at } = await run([{ ok: true }])
    await at('06:00')
    for (const r of rows) r.unavailable = true
    await at('06:07')
    await at('06:08')
    check('watch+cync: not before 2 minutes', env.tries === 0, env)
    await at('06:09')
    check('watch+cync: every light down 2 minutes signs Cync in', env.tries === 1 && env.posts.length === 0, env)
    await at('06:12')
    await at('06:15')
    check('watch+cync: signed in, nothing in the inbox while the bulbs come back', env.posts.length === 0 && env.tries === 1, env.posts)
    for (const r of rows) r.unavailable = false
    await at('06:16')
    check('watch+cync: back, still nothing posted', env.posts.length === 0, env.posts)
  }
  {
    const { rows, env, at } = await run([{ ok: true }])
    await at('06:00')
    for (const r of rows) r.unavailable = true
    await at('06:07')
    await at('06:09')
    await at('06:18')
    check('watch+cync: signed in but the bulbs stay down: held 10 minutes', env.posts.length === 0, env.posts)
    await at('06:20')
    check('watch+cync: then the inbox hears, power and Wi-Fi', env.posts.length === 1 && /still unavailable/.test(env.posts[0].body), env.posts)
  }
  {
    const { rows, env, at } = await run([{ ok: false, reason: 'Cync did not take the sign-in: form at reauth_confirm (invalid_auth)' }])
    await at('06:00')
    for (const r of rows) r.unavailable = true
    await at('06:07')
    await at('06:09')
    await at('06:11')
    check('watch+cync: a failed sign-in waits for the 5-minute mark', env.posts.length === 0, env.posts)
    await at('06:12')
    check('watch+cync: a failed sign-in is posted with why and the by-hand script', env.posts.length === 1 && env.posts[0].title === 'Cync sign-in failed: every light is unavailable'
      && /invalid_auth/.test(env.posts[0].body) && env.posts[0].body.includes('Cync-Reauth.ps1'), env.posts)
    await at('06:30')
    check('watch+cync: no second try inside 30 minutes', env.tries === 1, env.tries)
    await at('06:39')
    await at('07:09')
    await at('07:39')
    check('watch+cync: 3 tries an outage at most, 30 minutes apart', env.tries === 3 && env.posts.length === 1, { tries: env.tries, posts: env.posts.length })
  }
  {
    const { rows, env, at } = await run([null])
    await at('06:00')
    for (const r of rows) r.unavailable = true
    await at('06:07')
    await at('06:09')
    await at('06:12')
    await at('06:45')
    check('watch+cync: Cync signed in fine: one try, the warning says the bulbs are off the network', env.tries === 1 && env.posts.length === 1
      && /off the network/.test(env.posts[0].body), env)
  }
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
  check('schedule: tomorrow\'s default runs 1% 2200K up to 100% 3000K', isDeepStrictEqual(
    (({ fromPercent, fromKelvin, toPercent, toKelvin }) => ({ fromPercent, fromKelvin, toPercent, toKelvin }))(sr.sunriseOf(configs.get(tid))!),
    { fromPercent: 1, fromKelvin: 2200, toPercent: 100, toKelvin: 3000 }), sr.sunriseOf(configs.get(tid)))
  check('schedule: the view says the ramp, each morning\'s default too', /ramp from 1% 2200K to 100% 3000K, ending/.test(r.body?.sunrise?.words ?? '')
    && r.body.sunrise.mornings.find((m: any) => m.date === tomorrow)?.default?.to === '100% 3000K', r.body?.sunrise)

  // a default an older build saved (ending on 6500K) is saved again by the standing pass as the schedule makes it now;
  // today's one-time sunrise (its own 6500K) is left as it is, and a default that already matches is not saved again
  configs.set(tid, { ...sr.buildSunrise({ ...tomorrowDefault, toKelvin: 6500 }), id: tid })
  const todayOne = configs.get(sr.sunriseId('Bedroom', today))
  let failedStanding = await route.ensureStanding()
  check('standing: an old 6500K default is rebuilt at 3000K, nothing else', failedStanding.length === 0 && sr.sunriseOf(configs.get(tid))?.toKelvin === 3000
    && sr.sunriseOf(configs.get(tid))?.kind === 'default' && sr.sunriseOf(configs.get(tid))?.start === tomorrowDefault.start
    && configs.get(sr.sunriseId('Bedroom', today)) === todayOne && sr.sunriseOf(todayOne)?.toKelvin === 6500, { failedStanding, c: sr.sunriseOf(configs.get(tid)) })
  const settled = configs.get(tid)
  failedStanding = await route.ensureStanding()
  check('standing: a default that matches is left alone', failedStanding.length === 0 && configs.get(tid) === settled, failedStanding)

  check('schedule: the sleep automation in HA', isDeepStrictEqual(ls.sleepFactsOf(configs.get(ls.SLEEP_ID)), { version: 1, weeknight: '01:00', weekend: '02:00', lights: ['light.office_lamp', 'light.dresser', 'light.nightsand', 'light.tv_strip', 'light.kitche_light'] }), configs.get(ls.SLEEP_ID))
  const mornings = r.body?.sunrise?.mornings ?? []
  check('schedule: the coming mornings say what runs', mornings.find((m: any) => m.date === tomorrow)?.runs === 'the default'
    && mornings.find((m: any) => m.date === today)?.runs === 'a one-time sunrise in its place', mornings)
  check('schedule: the view has follow and sleep', r.body?.follow?.on === true && r.body.follow.running === true && r.body.follow.now?.mode === 'night'
    && /^every light off at 1:00 AM ET Sun-Thu nights and 2:00 AM ET Fri-Sat nights$/.test(r.body.sleep?.words ?? '') && !!r.body.sleep.next, r.body?.follow)

  // a one-time sunrise saved by an older builder (before the 2026-11-30 fixes) is saved again as this one makes it.
  // Two days out: reapplyDefaults (today and tomorrow, defaults only) never touches it, so only refreshSunrises can.
  const later = ls.nextDate(tomorrow)
  const lid = sr.sunriseId('Bedroom', later)
  r = await req('POST', '/lights/sunrise', { sunrise: { ...oneTime, date: later, start: '07:00', end: '07:30', armed: '07:00:00' } })
  const stale = structuredClone(configs.get(lid)) as any
  stale.actions[0].repeat.sequence[1].variables.p = '{{ (1 + 99 * f) | round(0) | int }}'
  configs.set(lid, stale)
  await new Promise((res) => setTimeout(res, 1500))
  await req('GET', '/lights')
  r = await req('POST', '/lights/schedule', {})
  const rebuilt = configs.get(lid)
  check('schedule: a sunrise from an older builder is saved again, and stays on', r.status === 200 && rebuilt !== stale
    && isDeepStrictEqual(rebuilt, sr.buildSunrise(sr.sunriseOf(rebuilt)!)) && autoOf(lid)?.state === 'on', rebuilt)
  await req('DELETE', `/lights/sunrise/${lid}`)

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

  // the app's resume: that light follows again at once, the sun's color sent now (once the change by hand has landed:
  // a light with a change on its way waits a tick)
  for (let i = 0; i < 40; i++) {
    const rows = (await req('GET', '/lights')).body as any[]
    if (rows?.find((l) => l.entity_id === 'light.kitche_light')?.pending === false) break
    await new Promise((res) => setTimeout(res, 250))
  }
  lightCalls.length = 0
  r = await req('POST', '/lights/follow/resume', { entity_id: ['light.kitche_light'] })
  const kitchen = r.body?.follow?.lights?.find((l: any) => l.entity === 'light.kitche_light')
  check('resume: the route hands the light back, and says which were paused', r.status === 200 && r.body.ok === true && isDeepStrictEqual(r.body.resumed, ['light.kitche_light'])
    && kitchen?.follow === 'following' && !kitchen.pausedAt, r.body)
  // the send goes through the engine's queue (and a tick already under way finishes first)
  for (let i = 0; i < 60 && !lightCalls.some((c) => c.body.entity_id === 'light.kitche_light'); i++) await new Promise((res) => setTimeout(res, 250))
  check('resume: the night color goes to that light at once', lightCalls.some((c) => c.body.entity_id === 'light.kitche_light' && Array.isArray(c.body.rgb_color)), lightCalls)
  r = await req('POST', '/lights/follow/resume', { entity_id: 'light.nope' })
  check('resume: refuses a light that is not one of the lights', r.status === 400, r)
  r = await req('POST', '/lights/follow/resume', {})
  check('resume: refuses no light', r.status === 400, r)

  // the app's switch writes the same follow.on the light_schedule tool does, and both read it back
  r = await req('POST', '/lights/schedule', { follow: { on: false } })
  const offView = await req('GET', '/lights/schedule')
  check('switch: follow off is saved and read back off', r.status === 200 && r.body.follow.on === false && r.body.schedule.follow.on === false
    && offView.body.follow.on === false && offView.body.follow.now === null, offView.body?.follow)
  r = await req('POST', '/lights/schedule', { follow: { on: true } })
  const onView = await req('GET', '/lights/schedule')
  check('switch: follow on again, the rest of the schedule kept', r.status === 200 && onView.body.follow.on === true && onView.body.follow.now?.mode === 'night'
    && onView.body.schedule.sleep.on === false && onView.body.schedule.sunrise.weekday === '08:00', onView.body)
}

appSrv.close()
haSrv.close()
try { fs.rmSync(scratch, { recursive: true, force: true }) } catch { /* the lights db is still open on Windows */ }
console.log(`lightScheduleSmoke: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
