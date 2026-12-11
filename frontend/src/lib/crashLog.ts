import { api } from './api'
import { isTauri } from './auth'

// Client crashes, reported to odin (POST /api/client-crash, backend
// routes/clientCrash.ts, one JSON line each in DATA_DIR/client-crash.log).
//
// Brendon's desktop app showed a black page under the title strip on
// 2026-12-10 with nothing on screen saying why, and no way to see the app's
// console. Every boundary (components/ErrorBoundary), every uncaught error and
// unhandled rejection, every failed lazy chunk and every address the classic
// router has no page for comes through here, so the next blank page names its
// cause in a file on odin without anyone asking him.

export type CrashKind = 'render' | 'error' | 'rejection' | 'chunk' | 'no-route'

export type CrashReport = {
  kind: CrashKind
  message: string
  stack?: string | null
  /** the React component stack, for a render crash */
  componentStack?: string | null
  /** which boundary or page caught it */
  where?: string | null
}

let version = `v${__APP_VERSION__}`
if (isTauri()) {
  void import('@tauri-apps/api/app').then(({ getVersion }) => getVersion()).then((v) => { version = `v${v}` }).catch(() => {})
}

const sent = new Map<string, number>()
let sentThisMinute = 0
let minuteStart = 0

/** Sends one report (the same message at most once a minute, at most 20 a minute); never throws. */
export function reportCrash(r: CrashReport): void {
  try {
    const now = Date.now()
    const key = `${r.kind}|${r.message}|${location.pathname}`
    if ((sent.get(key) ?? 0) > now - 60_000) return
    if (now - minuteStart > 60_000) { minuteStart = now; sentThisMinute = 0 }
    if (++sentThisMinute > 20) return
    sent.set(key, now)
    const body = {
      kind: r.kind,
      message: String(r.message || 'unknown').slice(0, 2000),
      stack: r.stack ? String(r.stack).slice(0, 8000) : null,
      componentStack: r.componentStack ? String(r.componentStack).slice(0, 8000) : null,
      where: r.where ?? null,
      route: `${location.pathname}${location.search}`.slice(0, 500),
      version,
      app: isTauri() ? 'desktop' : 'web',
      ui: document.documentElement.dataset.v2 !== undefined ? 'v2' : 'classic',
      size: `${window.innerWidth}x${window.innerHeight}`,
      at: new Date(now).toISOString(),
      ua: navigator.userAgent.slice(0, 300),
    }
    void api.post('/client-crash', body, { timeout: 10_000 }).catch(() => {})
  } catch { /* the reporter must never be the next crash */ }
}

/** A failed dynamic import: Vite's preload error, Chrome's and WebKit's wording, webpack's ChunkLoadError. */
export function isChunkError(e: unknown): boolean {
  const m = e instanceof Error ? `${e.name} ${e.message}` : String(e ?? '')
  return /ChunkLoadError|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Unable to preload CSS/i.test(m)
}

const errText = (e: unknown): { message: string; stack: string | null } =>
  e instanceof Error ? { message: `${e.name}: ${e.message}`, stack: e.stack ?? null } : { message: String(e), stack: null }

// ---- the last-resort card: what an error outside React's tree shows ----

let shown = false

/**
 * A fixed card over the page with the error, Copy error, Reload and Dismiss.
 * Plain DOM, not React: it has to work when React is the thing that broke.
 * `blankOnly`: shown only when the page under the title strip has nothing on
 * it (a stray rejection on a working page is logged, not put in his face).
 */
export function showCrashCard(title: string, message: string, blankOnly = false): void {
  try {
    if (shown) return
    if (blankOnly && !pageLooksBlank()) return
    shown = true
    const card = document.createElement('div')
    card.setAttribute('role', 'alert')
    card.style.cssText = 'position:fixed;left:50%;top:96px;transform:translateX(-50%);z-index:2147483000;max-width:min(840px,calc(100vw - 32px));width:100%;border:1px solid rgba(255,95,114,.45);border-radius:12px;padding:20px;background:rgba(20,10,16,.97);color:#e6f1ff;font:13px/1.5 Inter,system-ui,sans-serif;box-shadow:0 12px 48px rgba(0,0,0,.6)'
    const h = document.createElement('div')
    h.textContent = title
    h.style.cssText = 'font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:#ff8b98'
    const p = document.createElement('p')
    p.textContent = 'The page hit an error. It was sent to odin. Reload, or go back.'
    p.style.cssText = 'margin-top:10px;color:#b9c7d8'
    const pre = document.createElement('pre')
    pre.textContent = message
    pre.style.cssText = 'margin-top:12px;white-space:pre-wrap;color:#ffd3d9;max-height:40vh;overflow:auto'
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-top:12px'
    const btn = (label: string, run: (b: HTMLButtonElement) => void) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      b.style.cssText = 'padding:8px 12px;min-height:38px;background:transparent;border:1px solid rgba(255,95,114,.45);border-radius:6px;color:#ffd3d9;font-size:11px;letter-spacing:.12em;text-transform:uppercase;cursor:pointer'
      b.onclick = () => run(b)
      row.appendChild(b)
    }
    btn('Back', () => { shown = false; card.remove(); history.length > 1 ? history.back() : location.assign('/') })
    btn('Reload', () => location.reload())
    btn('Copy error', (b) => {
      void import('./clipboard').then(({ copyText }) => copyText(message)).then((ok) => { b.textContent = ok ? 'copied' : 'copy failed' })
    })
    btn('Dismiss', () => { shown = false; card.remove() })
    card.append(h, p, pre, row)
    document.body.appendChild(card)
  } catch { /* nothing left to show it with */ }
}

/** True when nothing but the shell's header is on screen: no page content under it. */
function pageLooksBlank(): boolean {
  const main = document.querySelector('main') ?? document.querySelector('.vl-pager')
  if (!main) return true
  return (main as HTMLElement).innerText.trim().length < 20
}

let installed = false

/** window error, unhandledrejection and Vite's preload error, each reported; a failed chunk also shows the card. */
export function installCrashLog(): void {
  if (installed) return
  installed = true
  window.addEventListener('error', (ev) => {
    // a resource that failed to load (an <img>, a <script>) fires error on its element, without an Error
    const e = ev.error ?? (ev.message ? new Error(ev.message) : null)
    if (!e) return
    const { message, stack } = errText(e)
    const chunk = isChunkError(e)
    reportCrash({ kind: chunk ? 'chunk' : 'error', message, stack, where: ev.filename ? `${ev.filename}:${ev.lineno}:${ev.colno}` : null })
    if (chunk) showCrashCard('A part of the app did not load', message)
    else setTimeout(() => showCrashCard('Uncaught error', message, true), 500)
  })
  window.addEventListener('unhandledrejection', (ev) => {
    const { message, stack } = errText(ev.reason)
    const chunk = isChunkError(ev.reason)
    reportCrash({ kind: chunk ? 'chunk' : 'rejection', message, stack })
    if (chunk) showCrashCard('A part of the app did not load', message)
    else setTimeout(() => showCrashCard('Unhandled error', message, true), 500)
  })
  // Vite's own event for a lazy chunk (or its CSS) that would not load
  window.addEventListener('vite:preloadError', (ev) => {
    const { message, stack } = errText((ev as Event & { payload?: unknown }).payload)
    reportCrash({ kind: 'chunk', message, stack, where: 'vite:preloadError' })
  })
}
