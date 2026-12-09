// OPENDOC: one document on thor (src/v2/screens/OpenDoc.tsx, /m/open?path=), the link Raven's thor_file_link
// makes, over fakes in backend/src/routes/thorDocs.ts's shapes. Every write is answered in the browser.
// Generic names only: this repo is public.
//
//   view:<device>  name, folder, size, modified time in ET, Open on PC and Download; on the phone the two
//                  buttons stack, each a full thumb wide; nothing wider than the screen (phone and desktop)
//   open           Open on PC sends POST /api/thor-doc/open with the path, and says it is opening
//   download       Download reads /api/thor-doc/file with the path: the desktop saves it under its own
//                  name; the phone hands it to the share sheet as a File of its real type
//   refused        a path thor refuses: its reason on the page and no button to press
//   nopath         /m/open alone says what the page is for

import { sleep } from '../lib/cdp.mjs'
import { layoutReport } from '../lib/checks.mjs'
import { quietThor } from '../lib/fixtures.mjs'

const ok = (body, status = 200) => ({ status, body })
const PATH = 'C:\\Users\\Example\\Documents\\Reports\\Quarterly Report (final).docx'
const ROUTE = `/m/open?path=${encodeURIComponent(PATH).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`
// Dec 1 2026, 3:05 PM New York
const MTIME = Date.parse('2026-12-01T20:05:00Z')

function fakes(page, { refuse = null } = {}) {
  const st = { stats: [], files: [] }
  page.mock('/api/thor-doc', ({ query }) => {
    st.stats.push(query.path)
    if (refuse) return ok({ error: refuse }, 415)
    return ok({ path: query.path, name: 'Quarterly Report (final).docx', folder: 'C:\\Users\\Example\\Documents\\Reports', root: 'Documents', size: 42_276, mtime: MTIME, type: 'docx' })
  })
  page.mock('/api/thor-doc/file', ({ query }) => {
    st.files.push(query.path)
    return { status: 200, body: 'PK fake docx bytes', type: 'application/octet-stream' }
  })
  page.onWrite((w) => {
    if (w.method === 'POST' && w.path === '/api/thor-doc/open') return ok({ ok: true })
    return undefined
  })
  return st
}

const pageUp = (page) => page.waitFor(() => !!document.querySelector('.od .od-name'), { timeout: 12_000, message: 'the document page did not come up' })
const loaded = (page) => page.waitFor(() => document.querySelector('.od-card')?.dataset.state === 'ok', { timeout: 10_000, message: "the document's facts did not load" })
const text = (page, sel) => page.eval((s) => document.querySelector(s)?.innerText.replace(/\s+/g, ' ').trim() ?? '', sel)

async function waitW(page, n, timeout = 6000) {
  const t0 = Date.now()
  while (page.writes.length < n && Date.now() - t0 < timeout) await sleep(50)
  if (page.writes.length < n) throw new Error(`expected ${n} write(s), the page sent ${page.writes.length}`)
  return page.writes[n - 1]
}

async function fits(t, page, tag) {
  const r = await page.eval(layoutReport)
  t.check(!r.crash, `${tag}: the crash screen is showing`)
  t.check(r.docSW <= r.W + 1, `${tag}: the page is wider than the viewport (${r.docSW} > ${r.W})${r.wide?.length ? `: ${r.wide.join(', ')}` : ''}`)
}

const buttons = (page) => page.eval(() => [...document.querySelectorAll('.od-actions > button')].map((b) => {
  const r = b.getBoundingClientRect()
  return { text: b.innerText.trim(), disabled: b.disabled, l: r.left, t: r.top, r: r.right, w: r.width, h: r.height, W: document.documentElement.clientWidth }
}))

