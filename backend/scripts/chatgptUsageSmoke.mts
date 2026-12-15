/**
 * The ChatGPT card's reader (src/lib/chatgptUsage.ts): the bridge file a Windows
 * host publishes (Publish-CodexUsage.ps1) becomes the card's view, and every
 * missing, old, failed or signed-out reading is a named state with words,
 * never zeros. Files only, in a temp folder: no network. Runs anywhere:
 *   npx tsx scripts/chatgptUsageSmoke.mts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CHATGPT_STALE_MS, parseDoc, planName, readChatGPTUsage, toUsage } from '../src/lib/chatgptUsage.js'

const NOW = Date.parse('2026-12-12T19:00:00Z')
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z')
const MIN = 60_000

const doc = (over: Record<string, unknown> = {}) => ({
  v: 1, host: 'mimir', source: 'chatgpt-backend', ts: iso(NOW - 2 * MIN), state: 'ok', why: null, httpStatus: 200,
  plan: 'plus', email: 'someone@example.com', limitReached: false,
  five: { pct: 24, windowSec: 18000, resetsAt: iso(NOW + 4 * 60 * MIN) },
  week: { pct: 19, windowSec: 604800, resetsAt: iso(NOW + 6 * 24 * 60 * MIN) },
  lastOkAt: iso(NOW - 2 * MIN),
  ...over,
})
const one = (over: Record<string, unknown> = {}) => {
  const d = parseDoc(JSON.stringify(doc(over)))
  assert.ok(d, 'document did not parse')
  return toUsage([d], NOW)
}

let n = 0
const check = async (name: string, fn: () => void | Promise<void>) => {
  await fn()
  n += 1
  console.log(`ok  ${name}`)
}

await check('a fresh reading: plan, both windows and their resets', () => {
  const u = one()
  assert.equal(u.state, 'ok')
  assert.equal(u.note, null)
  assert.equal(u.plan, 'Plus')
  assert.equal(u.kind, 'chatgpt')
  assert.deepEqual(u.quota, { sessionPct: 24, weeklyPct: 19, sessionResetsAt: iso(NOW + 4 * 60 * MIN).replace('Z', '.000Z'), weeklyResetsAt: iso(NOW + 6 * 24 * 60 * MIN).replace('Z', '.000Z'), sessionNone: false })
})
await check('a plan with only a weekly window (prolite, shown as Pro 100): the 5h says there is none, not a blank', () => {
  const u = one({ plan: 'prolite', five: null })
  assert.equal(u.state, 'ok')
  assert.equal(u.plan, 'Pro 100')
  assert.equal(u.quota?.sessionPct, null)
  assert.equal(u.quota?.sessionNone, true)
  assert.equal(u.quota?.weeklyPct, 19)
})
await check('a 5h figure dropped because its reset passed is not "no 5h limit"', () => {
  const t = NOW - 6 * 60 * MIN
  const u = one({ ts: iso(t), lastOkAt: iso(t), five: { pct: 80, windowSec: 18000, resetsAt: iso(NOW - MIN) } })
  assert.equal(u.quota?.sessionPct, null)
  assert.equal(u.quota?.sessionNone, false)
})
await check('an old file is stale, with the last numbers and how old they are', () => {
  const t = NOW - CHATGPT_STALE_MS - 10 * MIN
  const u = one({ ts: iso(t), lastOkAt: iso(t) })
  assert.equal(u.state, 'stale')
  assert.match(u.note ?? '', /^Stale: mimir has not published, numbers from 30 min ago$/)
  assert.equal(u.quota?.weeklyPct, 19)
})
await check('a failed read keeps the last good numbers, marked stale', () => {
  const u = one({ state: 'error', why: 'ChatGPT answered 502', lastOkAt: iso(NOW - 40 * MIN) })
  assert.equal(u.state, 'stale')
  assert.match(u.note ?? '', /ChatGPT answered 502, numbers from 40 min ago/)
  assert.equal(u.quota?.sessionPct, 24)
})
await check('a stale window whose reset has passed shows no figure, not an old one', () => {
  const t = NOW - 6 * 60 * MIN
  const u = one({ ts: iso(t), lastOkAt: iso(t), five: { pct: 80, windowSec: 18000, resetsAt: iso(NOW - MIN) } })
  assert.equal(u.state, 'stale')
  assert.equal(u.quota?.sessionPct, null)
  assert.equal(u.quota?.sessionResetsAt, null)
  assert.equal(u.quota?.weeklyPct, 19)
})
await check('an expired sign-in: words, no numbers', () => {
  const u = one({ state: 'expired', why: 'ChatGPT refused the sign-in (401)', five: null, week: null })
  assert.equal(u.state, 'expired')
  assert.equal(u.quota, null)
  assert.match(u.note ?? '', /^Sign-in expired/)
})
await check('signed out: "Not signed in", no numbers even with old ones in the file', () => {
  const u = one({ state: 'signed_out', why: null })
  assert.equal(u.state, 'signed_out')
  assert.equal(u.quota, null)
  assert.equal(u.note, 'Not signed in')
})
await check('an error before any good reading is "missing", not zeros', () => {
  const u = one({ state: 'error', why: 'ChatGPT did not answer', five: null, week: null, lastOkAt: null })
  assert.equal(u.state, 'missing')
  assert.equal(u.quota, null)
  assert.equal(u.note, 'ChatGPT did not answer')
})
await check('no file at all is "missing"', async () => {
  const u = await readChatGPTUsage(path.join(tmpdir(), 'no-such-codex-usage-dir'), NOW)
  assert.equal(u.state, 'missing')
  assert.equal(u.quota, null)
})
await check('bad documents are refused: wrong version, no host, bad time, junk', () => {
  assert.equal(parseDoc('{'), null)
  assert.equal(parseDoc(JSON.stringify({ ...doc(), v: 2 })), null)
  assert.equal(parseDoc(JSON.stringify({ ...doc(), host: '' })), null)
  assert.equal(parseDoc(JSON.stringify({ ...doc(), ts: 'yesterday' })), null)
})
await check('percentages are clamped and a non-number window is dropped', () => {
  const u = one({ five: { pct: 140, resetsAt: iso(NOW + MIN) }, week: { pct: 'lots' } })
  assert.equal(u.quota?.sessionPct, 100)
  assert.equal(u.quota?.weeklyPct, null)
})
await check('a BOM from PowerShell does not break the parse', () => {
  assert.ok(parseDoc('﻿' + JSON.stringify(doc())))
})
await check('plan names read as words', () => {
  assert.equal(planName('plus'), 'Plus')
  assert.equal(planName('PRO'), 'Pro')
  assert.equal(planName(null), null)
})
await check('the folder: newest good reading wins, odd names and huge files are skipped', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codex-usage-'))
  try {
    writeFileSync(path.join(dir, 'thor.json'), JSON.stringify(doc({ host: 'thor', ts: iso(NOW - 3 * 24 * 60 * MIN), lastOkAt: iso(NOW - 3 * 24 * 60 * MIN), five: { pct: 99, resetsAt: iso(NOW + MIN) } })))
    writeFileSync(path.join(dir, 'mimir.json'), JSON.stringify(doc()))
    writeFileSync(path.join(dir, 'mimir.json.123.tmp'), '{')
    writeFileSync(path.join(dir, 'big.json'), JSON.stringify(doc({ host: 'big', ts: iso(NOW), lastOkAt: iso(NOW), pad: 'x'.repeat(70 * 1024) })))
    const u = await readChatGPTUsage(dir, NOW)
    assert.equal(u.host, 'mimir')
    assert.equal(u.state, 'ok')
    assert.equal(u.quota?.sessionPct, 24)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
await check('the view carries no token, even if a file had one', () => {
  const u = one({ access_token: 'secret-token-value', tokens: { refresh_token: 'r' } })
  assert.ok(!JSON.stringify(u).includes('secret-token-value'))
  assert.ok(!JSON.stringify(u).includes('refresh_token'))
})

console.log(`chatgptUsageSmoke: ${n} passed`)
