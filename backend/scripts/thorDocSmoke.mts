/**
 * The /m/open document page's backend: lib/thorDocs.ts (the path checks a link must pass on odin) and
 * routes/thorDocs.ts (stat, download, open on thor), against a fake thor file service on loopback.
 * No database, no thor. thor's own checks are reader.selftest.mjs on thor.
 *   node --import tsx scripts/thorDocSmoke.mts
 */
import express from 'express'
import type { AddressInfo } from 'node:net'

let bad = 0
let good = 0
const check = (name: string, ok: boolean, got?: unknown) => {
  if (ok) good++
  else bad++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : `: ${JSON.stringify(got)?.slice(0, 300)}`}`)
}

// ------------------------------------------------------------ fake thor ---

const thorCalls: { route: string; auth?: string; path: string }[] = []
const thor = express()
thor.use(express.json())
thor.get('/files/doc', (q, r) => {
  const p = String(q.query.path)
  thorCalls.push({ route: '/files/doc', auth: q.header('authorization'), path: p })
  if (p.endsWith('Gone.docx')) return r.status(404).json({ error: 'no such file or folder' })
  r.json({ path: p, name: p.slice(p.lastIndexOf('\\') + 1), folder: p.slice(0, p.lastIndexOf('\\')), root: 'Documents', size: 42_276, mtime: 1_789_756_441_994, type: 'docx' })
})
thor.get('/files/get', (q, r) => {
  thorCalls.push({ route: '/files/get', auth: q.header('authorization'), path: String(q.query.path) })
  r.set({ 'Content-Type': 'text/html', 'Content-Disposition': 'attachment; filename="Resume.docx"' }).send('<script>alert(1)</script>')
})
thor.post('/files/open', (q, r) => {
  thorCalls.push({ route: '/files/open', auth: q.header('authorization'), path: String(q.body?.path) })
  r.json({ ok: true })
})
const thorSrv = thor.listen(0, '127.0.0.1')
await new Promise((res) => thorSrv.once('listening', res))
process.env.PROJECT_FILES_URL = `http://127.0.0.1:${(thorSrv.address() as AddressInfo).port}`
process.env.PROJECT_FILES_TOKEN = 'doc-token'
process.env.THOR_DOC_ROOTS = 'Work=C:\\Users\\Brendon\\Example Corp\\Shared - Documents;Other=C:/Users/Brendon/Other Co/Team - Documents/;Bad=C:\\Windows;Root=C:\\Users\\Brendon'

const { checkDocPath, docLink, DocPathError } = await import('../src/lib/thorDocs.ts')
const route = (await import('../src/routes/thorDocs.ts')).default

// ------------------------------------------------------------ path checks ---

const DOCX = 'C:\\Users\\Brendon\\Documents\\Resume\\Example Resume.docx'
const REPORT = 'C:\\Users\\Brendon\\Example Corp\\Shared - Documents\\Clients\\ClientA\\Reports\\Client-Budget-Plan.pdf'
const refused = (p: string): { status: number; message: string } | null => {
  try { checkDocPath(p); return null } catch (e) {
    if (!(e instanceof DocPathError)) throw e
    return { status: e.status, message: e.message }
  }
}

check('allowed: a .docx in Documents', checkDocPath(DOCX) === DOCX)
check('allowed: a report in a work library from THOR_DOC_ROOTS', checkDocPath(REPORT) === REPORT)
check('allowed: Desktop, Downloads, C:\\Thor, a second library', [
  'C:\\Users\\Brendon\\Desktop\\notes.txt', 'C:\\Users\\Brendon\\Downloads\\invoice.pdf', 'C:\\Thor\\docs\\plan.md',
  'C:\\Users\\Brendon\\Other Co\\Team - Documents\\Clients\\X\\Reports\\a.xlsx',
].every((p) => refused(p) === null))
check('allowed: a root label first, / separators, any case', checkDocPath('work/Clients/ClientA/Reports/x.pdf')
  === 'C:\\Users\\Brendon\\Example Corp\\Shared - Documents\\Clients\\ClientA\\Reports\\x.pdf'
  && checkDocPath('c:/users/brendon/documents/a.docx') === 'C:\\users\\brendon\\documents\\a.docx')

