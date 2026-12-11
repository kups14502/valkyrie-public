// UNIT: plain-node tests the suite runs beside the browser ones, so one
// `node e2e/run.mjs` covers them too. No page, no backend, no bulb.
//
//   lights   e2e/lights-unit.mjs: src/lib/lights.ts's send queue (one command in
//            flight, the newest per bulb winning, a lone update sent as asked,
//            a failure rejecting only what it carried, random answer times
//            ending where the last tap said) and its desire rules (merge,
//            satisfied, overlay).
//   device   e2e/device-unit.mjs: src/v2/kit/thisDevice.ts, which device the
//            Dashboard's "This device" box draws (the desktop app's machine
//            name when it is a known machine, else the device profile).
//   draft    e2e/raven-draft-unit.mjs: src/v2/kit/ravenDraft.ts, the unsent
//            message to Raven kept per thread on the device (text, words and
//            files through a reload, cleared only by what a send carried, an
//            upload a reload cut off, another window's write).
//   find     e2e/find-unit.mjs: src/v2/kit/findCore.ts, the find bar's
//            arithmetic (matches in text, steps with wrap-around, the first
//            match, the Raven count past the loaded lines, the word under
//            the pointer for the context menu's Find).
//   feeds    e2e/raven-feeds-unit.mjs: src/v2/kit/ravenFeeds.ts, the feeds in
//            the Raven tab's Connected list (each feed's newest line, a
//            cleared one left out, an agent's own feed under its row) and a
//            live notice's line in the thread (cleared, or the count now).
//   plain    e2e/md-plain-unit.mjs: src/lib/mdPlain.ts, Raven's Markdown as
//            the plain text the copy buttons put on the clipboard (no marks,
//            a link's address only where its words differ, a quote with no
//            "> ", a code block exactly).
//   routes   e2e/routes-unit.mjs: src/lib/appRoutes.ts, every in-app link
//            and navigate target has a page (the classic table in App.tsx,
//            each target written in the frontend, each page address the
//            backend sends, and the rule components/AppLink follows for an
//            address someone else wrote: a Raven photo opens the file, never
//            a page, the black page of 2026-12-10).
//
// The backend half of the lights (routes/lights.ts, the engine that holds each
// bulb to its target) is backend/scripts/lightsEngine.test.mts, run on odin.

import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

function runNode(file, timeoutMs) {
  return new Promise((res) => {
    const p = spawn(process.execPath, [file], { cwd: resolve(HERE, '..', '..'), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    p.stdout.on('data', (d) => { out += d })
    p.stderr.on('data', (d) => { out += d })
    const timer = setTimeout(() => p.kill(), timeoutMs)
    p.on('close', (code) => { clearTimeout(timer); res({ code, out }) })
  })
}

export function unitTests() {
  return [
    {
      name: 'unit:lights-queue',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'lights-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`lights-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/lights-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 8, `lights-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:this-device',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'device-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`device-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/device-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 5, `device-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:raven-draft',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'raven-draft-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`raven-draft-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/raven-draft-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 13, `raven-draft-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:find',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'find-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`find-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/find-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 9, `find-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:raven-feeds',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'raven-feeds-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`raven-feeds-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/raven-feeds-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 9, `raven-feeds-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:md-plain',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'md-plain-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`md-plain-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/md-plain-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 9, `md-plain-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
    {
      name: 'unit:routes',
      group: 'unit',
      timeout: 60_000,
      async run(t) {
        const { code, out } = await runNode(resolve(HERE, '..', 'routes-unit.mjs'), 50_000)
        const pass = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? NaN)
        const fail = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? NaN)
        t.note(`routes-unit: ${pass} passed, ${fail} failed`)
        t.check(code === 0, `e2e/routes-unit.mjs exited ${code}`)
        t.check(fail === 0 && pass >= 8, `routes-unit: ${pass} passed, ${fail} failed`)
        for (const line of out.split(/\r?\n/).filter((l) => /^\s*✖/.test(l)).slice(0, 8)) t.check(false, line.trim())
      },
    },
  ]
}