export function opendocTests() {
  const tests = []
  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `opendoc:view:${device}`,
      group: 'opendoc',
      device,
      timeout: 40_000,
      async run(t) {
        const page = await t.page()
        quietThor(page)
        const st = fakes(page)
        await page.goto(ROUTE)
        await pageUp(page)
        await loaded(page)
        t.check(st.stats[0] === PATH, `the page asked about ${JSON.stringify(st.stats[0])}, not the path in its link`)
        t.check(await text(page, '.od-name') === 'Quarterly Report (final).docx', `the name reads "${await text(page, '.od-name')}"`)
        const facts = await text(page, '.od-facts')
        t.check(facts.includes('C:\\Users\\Example\\Documents\\Reports'), `no folder in "${facts}"`)
        t.check(/Size 41 KB/i.test(facts), `no size in "${facts}"`)
        t.check(/Modified Dec 1, 2026, 3:05 PM ET/i.test(facts), `the modified time is not New York's in "${facts}"`)
        const b = await buttons(page)
        t.check(b.length === 2 && b[0].text === 'Open on PC' && b[1].text === 'Download' && b.every((x) => !x.disabled), `the buttons are ${JSON.stringify(b.map((x) => [x.text, x.disabled]))}`)
        t.check(b.every((x) => x.h >= 44 && x.l >= 0 && x.r <= x.W + 1), `a button is short or off the screen: ${JSON.stringify(b)}`)
        if (device === 'phone') t.check(b[1].t > b[0].t + 30 && Math.abs(b[0].w - b[1].w) < 2, `on the phone the buttons do not stack: ${JSON.stringify(b)}`)
        else t.check(Math.abs(b[1].t - b[0].t) < 2, `on the desktop the buttons are not side by side: ${JSON.stringify(b)}`)
        await fits(t, page, `${ROUTE} ${device}`)
        await t.shot(page, `view-${device}`)
      },
    })
  }

  tests.push({
    name: 'opendoc:open',
    group: 'opendoc',
    device: 'phone',
    timeout: 40_000,
    async run(t) {
      const page = await t.page()
      quietThor(page)
      fakes(page)
      await page.goto(ROUTE)
      await pageUp(page)
      await loaded(page)
      await page.tap({ sel: '.od-actions button', text: 'Open on PC' })
      const w = await waitW(page, 1)
      t.check(w.method === 'POST' && w.path === '/api/thor-doc/open' && w.json?.path === PATH, `Open on PC sent ${w.method} ${w.path} ${w.body}`)
      await page.waitFor(() => /Opening Quarterly Report \(final\)\.docx on thor/.test(document.body.innerText), { message: 'no toast saying it is opening on thor' })
    },
  })

  for (const device of ['phone', 'desktop']) {
    tests.push({
      name: `opendoc:download:${device}`,
      group: 'opendoc',
      device,
      timeout: 40_000,
      async run(t) {
        const page = await t.page()
        quietThor(page)
        const st = fakes(page)
        await page.goto(ROUTE)
        await pageUp(page)
        await loaded(page)
        await page.eval((phone) => {
          const got = window.__got = []
          if (phone) {
            Object.defineProperty(window, 'matchMedia', { configurable: true, value: (q) => ({ matches: /coarse/.test(q), media: q, addEventListener() {}, removeEventListener() {} }) })
            navigator.canShare = (d) => Array.isArray(d?.files) && d.files.length === 1
            navigator.share = async (d) => { got.push({ how: 'share', name: d.files[0].name, type: d.files[0].type, size: d.files[0].size }) }
          } else {
            navigator.canShare = undefined
          }
          HTMLAnchorElement.prototype.click = function () { got.push({ how: 'link', name: this.download, href: this.href.slice(0, 5) }) }
        }, device === 'phone')
        await page.tap({ sel: '.od-actions button', text: 'Download' })
        await page.waitFor(() => (window.__got ?? []).length > 0, { timeout: 8000, message: 'the download never reached the device' })
        const got = await page.eval(() => window.__got)
        t.check(st.files[0] === PATH, `the download asked for ${JSON.stringify(st.files[0])}`)
        if (device === 'phone') {
          t.check(got[0].how === 'share' && got[0].name === 'Quarterly Report (final).docx' && got[0].type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' && got[0].size === 18,
            `the phone got ${JSON.stringify(got)}`)
        } else {
          t.check(got[0].how === 'link' && got[0].name === 'Quarterly Report (final).docx' && got[0].href === 'blob:', `the desktop got ${JSON.stringify(got)}`)
        }
        t.check(page.writes.length === 0, `a download wrote: ${JSON.stringify(page.writes.map((w) => w.path))}`)
      },
    })
  }

  tests.push({
    name: 'opendoc:refused',
    group: 'opendoc',
    device: 'phone',
    timeout: 40_000,
    async run(t) {
      const page = await t.page()
      quietThor(page)
      fakes(page, { refuse: '.exe is not a document: only documents open from Valkyrie' })
      await page.goto('/m/open?path=C%3A%5CUsers%5CExample%5CDocuments%5Csetup.exe')
      await pageUp(page)
      await page.waitFor(() => !!document.querySelector('.od-error'), { timeout: 10_000, message: 'the refusal never showed' })
      t.check(/\.exe is not a document/.test(await text(page, '.od-error')), `the refusal reads "${await text(page, '.od-error')}"`)
      const b = await buttons(page)
      t.check(b.length === 2 && b.every((x) => x.disabled), `a refused file still has a button to press: ${JSON.stringify(b)}`)
      await fits(t, page, 'refused')
    },
  })

  tests.push({
    name: 'opendoc:nopath',
    group: 'opendoc',
    device: 'desktop',
    timeout: 30_000,
    async run(t) {
      const page = await t.page()
      quietThor(page)
      const st = fakes(page)
      await page.goto('/m/open')
      await page.waitFor(() => !!document.querySelector('.od .od-quiet'), { timeout: 12_000, message: 'the page without a path said nothing' })
      t.check(/No file named/.test(await text(page, '.od-quiet')) && st.stats.length === 0, 'the page without a path asked thor anyway or said the wrong thing')
    },
  })

  return tests
}