for (const p of ['C:\\Windows\\win.txt', 'C:\\Users\\Brendon\\Not Synced\\a.docx', 'C:\\Users\\Public\\Documents\\a.docx', 'D:\\Documents\\a.docx', 'C:\\Users\\Brendon\\Music\\song.mp3', 'C:\\Users\\Brendon\\OneDrive\\private.pdf']) {
  const r = refused(p)
  check(`outside: ${p}`, r?.status === 403 && /outside/.test(r.message), r)
}
for (const p of [
  'C:\\Thor\\secrets\\notes.txt', 'C:\\Users\\Brendon\\.ssh\\config.txt', 'C:\\Users\\Brendon\\Documents\\secrets\\a.docx',
  'C:\\Users\\Brendon\\Documents\\keys\\list.xlsx', 'C:\\Users\\Brendon\\Documents\\api-token.txt', 'C:\\Users\\Brendon\\Desktop\\Passwords.xlsx',
  'C:\\Users\\Brendon\\Documents\\.hidden\\a.pdf', 'C:\\Users\\Brendon\\Example Corp\\Shared - Documents\\Clients\\X\\Credentials\\a.pdf',
]) {
  const r = refused(p)
  check(`secret place: ${p}`, r?.status === 403, r)
}
for (const t of ['exe', 'bat', 'cmd', 'ps1', 'vbs', 'js', 'msi', 'lnk', 'reg', 'scr', 'com', 'hta', 'jar', 'url', 'docm', 'xlsm', 'html', 'svg', 'zip']) {
  const r = refused(`C:\\Users\\Brendon\\Documents\\thing.${t}`)
  check(`executable or active: .${t}`, r?.status === 415 && r.message.includes(`.${t} is not a document`), r)
}
check('no type at all', refused('C:\\Users\\Brendon\\Documents\\README')?.status === 415)
for (const p of [
  'C:\\Users\\Brendon\\Documents\\..\\AppData\\Roaming\\a.docx', 'Documents\\..\\..\\Windows\\a.txt', 'C:\\Thor\\.\\docs\\a.md',
  'C:\\Users\\Brendon\\Documents\\a.docx:evil', '\\\\server\\share\\a.docx', '//server/share/a.docx', 'C:\\Users\\Brendon\\Documents\\CON.txt',
  'C:\\Users\\Brendon\\Documents\\a.docx.', 'Nowhere\\a.docx', '',
]) {
  const r = refused(p)
  check(`traversal or bad: ${JSON.stringify(p)}`, r?.status === 400, r)
}

check('a library outside his profile, or his whole profile, is never a root', refused('C:\\Windows\\a.txt')?.status === 403 && refused('Bad\\a.txt')?.status === 400 && refused('Root\\Music\\a.mp3')?.status === 400)

const link = docLink(checkDocPath('C:\\Users\\Brendon\\Documents\\Budget (final) & notes.docx'))
check('link: %-encoded, parentheses too, and it reads back', /^\/m\/open\?path=[A-Za-z0-9\-._~%]+$/.test(link)
  && new URLSearchParams(link.split('?')[1]).get('path') === 'C:\\Users\\Brendon\\Documents\\Budget (final) & notes.docx', link)

// ------------------------------------------------------------ the routes ---

const app = express()
app.use(express.json())
app.use('/api', route)
const srv = app.listen(0, '127.0.0.1')
await new Promise((res) => srv.once('listening', res))
const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/api`
const q = (p: string) => new URLSearchParams({ path: p })

let r = await fetch(`${base}/thor-doc?${q(DOCX)}`)
let j = await r.json() as Record<string, unknown>
check('stat: thor\'s answer with the token', r.status === 200 && j.name === 'Example Resume.docx' && j.size === 42_276
  && thorCalls.at(-1)?.auth === 'Bearer doc-token' && thorCalls.at(-1)?.path === DOCX, { status: r.status, j, call: thorCalls.at(-1) })
r = await fetch(`${base}/thor-doc?${q('C:\\Users\\Brendon\\Documents\\Gone.docx')}`)
check("stat: thor's refusal is passed on", r.status === 404 && /no such file/.test(((await r.json()) as { error: string }).error))

const before = thorCalls.length
for (const p of ['C:\\Windows\\System32\\cmd.exe', 'C:\\Thor\\secrets\\a.txt', 'C:\\Users\\Brendon\\Documents\\..\\x.docx']) {
  r = await fetch(`${base}/thor-doc?${q(p)}`)
  const r2 = await fetch(`${base}/thor-doc/file?${q(p)}`)
  const r3 = await fetch(`${base}/thor-doc/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: p }) })
  check(`refused before thor on every route: ${p}`, [r, r2, r3].every((x) => x.status >= 400 && x.status < 500))
}
check('a refused path never reaches thor', thorCalls.length === before, thorCalls.slice(before))

r = await fetch(`${base}/thor-doc/file?${q(DOCX)}`)
const body = await r.text()
check('download: always an attachment, never a page on this origin', r.status === 200 && r.headers.get('content-type') === 'application/octet-stream'
  && /^attachment/.test(r.headers.get('content-disposition') ?? '') && r.headers.get('x-content-type-options') === 'nosniff'
  && /sandbox/.test(r.headers.get('content-security-policy') ?? '') && body === '<script>alert(1)</script>' && thorCalls.at(-1)?.route === '/files/get',
  Object.fromEntries(r.headers))

r = await fetch(`${base}/thor-doc/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: REPORT }) })
check('open: thor gets the checked path', r.status === 200 && thorCalls.at(-1)?.route === '/files/open' && thorCalls.at(-1)?.path === REPORT, thorCalls.at(-1))

process.env.PROJECT_FILES_URL = 'http://127.0.0.1:9'
r = await fetch(`${base}/thor-doc?${q(DOCX)}`)
check('thor off: says so', r.status === 502 && /not answering/.test(((await r.json()) as { error: string }).error))

srv.close()
thorSrv.close()
console.log(`thorDocSmoke: ${good} passed, ${bad} failed`)
process.exit(bad ? 1 : 0)
