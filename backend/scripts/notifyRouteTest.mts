// Valkyrie never mails Brendon (2026-12-14): every notify, work or not, urgent or not, goes to the For you DM.
// Runs against a throwaway data dir (no push subscriptions there, no thor queue), so it sends nothing anywhere.
//   VALKYRIE_DATA_DIR=$(mktemp -d) node --import tsx scripts/notifyRouteTest.mts
// It needs work-agents.json with at least one work area (WORK_AGENTS_FILE points at another one).
import assert from 'node:assert/strict'
if (!process.env.VALKYRIE_DATA_DIR || /valkyrie\/backend\/data\/?$/.test(process.env.VALKYRIE_DATA_DIR)) {
  console.error('set VALKYRIE_DATA_DIR to a throwaway directory'); process.exit(2)
}
const { routeFor, notifyBrendon, notifyLog } = await import('../src/lib/raven/notify.js')
const { openDb } = await import('../src/lib/db.js')
const { workConf } = await import('../src/lib/workConfig.js')

const work = workConf().franchises.map((f) => f.key)
assert.ok(work.length > 0, 'work-agents.json names at least one work area')
const area = work[0]
const areas = [...work, 'personal', 'server']
for (const a of areas) for (const u of [false, true]) assert.equal(routeFor(a, u), 'dm', `routeFor(${a}, ${u})`)
console.log(`routeFor: dm for ${areas.length} areas x urgent/not`)

const auto = await notifyBrendon({ title: 'New ticket for a client (test)', text: 'Waits on your go-ahead.', area, ref: '/m/raven?msg=4745&prop=285', source: 'auto' })
const plain = await notifyBrendon({ title: 'Non-urgent work notify (test)', text: 'Just so you know.', area, source: 'raven' })
const need = await notifyBrendon({ title: 'Work needs row (test)', text: 'Send it?', area, source: 'needs' })
for (const [name, r] of [['auto proposal', auto], ['non-urgent notify', plain], ['needs row', need]] as const) {
  assert.equal(r.route, 'dm', name); assert.equal(r.sent, true, name)
  console.log(`${name}: route ${r.route}, to ${'to' in r ? r.to : '-'}`)
}
assert.ok(notifyLog(10).every((r) => r.route === 'dm' && !r.actionId), 'no log row routed to mail')
const acts = openDb('agents', '').prepare("SELECT COUNT(*) n FROM actions WHERE kind LIKE 'mail%'").get() as { n: number }
assert.equal(acts.n, 0, 'no mail action queued for thor')
console.log('no mail action queued; PASS')
process.exit(0)
