// Unit tests for src/lib/appRoutes.ts: every in-app link and navigate target has a page.
//
// The black page of 2026-12-10: three photo links in a Raven message ("Shop A: crewneck", written as
// ![...](/api/raven/files/<id>)) were router links, so a click moved the app to an address the classic
// router has no page for, and it drew its header over nothing. This fails when:
//   - the classic router's table in src/App.tsx and CLASSIC_ROUTES drift apart;
//   - a link or navigate target written in the frontend (navigate('/x'), to="/x", to: '/x',
//     location.assign('/x'), href="/x", window.open('/x')) has no page;
//   - a page address the backend hands the app (a push's url, an inbox or Raven link, a session's open)
//     has no page;
//   - the rule for an address someone else wrote (lib/appRoutes.ts linkTarget, components/AppLink: Markdown,
//     the chat view, a project's Links and Files tabs) would make a Raven file, an /api/ address or a path
//     with no page into a router link, or one of those places stops using it.
// Bundles the module with rolldown so it runs in plain node; the feature registry is read from source.
//
//   node e2e/routes-unit.mjs        (from frontend/)

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rolldown } from 'rolldown'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const SRC = resolve(HERE, '../src')
const BACKEND = resolve(HERE, '../../backend/src')

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|mts)$/.test(name) && !name.endsWith('.d.ts')) out.push(p)
  }
  return out
}
const rel = (p) => relative(resolve(HERE, '../..'), p).split(sep).join('/')
const lineAt = (text, i) => text.slice(0, i).split('\n').length

