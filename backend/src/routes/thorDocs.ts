import { Router, type Request, type Response } from 'express'
import { Readable } from 'node:stream'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { checkDocPath, DocPathError } from '../lib/thorDocs.js'
import { filesUrl } from '../lib/raven/tools/thorfiles.js'

// The /m/open page (one document on thor, by its absolute path):
//   GET  /thor-doc?path=        name, folder, size, modified time
//   GET  /thor-doc/file?path=   the file itself, always as a download
//   POST /thor-doc/open {path}  opens it in its own app on thor's screen, in front
// Behind requireAuth with the rest of the API. lib/thorDocs.ts refuses a bad path
// before any call; thor's project-files service (reader.mjs resolveDoc) decides.

const router = Router()

class ThorError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

function h(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res)
    } catch (e) {
      const known = e instanceof DocPathError || e instanceof ThorError
      if (!known) console.error('[thor-doc]', (e as Error).message)
      if (res.headersSent) return void res.destroy()
      res.status(known ? (e as DocPathError).status : 500).json({ error: known ? (e as Error).message : 'internal error' })
    }
  }
}

async function thor(pathAndQuery: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<globalThis.Response> {
  const token = process.env.PROJECT_FILES_TOKEN || ''
  if (!token) throw new ThorError(503, "thor's file service is not set up on the api host (PROJECT_FILES_TOKEN)")
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), init.timeoutMs ?? 20_000)
  try {
    return await fetch(filesUrl() + pathAndQuery, {
      ...init,
      signal: ac.signal,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
    })
  } catch (e) {
    throw new ThorError(502, (e as Error).name === 'AbortError' ? 'thor took too long to answer' : 'thor is not answering (it can be off or asleep)')
  } finally {
    clearTimeout(timer)
  }
}

async function thorRefusal(r: globalThis.Response): Promise<never> {
  let msg = `thor answered ${r.status}`
  try { msg = ((await r.json()) as { error?: string }).error || msg } catch { /* not json */ }
  if (r.status === 404 && msg === 'not found') msg = "thor's file service does not have this route yet"
  throw new ThorError(r.status >= 500 ? 502 : r.status, msg)
}

router.get('/thor-doc', h(async (req, res) => {
  const path = checkDocPath(req.query.path)
  const r = await thor(`/files/doc?${new URLSearchParams({ path })}`)
  if (!r.ok) await thorRefusal(r)
  res.set('Cache-Control', 'no-store').json(await r.json())
}))

router.get('/thor-doc/file', h(async (req, res) => {
  const path = checkDocPath(req.query.path)
  // a cloud-only OneDrive file is fetched by thor before the first byte: give it time
  const r = await thor(`/files/get?${new URLSearchParams({ path })}`, { timeoutMs: 120_000 })
  if (!r.ok) await thorRefusal(r)
  // never shown on this origin: always a download, never sniffed
  res.status(200).set({
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': r.headers.get('content-disposition') || 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  })
  const len = r.headers.get('content-length')
  if (len) res.set('Content-Length', len)
  if (!r.body) return void res.end()
  const body = Readable.fromWeb(r.body as unknown as WebReadableStream)
  res.on('close', () => body.destroy())
  body.on('error', () => res.destroy())
  body.pipe(res)
}))

router.post('/thor-doc/open', h(async (req, res) => {
  const path = checkDocPath((req.body as { path?: unknown } | undefined)?.path)
  const r = await thor('/files/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ path }) })
  if (!r.ok) await thorRefusal(r)
  res.json({ ok: true })
}))

export default router
