/**
 * The live Bedroom automation of 2026-11-26 (sunrise-bedroom-2026-11-26.json, written by hand and tried on HA)
 * with the builder's 2026-11-30 fixes (849c7d1): p and k take `f | float(0)`, because HA keeps a share like
 * 4.9e-05 as text and `99 * f` failed every first tick; and the "finished:" line becomes an if that logs
 * "missed:" when the light is not on at the end. sunriseSmoke and ravenToolsSmoke both hold lib/sunrise.ts's
 * buildSunrise to this, so the two cannot drift apart again.
 */
export function withFixes(c: Record<string, unknown>): Record<string, unknown> {
  const x = structuredClone(c) as any
  const v = x.actions[0].repeat.sequence[1].variables
  v.p = v.p.replace(' * f)', ' * (f | float(0)))')
  v.k = v.k.replace(' * f)', ' * (f | float(0)))')
  const i = x.actions.findIndex((a: any) => a.action === 'logbook.log' && String(a.data.message).startsWith('finished:'))
  const fin = x.actions[i]
  const e = x.actions.find((a: any) => a.action === 'light.turn_on').target.entity_id
  x.actions[i] = {
    if: [{ condition: 'template', value_template: `{{ is_state('${e}', 'on') }}` }],
    then: [fin],
    else: [{ action: 'logbook.log', data: { ...fin.data, message: `missed: the light is {{ states('${e}') }}, so the sunrise never reached it` } }],
  }
  return x
}