// the classic pages features add (src/features, FeatureDef.classic): each entry's path, from source
const FEATURE_PATHS = []
for (const f of walk(SRC).filter((p) => /feature\.tsx?$/.test(p))) {
  const text = readFileSync(f, 'utf8')
  const at = /\bclassic:\s*\[/.exec(text)
  if (!at) continue
  // the array, to its own closing bracket
  let depth = 0
  let end = at.index + at[0].length - 1
  for (; end < text.length; end++) {
    if (text[end] === '[') depth++
    else if (text[end] === ']' && --depth === 0) break
  }
  const block = text.slice(at.index, end)
  // an entry's own path: the first path: after each opening brace at the array's top level
  for (const m of block.matchAll(/\{\s*path:\s*'([^']+)'/g)) FEATURE_PATHS.push(m[1])
}

const stub = {
  name: 'feature-registry-stub',
  resolveId(id) { return /features\/apply$/.test(id) ? '\0features-apply' : null },
  load(id) { return id === '\0features-apply' ? `export const classicPages = () => ${JSON.stringify(FEATURE_PATHS.map((path) => ({ path })))}` : null },
}
const bundle = await rolldown({ input: resolve(SRC, 'lib/appRoutes.ts'), platform: 'node', logLevel: 'silent', plugins: [stub] })
const { output } = await bundle.generate({ format: 'esm' })
await bundle.close()
const dir = mkdtempSync(join(tmpdir(), 'routes-unit-'))
const file = join(dir, 'appRoutes.mjs')
writeFileSync(file, output[0].code)
const R = await import(pathToFileURL(file).href)
process.on('exit', () => rmSync(dir, { recursive: true, force: true }))

// ---- the targets written in source ----

// what a template's own constants stand for (src/v2/kit/shell.tsx BASE, src/v2/kit/windows.ts DETACHED_BASE)
const CONSTS = { BASE: '/m', DETACHED_BASE: '/m/w' }

/** A literal or template target as an address to check: null when it starts with a value only known at run time. */
function resolveTarget(raw) {
  let s = raw.replace(/\$\{\s*(BASE|DETACHED_BASE)\s*\}/g, (_, k) => CONSTS[k])
  if (s.startsWith('${')) return null
  // a value inside the address (an id, a query) stands for one segment's worth of text
  s = s.replace(/\$\{[^}]*\}/g, 'x')
  return s
}

const FRONT_PATTERNS = [
  { what: 'navigate()', re: /\bnavigate\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'to=', re: /\bto=\{?\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'to:', re: /\bto:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'location.assign/replace', re: /\blocation\.(?:assign|replace)\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'href=', re: /\bhref=\{?\s*(['"`])(\/(?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'window.open()', re: /\bwindow\.open\(\s*(['"`])(\/(?:\\.|(?!\1)[^\\])*)\1/g },
  { what: 'inApp:', re: /\binApp:\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/g },
]

// the backend: a page address in a push, an alert, an inbox row, a Raven link or a session's open
const BACK_PATTERNS = [
  { what: 'url/link/open', re: /\b(?:url|link|open|href)\s*:\s*(['"`])(\/(?:\\.|(?!\1)[^\\])*)\1/g },
]

function collect(files, patterns) {
  const found = []
  const dynamic = []
  for (const f of files) {
    const text = readFileSync(f, 'utf8')
    for (const { what, re } of patterns) {
      for (const m of text.matchAll(re)) {
        const raw = m[2]
        const at = `${rel(f)}:${lineAt(text, m.index)}`
        const to = resolveTarget(raw)
        if (to === null) { dynamic.push({ at, what, raw }); continue }
        if (!to.startsWith('/')) continue
        found.push({ at, what, raw, to })
      }
    }
  }
  return { found, dynamic }
}

test('the classic table in src/App.tsx is CLASSIC_ROUTES, path for path, with the feature pages and v2 on top', () => {
  const app = readFileSync(resolve(SRC, 'App.tsx'), 'utf8')
  const shell = app.slice(app.indexOf('function Shell('), app.indexOf('export default function App'))
  const inner = shell.slice(shell.indexOf('<Routes>'), shell.indexOf('</Routes>'))
  const paths = [...inner.matchAll(/<Route\s+path="([^"]+)"/g)].map((m) => m[1]).filter((p) => p !== '*')
  assert.deepEqual(paths, [...R.CLASSIC_ROUTES], 'src/App.tsx Shell routes vs lib/appRoutes.ts CLASSIC_ROUTES')
  assert.match(inner, /FEATURE_PAGES\.map/, 'the classic router no longer mounts the feature pages')
  assert.match(inner, /<Route path="\*" element=\{<NoRoute \/>\} \/>/, 'the classic router lost its "No page here" catch-all')
  const outer = app.slice(app.indexOf('export default function App'))
  assert.match(outer, new RegExp(`<Route path="${R.V2_ROUTE.replace('*', '\\*')}"`), 'v2 is not mounted at /m/*')
  assert.ok(FEATURE_PATHS.length > 0, 'no feature page found in source (the registry reader is out of date)')
  for (const p of FEATURE_PATHS) assert.ok(R.appRoutePatterns().includes(p), `feature page ${p} is not in appRoutePatterns()`)
})

test('hasAppRoute matches the way the router does', () => {
  const yes = ['/', '/dashboard', '/dashboard/', '/Dashboard', '/projects/abc', '/calendar?view=day&date=2026-12-10',
    '/sessions/terminal?s=vk-abc', '/m', '/m/', '/m/lab/review?line=a', '/m/raven#x', '/m/w/term/vk-1',
    // each feature page, by the path its registry gives (a feature's own name stays out of this file)
    ...FEATURE_PATHS, ...FEATURE_PATHS.map((p) => `${p}?x=1`)]
  const no = ['/api/raven/files/56f3cfc080103df4b714f92e', '/api', '/lab', '/lab/review', '/projects/a/b', '/raven',
    '//evil.example/x', 'https://example.com/', 'dashboard', '/m/../api/raven/files/x', '/./dashboard', '/ws/terminal']
  for (const p of yes) assert.equal(R.hasAppRoute(p), true, `${p} should have a page`)
  for (const p of no) assert.equal(R.hasAppRoute(p), false, `${p} should have no page`)
})

test('Raven\'s three shop photos (message #3870, 2026-12-09) open the file, never a page', () => {
  const msg = '![Shop A: crewneck](/api/raven/files/56f3cfc080103df4b714f92e)\n![Shop B: mug](/api/raven/files/13ee1cd99f7d17048c2eeb84)\n![Shop C: framed print](/api/raven/files/110597a9f59f4d9bcc2d9a39)'
  const ids = [...msg.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1])
  assert.equal(ids.length, 3)
  for (const href of ids) {
    const t = R.linkTarget(href)
    assert.equal(t.kind, 'raven-file', `${href} reads as ${JSON.stringify(t)}`)
    assert.equal(t.id, href.split('/').pop())
  }
})

test('linkTarget: a page is a router link; an /api/ address, a path with no page and the web are not', () => {
  assert.deepEqual(R.linkTarget('/m/lab/review'), { kind: 'route', to: '/m/lab/review' })
  assert.deepEqual(R.linkTarget('/projects/abc?tab=notes'), { kind: 'route', to: '/projects/abc?tab=notes' })
  assert.deepEqual(R.linkTarget('/api/raven/files/abc_12-x?token=t'), { kind: 'raven-file', id: 'abc_12-x' })
  assert.deepEqual(R.linkTarget('/api/lab/status'), { kind: 'api', path: '/api/lab/status' })
  assert.deepEqual(R.linkTarget('/api/raven/files/'), { kind: 'api', path: '/api/raven/files/' })
  assert.deepEqual(R.linkTarget('/lab'), { kind: 'none' })
  assert.deepEqual(R.linkTarget('/m/../api/x'), { kind: 'none' })
  assert.deepEqual(R.linkTarget('https://www.example.com/shop/x'), { kind: 'external', href: 'https://www.example.com/shop/x' })
})

test('every link and navigate target written in the frontend has a page', () => {
  const files = walk(SRC)
  const { found, dynamic } = collect(files, FRONT_PATTERNS)
  assert.ok(found.length > 40, `only ${found.length} targets found: the scan is out of date`)
  const bad = found.filter((t) => !R.hasAppRoute(t.to))
  assert.deepEqual(bad.map((t) => `${t.at} ${t.what} ${t.raw}`), [], 'targets with no page')
  // the targets only known at run time, each covered on its own below or by v2's own address rewrite
  const known = [
    /^\$\{(?:profile\.)?classicHome\}/, // lib/deviceMode CLASSIC_HOME, checked below
    /^\$\{to\}\$\{location\.search\}$/, // v2 shell: tabPath(), always under BASE
    /^\$\{tabPath\(/, /^\$\{v2TermPath\(/,
  ]
  const unknown = dynamic.filter((d) => !known.some((k) => k.test(d.raw)))
  console.log(`# ${found.length} literal targets checked, ${dynamic.length} built at run time (${unknown.length} not covered by name)`)
  for (const d of unknown) console.log(`#   run time: ${d.at} ${d.what} ${d.raw}`)
})

test('no Markdown renderer makes an address it was handed into a router link without asking linkTarget', () => {
  // the 2026-12-10 bug's own shape: `if (safe.startsWith('/')) return <Link to={safe}>`
  const bad = []
  for (const f of walk(SRC)) {
    const text = readFileSync(f, 'utf8')
    if (!/\bsafeHref\(/.test(text)) continue
    for (const m of text.matchAll(/<Link\s+to=\{(\w+)\}/g)) {
      const v = m[1]
      if (new RegExp(`\\b${v}\\s*=\\s*(?:\\w+\\s*\\?\\s*)?safeHref\\(`).test(text) || /startsWith\('\/'\)\)\s*return\s*<Link/.test(text)) bad.push(`${rel(f)}:${lineAt(text, m.index)} <Link to={${v}}>`)
    }
  }
  assert.deepEqual(bad, [], 'a same-origin address goes straight to a router link: open it with components/AppLink')
  assert.match(readFileSync(resolve(SRC, 'components/AppLink.tsx'), 'utf8'), /\blinkTarget\(safe\)/, 'AppLink no longer asks linkTarget')
  // the four places that draw an address someone else wrote
  for (const f of ['components/Markdown.tsx', 'v2/kit/chat/ChatView.tsx', 'components/projects/FilesTab.tsx', 'components/projects/LinksTab.tsx']) {
    assert.match(readFileSync(resolve(SRC, f), 'utf8'), /<AppLink\s+safe=/, `${f} no longer opens its links with AppLink`)
  }
})

test('every classic home and profile home is a page', () => {
  const text = readFileSync(resolve(SRC, 'lib/deviceMode.ts'), 'utf8')
  const block = /CLASSIC_HOME[^=]*=\s*\{([^}]*)\}/.exec(text)
  assert.ok(block, 'CLASSIC_HOME not found in lib/deviceMode.ts')
  const homes = [...block[1].matchAll(/'(\/[^']*)'/g)].map((m) => m[1])
  assert.ok(homes.length >= 3, `CLASSIC_HOME reads as ${JSON.stringify(homes)}`)
  for (const h of homes) assert.equal(R.hasAppRoute(h), true, `classic home ${h} has no page`)
})

test('every page address the backend hands the app has a page', () => {
  const files = walk(BACKEND)
  const { found } = collect(files, BACK_PATTERNS)
  const pages = found.filter((t) => !/^\/(api|ws)(\/|$)/.test(t.to))
  assert.ok(pages.length > 10, `only ${pages.length} backend page addresses found: the scan is out of date`)
  const bad = pages.filter((t) => !R.hasAppRoute(t.to))
  assert.deepEqual(bad.map((t) => `${t.at} ${t.raw}`), [], 'backend page addresses with no page')
  console.log(`# ${pages.length} backend page addresses checked`)
})
