// CHATGPT: the ChatGPT subscription (the Codex sign-in) shown beside the Claude accounts, from the `chatgpt`
// field of GET /api/ai-usage (backend src/lib/chatgptUsage.ts). It is shown only: never in the Claude account
// list, never the headline account, never what the Raven strip follows. Every read is a fake in the backend's
// own shape; nothing here writes.
//
//   usage    AI > Usage: a ChatGPT panel with the plan, 5h and week percent with bars, resets in New York time
//            labeled ET; the Claude list and the "thor is on" headline unchanged (phone, desktop)
//   states   AI > Usage for each state: stale keeps the numbers dimmed and says so with their age; not signed in,
//            sign-in expired and no reading yet say so in words with no percent at all; an older backend with no
//            chatgpt field shows no panel
//   dash     the Dashboard's AI tile: ChatGPT's two meters under the Claude ones with ET resets, and "Not signed
//            in" in words when there are no numbers (phone, desktop)
//   raven    the Raven header strip: ChatGPT rides along only when the row has room (a desktop: in full, or as
//            "GPT 24% 19%" when the room is short), never cut
//            and never over another item; its numbers and ET resets are in the strip's title on every screen

import { sleep } from '../lib/cdp.mjs'
import { layoutReport } from '../lib/checks.mjs'
import { ravenBackend } from './raven.mjs'

const ok = (body) => ({ status: 200, body })
const iso = (ms) => new Date(ms).toISOString()
const MIN = 60_000
const DAY = 86_400_000

/** The page's resetET, in Node: "7:57 PM ET" when it is today in New York, else "Dec 19, 2:06 AM ET" (short: "Sat 2:06 AM ET" inside 6 days, else "12/19 2:06 AM ET"). */
function et(ms, now = Date.now(), short = false) {
  const tz = 'America/New_York'
  const day = (x) => new Date(x).toLocaleDateString('en-US', { timeZone: tz })
  const time = new Date(ms).toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
  if (day(ms) === day(now)) return `${time} ET`
  if (short && ms - now < 6 * DAY) return `${new Date(ms).toLocaleDateString('en-US', { timeZone: tz, weekday: 'short' })} ${time} ET`
  if (short) return `${new Date(ms).toLocaleDateString('en-US', { timeZone: tz, month: 'numeric', day: 'numeric' })} ${time} ET`
  return `${new Date(ms).toLocaleDateString('en-US', { timeZone: tz, month: 'short', day: 'numeric' })}, ${time} ET`
}

/** The chatgpt field in each state the backend sends. Resets are fixed when the body is made. */
function gpt(state, t = Date.now()) {
  const base = { id: 'chatgpt', kind: 'chatgpt', label: 'ChatGPT', plan: 'Plus', email: 'gpt@example.invalid', limitReached: false, host: 'host-a', checkedAt: iso(t - 2 * MIN) }
  const quota = { sessionPct: 24, weeklyPct: 19, sessionResetsAt: iso(t + 170 * MIN), weeklyResetsAt: iso(t + 6 * DAY + 3 * 60 * MIN) }
  switch (state) {
    case 'ok': return { ...base, state, note: null, quota, readAt: iso(t - 2 * MIN) }
    // a plan with no 5-hour window (Prolite, an older backend's name for Pro 100): ChatGPT sends only the week
    case 'week_only': return { ...base, plan: 'Prolite', state: 'ok', note: null, quota: { ...quota, sessionPct: null, sessionResetsAt: null, sessionNone: true }, readAt: iso(t - 2 * MIN) }
    case 'stale': return { ...base, state, note: 'Stale: host-a has not published, numbers from 45 min ago', quota, readAt: iso(t - 45 * MIN) }
    case 'signed_out': return { ...base, plan: null, email: null, state, note: 'Not signed in', quota: null, readAt: null }
    case 'expired': return { ...base, state, note: 'Sign-in expired: ChatGPT refused the sign-in (401)', quota: null, readAt: iso(t - 3 * DAY) }
    default: return { ...base, plan: null, email: null, state: 'missing', note: 'No reading yet from the Codex sign-in', quota: null, readAt: null, checkedAt: null, host: null }
  }
}

