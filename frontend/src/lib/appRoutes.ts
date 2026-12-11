import { classicPages } from '../features/apply'

// Which addresses the app has a page for, so an in-app link never lands on one it has not.
//
// The black page of 2026-12-10: Raven's message showed three photos as links ("Shop A: crewneck"),
// written as ![...](/api/raven/files/<id>). The Markdown renderer made every same-origin path a
// router <Link>, so a click moved the app to /api/raven/files/<id>, which is outside v2's /m/* and
// a path the classic router has no page for: the classic header over nothing. linkTarget() below is
// how the renderer decides now: a page of the app, a file on odin's API, or no page at all.
//
// CLASSIC_ROUTES is the classic router's table in src/App.tsx (Shell), path for path; the feature
// pages (src/features, classicPages) and v2's /m/* come on top. e2e/routes-unit.mjs fails when the
// two drift apart, and when any link or navigate target in the code has no page here.

/** The classic router's own paths (src/App.tsx, the <Routes> inside Shell), in its order. */
export const CLASSIC_ROUTES = [
  '/',
  '/dashboard',
  '/lights',
  '/calendar',
  '/meals',
  '/sessions',
  '/projects',
  '/projects/:projectId',
  '/sessions/terminal',
  '/terminal',
  '/vr',
  '/xr',
  '/services',
  '/vault',
  '/trade',
  '/activity',
  '/plex',
  '/pad',
  '/settings',
  '/phone',
] as const

/** v2's shell (src/App.tsx, the outer <Routes>): everything under it is v2's to place. */
export const V2_ROUTE = '/m/*'

/** Every route pattern the app answers: the classic table, the feature pages, then v2. */
export const appRoutePatterns = (): string[] => [...CLASSIC_ROUTES, ...classicPages().map((p) => p.path), V2_ROUTE]

/** The path of an in-app address: no query, no hash, no trailing slash (but '/' stays '/'). */
export function pathOf(to: string): string {
  const cut = to.search(/[?#]/)
  const p = cut < 0 ? to : to.slice(0, cut)
  return p.length > 1 ? p.replace(/\/+$/, '') || '/' : p
}

/**
 * True when `path` matches the pattern the way React Router matches it: segment by segment, case
 * blind, ':name' for one non-empty segment and a trailing '*' for the rest (none included).
 */
export function routeMatches(pattern: string, path: string): boolean {
  const ps = pattern.split('/').filter(Boolean)
  const xs = path.split('/').filter(Boolean)
  for (let i = 0; i < ps.length; i++) {
    const p = ps[i]
    if (p === '*' && i === ps.length - 1) return true
    const x = xs[i]
    if (x === undefined) return false
    if (p.startsWith(':')) continue
    if (p.toLowerCase() !== x.toLowerCase()) return false
  }
  return xs.length === ps.length
}

/** True when the app has a page at this same-origin address ('/x?y' or '/x#y'); false for anything else. */
export function hasAppRoute(to: string, patterns: readonly string[] = appRoutePatterns()): boolean {
  if (!to.startsWith('/') || to.startsWith('//')) return false
  const path = pathOf(to)
  // '/m/../api/x' would match /m/* here, and the router resolves it to /api/x: a dot segment is never a page
  if (path.split('/').some((s) => s === '.' || s === '..')) return false
  return patterns.some((p) => routeMatches(p, path))
}

/** A same-origin address that names a backend resource (odin's API), not a page. */
export const isApiPath = (to: string): boolean => /^\/api(\/|$|\?)/i.test(to)

/** A Raven file's id when the address is GET /api/raven/files/<id>, else null. */
export function ravenFileId(to: string): string | null {
  const m = /^\/api\/raven\/files\/([A-Za-z0-9_-]{1,64})\/?(?:[?#]|$)/.exec(to)
  return m ? m[1] : null
}

export type LinkTarget =
  /** an http(s) or mailto address: opens outside the app */
  | { kind: 'external'; href: string }
  /** a page of the app: a router link */
  | { kind: 'route'; to: string }
  /** a file Raven keeps: opens from odin (a picture in the app's viewer) */
  | { kind: 'raven-file'; id: string }
  /** another backend address: opens from odin, in a new window */
  | { kind: 'api'; path: string }
  /** a same-origin path the app has no page for: shown as text, never followed */
  | { kind: 'none' }

/** Where a link in rendered Markdown goes, for an address safeHref already let through. */
export function linkTarget(safe: string, patterns?: readonly string[]): LinkTarget {
  if (!safe.startsWith('/')) return { kind: 'external', href: safe }
  const file = ravenFileId(safe)
  if (file) return { kind: 'raven-file', id: file }
  if (isApiPath(safe)) return { kind: 'api', path: safe }
  return hasAppRoute(safe, patterns) ? { kind: 'route', to: safe } : { kind: 'none' }
}