/** GET /api/ai-usage: two Claude accounts (generic names: this repo is public), plus ChatGPT in `state` (none: no field). */
function usage(state, t = Date.now()) {
  const b = { tokens: 0, costUSD: 0, messages: 0 }
  const acct = (id, label, five, week) => ({
    id, kind: 'claude', label, email: `${id}@example.invalid`, subscription: 'max', byModel: {}, session: null, today: b, last7d: b, last30d: b,
    quota: { sessionPct: five, weeklyPct: week, sessionResetsAt: iso(t + 130 * MIN), weeklyResetsAt: iso(t + 2 * DAY), status: 'allowed' }, authError: null,
  })
  const body = {
    claude: { today: b, last7d: b, last30d: b, byModel: {}, session: null, quota: null },
    aiClients: [acct('acct-a', 'Account A', 41, 62), acct('acct-b', 'Account B', 7, 30)],
    updatedAt: iso(t),
  }
  return state === 'none' ? body : { ...body, chatgpt: gpt(state, t) }
}

const switchBody = { hosts: [{ host: 'thor', active: { id: 'acct-a', label: 'Account A' }, adopted: true }, { host: 'odin', active: { id: 'acct-b', label: 'Account B' }, adopted: true }] }

function mockUsage(page, state, t) {
  page.mock('/api/ai-usage', () => ok(usage(state, t)))
  page.mock('/api/account-switch', () => ok(switchBody))
  page.mock('/api/account-switch/signin', () => ok({ requests: [], vault: [] }))
}

async function shellUp(page) {
  await page.waitFor(() => document.querySelector('.vl-nav[data-ready]') || document.querySelector('.vl-setbar'), { timeout: 12_000, message: 'the v2 shell did not come up' })
}

async function fits(t, page, tag) {
  const r = await page.eval(layoutReport)
  t.check(!r.crash, `${tag}: the crash screen is showing`)
  t.check(r.docSW <= r.W + 1, `${tag}: the page is wider than the viewport (${r.docSW} > ${r.W})${r.wide?.length ? `: ${r.wide.join(', ')}` : ''}`)
}

/** AI > Usage's ChatGPT panel and the Claude parts around it, as read off the page. */
function usageSnap() {
  const tx = (e) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim()
  const p = document.querySelector('.vl-page[data-active] .vc-u-gpt') ?? document.querySelector('.vc-u-gpt')
  const row = p?.querySelector('.vc-u-row:not(.vc-u-cols)')
  return {
    panel: !!p,
    state: p?.getAttribute('data-state') ?? null,
    head: tx(p?.querySelector('.vc-u-head')),
    name: tx(row?.querySelector('.vc-u-name > .vl-ellipsis')),
    email: tx(row?.querySelector('.vc-u-email > span')),
    cells: [...(row?.querySelectorAll('.vc-u-cell b') ?? [])].map(tx),
    bars: row?.querySelectorAll('.vc-u-cell .vl-bar').length ?? 0,
    resets: [...(row?.querySelectorAll('.vc-u-cell .vc-u-reset') ?? [])].map(tx),
    note: tx(row?.querySelector('.vc-u-note')),
    dead: tx(row?.querySelector('.vc-u-dead')),
    old: !!row?.hasAttribute('data-old'),
    all: tx(p),
    claudeRows: [...document.querySelectorAll('.vc-u-accts .vc-u-row:not(.vc-u-cols) .vc-u-name > .vl-ellipsis')].map(tx),
    headline: tx(document.querySelector('.vc-u-top .vc-acct')),
  }
}

function usageTest(device) {
  return {
    name: `gpt:usage:${device}`,
    group: 'chatgpt',
    device,
    timeout: 60_000,
    async run(t) {
      const page = await t.page()
      const now = Date.now()
      mockUsage(page, 'ok', now)
      await page.goto('/m/ai/usage')
      await shellUp(page)
      await page.waitFor(() => document.querySelector('.vc-u-gpt .vc-u-cell'), { timeout: 15_000, message: 'no ChatGPT panel with numbers on AI > Usage' })
      const s = await page.eval(usageSnap)
      t.check(/^ChatGPT/.test(s.head) && /Plus plan/.test(s.head), `the panel head reads "${s.head}", want ChatGPT and "Plus plan"`)
      t.check(s.name === 'ChatGPT Plus', `the row reads "${s.name}", want "ChatGPT Plus"`)
      t.check(s.email === 'gpt@example.invalid', `the row's email reads "${s.email}"`)
      t.check(JSON.stringify(s.cells) === JSON.stringify(['24%', '19%']) && s.bars === 2, `the windows read ${JSON.stringify(s.cells)} with ${s.bars} bars, want 24% and 19% with two bars`)
      const want = [`Resets ${et(now + 170 * MIN, now)}`, `Resets ${et(now + 6 * DAY + 3 * 60 * MIN, now)}`]
      t.check(JSON.stringify(s.resets) === JSON.stringify(want), `the resets read ${JSON.stringify(s.resets)}, want ${JSON.stringify(want)} (New York time, labeled ET)`)
      t.check(!s.note && s.state === 'ok', `a live reading shows a note "${s.note}" (state ${s.state})`)
      t.check(JSON.stringify(s.claudeRows) === JSON.stringify(['Account A', 'Account B']), `the Claude accounts list reads ${JSON.stringify(s.claudeRows)}: ChatGPT must not be one of them`)
      t.check(/Account A/.test(s.headline) && !/ChatGPT/.test(s.headline), `the headline reads "${s.headline}", want Account A (thor's), never ChatGPT`)
      t.check(!/\u2014/.test(s.all), `the panel has an em dash: "${s.all}"`)
      await fits(t, page, `/m/ai/usage chatgpt @${device}`)
      await page.eval(() => document.querySelector('.vc-u-gpt')?.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await sleep(250)
      t.check(page.writes.length === 0, `the view sent ${page.writes.length} write(s)`)
      await t.shot(page, 'usage')
    },
  }
}

function statesTest() {
  return {
    name: 'gpt:usage:states',
    group: 'chatgpt',
    device: 'desktop',
    timeout: 120_000,
    async run(t) {
      const page = await t.page()
      let state = 'stale'
      const now = Date.now()
      page.mock('/api/ai-usage', () => ok(usage(state, now)))
      page.mock('/api/account-switch', () => ok(switchBody))
      page.mock('/api/account-switch/signin', () => ok({ requests: [], vault: [] }))
      const load = async (st) => {
        state = st
        // a fresh view each time: the persisted usage cache would show the last state first
        await page.eval(() => { try { localStorage.removeItem('v2.q.usage') } catch { /* private mode */ } })
        await page.goto('/m/ai/usage')
        await shellUp(page)
        await page.waitFor(() => document.querySelector('.vc-u-top .vc-acct')?.textContent, { timeout: 15_000, message: `${st}: the usage view did not come up` })
        await sleep(300)
        return page.eval(usageSnap)
      }
      await page.goto('/m/ai/usage')
      const stale = await load('stale')
      t.check(stale.state === 'stale' && stale.old, `stale: the panel's state is ${stale.state}, dimmed ${stale.old}`)
      t.check(JSON.stringify(stale.cells) === JSON.stringify(['24%', '19%']), `stale: the last numbers read ${JSON.stringify(stale.cells)}, want them kept`)
      t.check(/Stale/.test(stale.head) && /numbers from 45 min ago/.test(stale.note), `stale: head "${stale.head}", note "${stale.note}", want "Stale" and the numbers' age`)
      await t.shot(page, 'stale')
      for (const [st, words] of [['signed_out', 'Not signed in'], ['expired', 'Sign-in expired'], ['missing', 'No reading yet']]) {
        const s = await load(st)
        t.check(s.panel && s.state === st, `${st}: the panel is ${s.panel ? `in state ${s.state}` : 'missing'}`)
        t.check(s.dead === words, `${st}: the row says "${s.dead}", want "${words}"`)
        t.check(s.cells.length === 0 && !/\d+%/.test(s.all), `${st}: the panel shows a percent: "${s.all}"`)
        if (st === 'expired') t.check(/refused the sign-in \(401\)/.test(s.note), `expired: the reason reads "${s.note}"`)
        if (st === 'signed_out') await t.shot(page, 'signed-out')
      }
      const wk = await load('week_only')
      t.check(wk.state === 'ok' && JSON.stringify(wk.cells) === JSON.stringify(['19%']) && wk.bars === 1, `week only: the windows read ${JSON.stringify(wk.cells)} with ${wk.bars} bars, want the week alone, 19% with one bar`)
      t.check(!/5h|5 h|No 5h limit/i.test(wk.all) && /Pro 100/.test(wk.all) && !/Prolite/.test(wk.all) && !/--/.test(wk.all), `week only: the panel reads "${wk.all}", want "Pro 100" and no 5h, "Prolite" or "--"`)
      await t.shot(page, 'week-only')
      const none = await load('none')
      t.check(!none.panel, 'an older backend with no chatgpt field still shows a ChatGPT panel')
      t.check(JSON.stringify(none.claudeRows) === JSON.stringify(['Account A', 'Account B']), `with no chatgpt field the Claude list reads ${JSON.stringify(none.claudeRows)}`)
      t.check(page.writes.length === 0, `the view sent ${page.writes.length} write(s)`)
    },
  }
}

function dashTest(device) {
  return {
    name: `gpt:dash:${device}`,
    group: 'chatgpt',
    device,
    timeout: 90_000,
    async run(t) {
      const page = await t.page()
      let state = 'ok'
      const now = Date.now()
      page.mock('/api/ai-usage', () => ok(usage(state, now)))
      page.mock('/api/account-switch', () => ok(switchBody))
      await page.goto('/m/dashboard')
      await shellUp(page)
      await page.waitFor(() => document.querySelector('.hm-g-gpt .hm-meter'), { timeout: 20_000, message: 'no ChatGPT meters on the Dashboard AI tile' })
      const snap = () => page.eval(() => {
        const tx = (e) => (e?.textContent ?? '').replace(/\s+/g, ' ').trim()
        const g = document.querySelector('.hm-g-gpt')
        const r = g?.getBoundingClientRect()
        const tile = g?.closest('.hm-ai')?.getBoundingClientRect()
        return {
          name: tx(g?.querySelector('.hm-g-gpt-name')),
          vals: [...(g?.querySelectorAll('.hm-meter-val') ?? [])].map(tx),
          notes: [...(g?.querySelectorAll('.hm-meter-note') ?? [])].map(tx),
          words: tx(g?.querySelector('.hm-g-gpt-head .hm-alert')),
          foot: tx(g?.querySelector('.hm-g-foot')),
          all: tx(g),
          inside: !!r && !!tile && r.left >= tile.left - 1 && r.right <= tile.right + 1 && r.bottom <= tile.bottom + 1,
          claude: [...document.querySelectorAll('.hm-ai .hm-g-meters:not(.hm-g-gpt) .hm-meter-val')].map(tx),
        }
      })
      const s = await snap()
      t.check(s.name === 'ChatGPT Plus', `the tile's ChatGPT name reads "${s.name}"`)
      t.check(JSON.stringify(s.vals) === JSON.stringify(['24%', '19%']), `the ChatGPT meters read ${JSON.stringify(s.vals)}, want 24% and 19%`)
      const want = [`Resets ${et(now + 170 * MIN, now, true)}`, `Resets ${et(now + 6 * DAY + 3 * 60 * MIN, now, true)}`]
      t.check(JSON.stringify(s.notes) === JSON.stringify(want), `the ChatGPT resets read ${JSON.stringify(s.notes)}, want ${JSON.stringify(want)}`)
      // the whole reset, ET included, fits the tile (no ellipsis)
      const cut = await page.eval(() => [...document.querySelectorAll('.hm-g-gpt .hm-meter-note')].some((n) => n.scrollWidth > n.clientWidth + 1))
      t.check(!cut, 'a ChatGPT reset is cut short in the tile')
      t.check(JSON.stringify(s.claude) === JSON.stringify(['41%', '62%']), `the Claude meters read ${JSON.stringify(s.claude)}, want thor's Account A (41%, 62%)`)
      t.check(s.inside, 'the ChatGPT meters spill out of the AI tile')
      t.check(!/\u2014/.test(s.all), `an em dash in "${s.all}"`)
      await fits(t, page, `/m/dashboard chatgpt @${device}`)
      await page.eval(() => document.querySelector('.hm-g-gpt')?.scrollIntoView({ block: 'center', behavior: 'instant' }))
      await sleep(250)
      await t.shot(page, 'dash')
      // signed out: words, no zeros
      state = 'signed_out'
      await page.eval(() => { try { localStorage.removeItem('v2.q.usage') } catch { /* private mode */ } })
      await page.goto('/m/dashboard')
      await shellUp(page)
      await page.waitFor(() => /Not signed in/.test(document.querySelector('.hm-g-gpt')?.textContent ?? ''), { timeout: 20_000, message: 'signed out: the tile does not say "Not signed in"' })
      const o = await snap()
      t.check(o.vals.length === 0 && !/\d+%/.test(o.all), `signed out: the tile shows a percent: "${o.all}"`)
      t.check(page.writes.length === 0, `the Dashboard sent ${page.writes.length} write(s)`)
    },
  }
}

function ravenTest(device) {
  return {
    name: `gpt:raven:${device}`,
    group: 'chatgpt',
    device,
    timeout: 240_000,
    async run(t) {
      const page = await t.page()
      ravenBackend(page)
      const now = Date.now()
      mockUsage(page, 'ok', now)
      await page.goto('/m/raven')
      await page.waitFor(() => /Account A/.test(document.querySelector('.rv-head > .rv-use')?.textContent ?? ''), { timeout: 120_000, interval: 400, message: 'no usage strip in the Raven header' })
      await sleep(500)
      const s = await page.eval(() => {
        const head = document.querySelector('.rv-head')
        const el = head?.querySelector(':scope > .rv-use')
        const g = el?.querySelector(':scope > .rv-use-gpt')
        const r = g?.getBoundingClientRect()
        const hr = head?.getBoundingClientRect()
        const others = [...(head?.children ?? [])].filter((c) => c !== el && getComputedStyle(c).position !== 'absolute')
        const hit = r ? others.filter((c) => { const k = c.getBoundingClientRect(); return k.width > 0 && r.left < k.right - 1 && r.right > k.left + 1 && r.top < k.bottom - 1 && r.bottom > k.top + 1 }).map((c) => c.className) : []
        return {
          fit: el?.getAttribute('data-fit'),
          own: el?.hasAttribute('data-own'),
          title: el?.getAttribute('title') ?? '',
          aria: el?.getAttribute('aria-label') ?? '',
          gpt: g ? (g.textContent ?? '').replace(/\s+/g, ' ').trim() : null,
          inside: !r || (!!hr && r.left >= hr.left - 1 && r.right <= hr.right + 1),
          hit,
          acct: (el?.querySelector(':scope > .rv-use-acct')?.textContent ?? '').trim(),
        }
      })
      const want = `ChatGPT Plus: 5 hours 24%, resets ${et(now + 170 * MIN, now)}; week 19%, resets ${et(now + 6 * DAY + 3 * 60 * MIN, now)}`
      t.check(s.title.includes(want), `the strip's title lacks "${want}": ${JSON.stringify(s.title)}`)
      t.check(s.acct === 'Account A', `the strip follows "${s.acct}", want thor's Account A, never ChatGPT`)
      t.check(s.inside && !s.hit.length, `ChatGPT's part is outside the header or over ${JSON.stringify(s.hit)}`)
      if (s.fit === 'xl') t.check(/^ChatGPT Plus 5h 24% week 19%$/.test(s.gpt ?? ''), `at fit xl ChatGPT's part reads "${s.gpt}"`)
      else if (s.fit === 'xs') t.check(/^GPT ?24% ?19%$/.test(s.gpt ?? ''), `at fit xs ChatGPT's part reads "${s.gpt}"`)
      else t.check(s.gpt === null, `ChatGPT's part shows at fit ${s.fit}: "${s.gpt}"`)
      // a 1600 px desktop keeps the whole Claude strip (both resets) and has room for ChatGPT beside it
      if (device === 'desktop') t.check((s.fit === 'xl' || s.fit === 'xs') && !s.own, `desktop: a 1600 px row has no room for ChatGPT (fit ${s.fit}${s.own ? ', own line' : ''})`)
      if (device === 'phone') t.check(s.fit !== 'xl' && s.fit !== 'xs', 'phone: ChatGPT squeezed into the strip')
      await fits(t, page, `/m/raven chatgpt @${device}`)
      await t.shot(page, 'raven')
    },
  }
}

export function chatgptTests() {
  return [usageTest('phone'), usageTest('desktop'), statesTest(), dashTest('phone'), dashTest('desktop'), ravenTest('phone'), ravenTest('desktop')]
}
