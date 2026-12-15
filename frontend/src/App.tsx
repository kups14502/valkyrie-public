import { lazy, Suspense, useEffect, useLayoutEffect, useState, type ComponentType, type ReactNode } from 'react'
import { BrowserRouter, Routes, Route, NavLink, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { LayoutDashboard, Menu, X, Search, Tablet, RefreshCw, Smartphone, Glasses, Sparkles } from 'lucide-react'
import { LogOut } from 'lucide-react'
import { ThemePicker, applyAccent } from './components/ThemePicker'
import { setupZoom } from './lib/zoom'
import { TitleBar } from './components/TitleBar'
import { WindowControls } from './components/TauriTitleBar'
import { UpdateAlarm } from './components/UpdateAlarm'
import { CommandPalette, openCommandPalette } from './components/CommandPalette'
import { ErrorBoundary } from './components/ErrorBoundary'
import { reportCrash } from './lib/crashLog'
import { AuthGate } from './components/AuthGate'
import { useRavenWidgetBridge } from './lib/ravenWidget'
import { clearToken, setAuthSkipped, isTauri, isTauriMobile } from './lib/auth'
import { setTabUi, tabWantsV2, useProfile } from './lib/deviceMode'
import { TERM_NAME_RE, v2TermPath } from './lib/term'
import { navFor } from './lib/nav'
import { classicPages } from './features/apply'
import { isEmbedded } from './lib/embed'
import PlayerBar from './components/PlayerBar'
import Dashboard from './pages/Dashboard'

// Routes are code-split, and a deploy replaces every hashed chunk at once. A
// tab still running the previous build therefore 404s the moment it opens a
// route it has not visited yet: the import rejects, React.lazy throws it out of
// render, and the page boundary shows a crash card. That is what turned "new
// session" on the board into an error — the session was created, the
// navigation to the terminal route could not find its chunk — and why a reload
// always cured it. index.html is served no-cache, so one reload IS the fix;
// this just does it without making Brendon find the menu.
//
// Once per route per tab: a chunk that is genuinely broken still surfaces as a
// crash card instead of a reload loop. The flag clears on a good load, so a
// second deploy into the same tab is handled like the first.

// A plain reload is the fix in a browser tab, because index.html is served
// no-cache. In the INSTALLED app it is not: the service worker answers the
// navigation out of its precache, so the reload hands back the same stale
// index.html naming the same missing chunk, and every code-split route stays
// broken while the home screen (bundled, already loaded) keeps working. That
// is what left the iPhone able to open nothing but its home screen.
//
// So escape the old shell before reloading. Activating a worker that is
// already waiting is the cheap way and keeps the offline cache. Failing that,
// the precache itself is the stale thing: drop the worker and its caches and
// let the next load register a fresh one.
async function refreshShell(): Promise<void> {
  const takeOver = (regs: readonly ServiceWorkerRegistration[]): boolean => {
    const waiting = regs.map((r) => r.waiting).filter((w): w is ServiceWorker => Boolean(w))
    // main.tsx reloads on controllerchange, so activation carries the reload.
    waiting.forEach((w) => w.postMessage({ type: 'SKIP_WAITING' }))
    return waiting.length > 0
  }
  try {
    const regs = (await navigator.serviceWorker?.getRegistrations?.()) ?? []
    if (takeOver(regs)) {
      // Belt and braces: if controllerchange never fires, reload anyway.
      window.setTimeout(() => window.location.reload(), 3000)
      return
    }
    await Promise.all(regs.map((r) => r.update().catch(() => {})))
    if (takeOver((await navigator.serviceWorker?.getRegistrations?.()) ?? [])) {
      window.setTimeout(() => window.location.reload(), 3000)
      return
    }
    if (regs.length > 0) {
      await Promise.all(regs.map((r) => r.unregister().catch(() => false)))
      if ('caches' in window) {
        const keys = await caches.keys()
        await Promise.all(keys.map((k) => caches.delete(k).catch(() => false)))
      }
    }
  } catch {
    // Nothing else to try; the reload below is still worth taking.
  }
  window.location.reload()
}

function lazyRoute(name: string, load: () => Promise<{ default: ComponentType }>) {
  const key = `valkyrie.chunk.${name}`
  return lazy(async () => {
    try {
      const mod = await load()
      try { sessionStorage.removeItem(key) } catch { /* storage unavailable */ }
      return mod
    } catch (err) {
      let retried = true
      try {
        retried = sessionStorage.getItem(key) === '1'
        if (!retried) sessionStorage.setItem(key, '1')
      } catch { /* private mode: no second chance, fall through to the card */ }
      if (retried) throw err
      void refreshShell()
      // The page is on its way out; never resolve, so nothing renders behind it.
      return new Promise<{ default: ComponentType }>(() => {})
    }
  })
}

const Lights = lazyRoute('lights', () => import('./pages/Lights'))
const Vault = lazyRoute('vault', () => import('./pages/Vault'))
const TradeBot = lazyRoute('trade', () => import('./pages/TradeBot'))
const Services = lazyRoute('services', () => import('./pages/Services'))
const Activity = lazyRoute('activity', () => import('./pages/Activity'))
const Plex = lazyRoute('plex', () => import('./pages/Plex'))
const Pad = lazyRoute('pad', () => import('./pages/Pad'))
const Settings = lazyRoute('settings', () => import('./pages/Settings'))
const Phone = lazyRoute('phone', () => import('./pages/Phone'))
const Sessions = lazyRoute('sessions', () => import('./pages/Sessions'))
const Projects = lazyRoute('projects', () => import('./pages/Projects'))
const Terminal = lazyRoute('terminal', () => import('./pages/Terminal'))
const Vr = lazyRoute('vr', () => import('./pages/Vr'))
const Xr = lazyRoute('xr', () => import('./pages/Xr'))
const Calendar = lazyRoute('calendar', () => import('./pages/Calendar'))
const Meals = lazyRoute('meals', () => import('./pages/Meals'))
// Valkyrie v2 (src/v2): its own shell at /m/*, outside the classic Shell below.
const V2 = lazyRoute('v2', () => import('./v2/App'))
// classic pages features add (src/features), each its own chunk like the ones above
const FEATURE_PAGES = classicPages().map((p) => ({ path: p.path, Page: lazyRoute(p.chunk, p.load) }))

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchInterval: 15_000,
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
})

// The desktop app can move between odin's tailnet address and Cloudflare while it runs
// (lib/api.ts startReprobe): refetch everything on the new base at once, so a screen that
// failed on the old one (Raven answers only over the tailnet) recovers without a restart.
if (typeof window !== 'undefined') {
  window.addEventListener('valkyrie:api-base', () => { void queryClient.invalidateQueries() })
}

function PageFallback() {
  return (
    <div className="flex h-40 items-center justify-center text-xs uppercase tracking-[0.3em] text-[var(--color-text-faint)]">
      &gt; loading<span className="cursor-blink">_</span>
    </div>
  )
}

// "/" lands on the dashboard, unless a same-origin embedder asked for a page
// by name (?go=/calendar). The VR workspace uses that instead of a deep link
// because "/" is the one path every build serves: the Tauri asset protocol has
// no SPA fallback for /calendar, while index.html at the root always loads.
// Any other parameters ride along to the page: /?go=/xr&s=vk-ab12 lands on
// /xr?s=vk-ab12, the address an older Steam Frame app layout still names.
function RootRedirect() {
  const [params] = useSearchParams()
  const go = params.get('go') ?? ''
  const to = /^\/[a-z0-9/_-]*$/i.test(go) && !go.startsWith('//') ? go : '/dashboard'
  const rest = new URLSearchParams(params)
  rest.delete('go')
  const query = rest.toString()
  return <Navigate to={query ? `${to}?${query}` : to} replace />
}

const BUILD_ID = import.meta.env.VITE_BUILD_ID || 'dev'

// Resolve the app version. In the desktop/mobile app we ask Tauri for the real
// installed version at runtime (authoritative, reflects auto-updates). On
// web/PWA we show the release version baked in at build time from
// tauri.conf.json (see vite.config.ts) plus the short build id, so it's always
// a real version — never "dev" — and distinct deploys stay distinguishable.
// Returned as two parts, not one string: the header shows the build id only
// where there is room for it (see the badge), and the menu shows it always.
function useAppVersion(): { version: string; build: string } {
  const build = !isTauri() && BUILD_ID && BUILD_ID !== 'dev' ? BUILD_ID.slice(0, 7) : ''
  const [version, setVersion] = useState<string>(isTauri() ? '' : `v${__APP_VERSION__}`)
  useEffect(() => {
    if (!isTauri()) return
    void import('@tauri-apps/api/app')
      .then(({ getVersion }) => getVersion())
      .then((v) => setVersion(`v${v}`))
      .catch(() => setVersion(`v${__APP_VERSION__}`))
  }, [])
  return { version, build }
}

// The menu is the whole navigation at every width, and on a 390px phone it has
// to fit the screen with no scrolling in either direction. Two rules do that:
// the tiles stack their icon over the label below sm so three fit a row, and
// the controls row is icons only below sm. Spelled-out buttons plus a kbd hint
// came to about 440px on one line, which is where the sideways drag came from.
const MENU_ICON = 'inline-flex h-10 min-w-10 items-center justify-center gap-2 border border-[var(--color-border)] px-2.5 text-xs uppercase tracking-[0.12em] text-[var(--color-text-dim)] transition-colors hover:border-[var(--color-accent)]/60 hover:text-[var(--color-accent)] active:border-[var(--color-accent)]'

function MobileMenu({ onClose }: { onClose: () => void }) {
  const location = useLocation()
  const navigate = useNavigate()
  const items = navFor(useProfile().resolved)
  const { version, build } = useAppVersion()
  return (
    // data-app-menu: on the terminal route this becomes an overlay instead of a
    // block that pushes <main> down (see index.css, html[data-term-pin]).
    <div data-app-menu className="border-b border-[var(--color-border)] bg-[var(--color-bg)]">
      <div className="mx-auto max-w-[1600px] space-y-3 px-4 py-3 sm:px-6">
        <div className="grid grid-cols-3 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          {items.map(({ to, label, icon: Icon }) => {
            const isActive = location.pathname === to || (to !== '/dashboard' && location.pathname.startsWith(to))
            return (
              <NavLink
                key={to}
                to={to}
                onClick={onClose}
                className={`flex min-h-12 min-w-0 flex-col items-center justify-center gap-1 rounded-[3px] border px-2 py-1.5 text-[10px] uppercase tracking-[0.1em] transition-colors sm:min-h-0 sm:flex-row sm:justify-start sm:gap-2 sm:px-3 sm:py-2 sm:text-xs sm:tracking-[0.12em] ${
                  isActive
                    ? 'border-[var(--color-accent)]/70 bg-[rgba(0,255,65,0.12)] text-[var(--color-accent)]'
                    : 'border-[var(--color-border)] text-[var(--color-text-dim)] hover:border-[var(--color-accent)]/40 hover:text-[var(--color-text)]'
                }`}
                style={isActive ? { boxShadow: '0 0 10px rgba(0,255,65,0.22)', textShadow: '0 0 8px var(--color-accent)' } : {}}
              >
                <Icon size={14} className="shrink-0 sm:h-3 sm:w-3" />
                <span className="max-w-full truncate">{label}</span>
              </NavLink>
            )
          })}
        </div>
        <div className="flex items-center gap-2 border-t border-[var(--color-border)] pt-3">
          <button
            type="button"
            onClick={() => { onClose(); openCommandPalette() }}
            title="Search — jump to any page (Ctrl+K)"
            aria-label="Search"
            className={MENU_ICON}
          >
            <Search size={14} />
            <span className="hidden sm:inline">search</span>
            <kbd className="ml-1 hidden border border-[var(--color-border)] px-1 py-0.5 text-[8px] tracking-[0.1em] text-[var(--color-text-faint)] sm:inline-block">ctrl k</kbd>
          </button>
          <ThemePicker />
          {/* Back to v2 (/m/*), the UI every device but the headset opens in.
              The classic pages mark the tab classic, so this is the way back. */}
          <button
            type="button"
            onClick={() => { onClose(); navigate('/m/dashboard') }}
            title="Open the new UI"
            aria-label="New UI"
            className={MENU_ICON}
          >
            <Sparkles size={14} />
            <span className="hidden sm:inline">new ui</span>
          </button>
          {/* Added to the home screen, iOS gives no address bar, and the shell
              sets html{overflow:hidden} so pull-to-refresh can't fire either —
              this is the only way to force the newest build in that mode. */}
          <button
            type="button"
            onClick={() => window.location.reload()}
            title="Reload to get the latest build"
            aria-label="Reload"
            className={MENU_ICON}
          >
            <RefreshCw size={14} />
            <span className="hidden sm:inline">reload</span>
          </button>
          <button
            type="button"
            onClick={() => { onClose(); logout() }}
            aria-label="Sign out"
            className={`${MENU_ICON} hover:border-[var(--color-danger)] hover:text-[var(--color-danger)]`}
          >
            <LogOut size={14} />
            <span className="hidden sm:inline">sign out</span>
          </button>
          {/* The header badge drops the build id on a narrow screen, so this is
              where the phone checks whether a deploy actually landed. On the
              same row as the controls, because a line of its own was one more
              thing pushing the menu past the bottom of the screen. */}
          {version && (
            <div className="ml-auto min-w-0 truncate font-mono text-[10px] tracking-[0.12em] text-[var(--color-text-faint)]">
              {version}{build ? ` · ${build}` : ''}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

// /sessions/terminal?s=<name> for a v2 user is the v2 terminal at
// /m/ai/term/<name>. A page load (reload, bookmark, alert) is rewritten before
// the router starts (main.tsx); this catches an in-app link to it: v2 on screen
// when the link was followed (html[data-v2] is still set while this first
// renders), or a tab that wants v2 (lib/deviceMode tabWantsV2). The classic
// pages mark the tab classic, so their own terminal links stay classic, and
// ?classic=1 (the v2 terminal's More > Classic terminal) asks for it.
// Decided once per visit: the classic page rewrites its own query string.
// Only a named session ever goes to v2; the v2 page never picks one itself.
function TerminalRoute() {
  const location = useLocation()
  const [to] = useState<string | null>(() => {
    const p = new URLSearchParams(location.search)
    if (p.get('classic') === '1') {
      setTabUi('classic')
      return null
    }
    const name = p.get('s') ?? ''
    if (!TERM_NAME_RE.test(name)) return null
    const v2 = document.documentElement.dataset.v2 !== undefined || tabWantsV2()
    return v2 ? v2TermPath(name, p.get('back')) : null
  })
  // <Navigate> (a passive effect), never navigate() in a layout effect: on a
  // fresh load this runs before the router has subscribed to history, and the
  // URL would change under a page that never follows it. Black while the hop
  // happens, the same as v2's own loading screen.
  if (to) return <><div className="fixed inset-0 z-[100] bg-black" /><Navigate to={to} replace /></>
  return <Terminal />
}

// One shared width for every page. Fluid below the cap so it scales with the
// device, then centered on very wide screens so line lengths stay sane. Every
// tabbed route uses this, so nothing is full-bleed while its neighbor sits in a
// narrow column any more. The device home screens (pad/phone) keep their own
// full-screen layouts.
function PageContainer({ children }: { children: ReactNode }) {
  return <div className="mx-auto w-full max-w-[1800px]">{children}</div>
}

/** The classic router's answer for an address it has no page for. */
function NoRoute() {
  const location = useLocation()
  const where = `${location.pathname}${location.search}`
  useEffect(() => { reportCrash({ kind: 'no-route', message: `No page at ${where}`, where: 'classic router' }) }, [where])
  return (
    <div className="mx-auto mt-6 max-w-[840px] border border-[rgba(255,95,114,0.35)] bg-[rgba(20,10,16,0.92)] p-5 text-[var(--color-text)]">
      <div className="text-[11px] uppercase tracking-[0.28em] text-[#ff8b98]">No page here</div>
      <p className="mt-2 text-[var(--color-text-dim)]">Valkyrie has no page at this address. It was sent to odin.</p>
      <pre className="mt-3 whitespace-pre-wrap text-[#ffd3d9]">{where}</pre>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" className={MENU_ICON} onClick={() => window.history.back()}>Back</button>
        <button type="button" className={MENU_ICON} onClick={() => window.location.assign('/m/dashboard')}>Dashboard</button>
        <button type="button" className={MENU_ICON} onClick={() => window.location.reload()}>Reload</button>
      </div>
    </div>
  )
}

function Shell() {
  const [menuOpen, setMenuOpen] = useState(false)
  const location = useLocation()
  const { version, build } = useAppVersion()

  // The device profile decides what "home" is in the classic UI: the pad
  // screen on a tablet, the phone screen on a phone, the full dashboard on a
  // desktop. The header button hides while you're already there. (v2 is the
  // device's real home now; the menu's "new ui" goes there.)
  const profile = useProfile()
  const home = profile.classicHome
  const atHome = location.pathname === home
  const onHomeScreen = home !== '/dashboard'

  // The in-page terminal (/sessions/terminal) is pinned: it owns its own
  // height, must not scroll, and must not carry main's padding. The page itself
  // owns the document-level state (html[data-term-pin], --vp-kb, --vp-pin,
  // data-kb) so there is exactly one owner; the shell only owns what it
  // renders. Layout effect, not effect, so the menu is already closed in the
  // paint that first shows the terminal.
  // The VR workspace (/vr) is pinned for the same reason: its panes own the
  // height and a scrolling main would let a laser-pointer drag shift them.
  const pinned = location.pathname === '/sessions/terminal' || location.pathname === '/vr'
  useLayoutEffect(() => { if (pinned) setMenuOpen(false) }, [pinned])
  useEffect(() => { if (location.pathname !== '/sessions/terminal') setTabUi('classic') }, [location.pathname])

  return (
    <div data-shell className="flex h-full max-w-full flex-col overflow-x-hidden bg-[var(--color-bg)] text-[var(--color-text)]">
      {!isEmbedded && <TitleBar />}
      {/* The header doubles as the frameless window's draggable title bar in the app.
          shrink-0 so it keeps its height; <main> below is the scroll container. */}
      {!isEmbedded && <header className="relative z-10 shrink-0 select-none border-b border-[var(--color-border)] bg-[var(--color-bg)]">
        {/* Full-area drag layer: grab anywhere in the header to move the frameless
            window (double-click toggles maximize). The interactive controls below
            re-enable pointer events so their clicks aren't swallowed by the drag. */}
        {/* In the app, reserve the window-controls strip (3 × 44px buttons, see
            TauriTitleBar) so the menu button never slides underneath it. */}
        <div className={`relative w-full py-0 ${isTauri() && !isTauriMobile() ? 'pl-4 pr-[140px] sm:pl-6' : 'px-4 sm:px-6'}`}>
          {/* Drag layer scoped to the toolbar row ONLY — not the dropdown menu
              below — and sits behind the controls so it never swallows clicks. */}
          <div data-tauri-drag-region aria-hidden className="pointer-events-auto absolute inset-0" />
          <div className="pointer-events-none relative">
            <div className="pointer-events-none flex items-center gap-3">
              {/* left cluster: brand + version */}
              {/* min-w-0, and the brand truncates: this cluster is the one
                  that gives up width. It used to be shrink-0 next to a
                  shrink-0 badge, so on a 390px phone the row overflowed and the
                  home and menu buttons were clipped off the right edge. */}
              <div className="flex min-w-0 items-center gap-2.5">
                <div
                  className="min-w-0 truncate text-base font-bold tracking-widest"
                  style={{ color: 'var(--color-accent)', textShadow: '0 0 12px var(--color-accent)' }}
                >
                  VALKYRIE<span className="opacity-40">//</span>SYS<span className="cursor-blink">_</span>
                </div>
                {version && (
                  <span
                    title={`Valkyrie ${version}${build ? ` · ${build}` : ''}`}
                    className="shrink-0 rounded-sm border border-[var(--color-accent)]/60 bg-[rgba(0,255,65,0.12)] px-2 py-0.5 font-mono text-[11px] font-bold tracking-[0.12em] text-[var(--color-accent)]"
                    style={{ textShadow: '0 0 8px var(--color-accent)' }}
                  >
                    {version}
                    {/* The build id is the deploy-freshness signal, and it is
                        ten more characters than a phone header has room for.
                        It stays here on a wide screen and lives in the menu on
                        a narrow one. */}
                    {build && <span className="hidden sm:inline"> · {build}</span>}
                  </span>
                )}
              </div>
              {/* Right cluster: update alarm (app only), quick dashboard, menu. */}
              {/* shrink-0: these two buttons are the only way out of a page,
                  so nothing in this row is allowed to push them off screen. */}
              <div className="pointer-events-none ml-auto flex shrink-0 items-center gap-2">
                <UpdateAlarm />
                {/* Quick jump home, shown only when you're not already there.
                    In iPad mode home is the pad screen. */}
                {!atHome && (
                  <NavLink
                    to={home}
                    aria-label={onHomeScreen ? 'Home screen' : 'Dashboard'}
                    title={onHomeScreen ? 'Go to your home screen' : 'Go to dashboard'}
                    className="pointer-events-auto p-2 text-[var(--color-text-dim)] transition hover:bg-[rgba(255,255,255,0.08)] hover:text-[var(--color-accent)]"
                  >
                    {onHomeScreen
                      ? (profile.resolved === 'ipad' ? <Tablet size={16} />
                        : profile.resolved === 'vr' ? <Glasses size={16} />
                          : <Smartphone size={16} />)
                      : <LayoutDashboard size={16} />}
                  </NavLink>
                )}
                {/* Pages live in the menu at every width — one consistent layout.
                    Borderless like the window controls so the top-right icon
                    cluster reads as one row. */}
                <button
                  type="button"
                  className="pointer-events-auto p-2 text-[var(--color-text-dim)] transition hover:bg-[rgba(255,255,255,0.08)] hover:text-[var(--color-text)]"
                  onClick={() => setMenuOpen((v) => !v)}
                  aria-label="Menu"
                >
                  {menuOpen ? <X size={16} /> : <Menu size={16} />}
                </button>
              </div>
            </div>
          </div>
          {/* Window controls live inside the toolbar row (not the header) so
              they pin to the top-right corner and keep the row's height instead
              of stretching down when the nav menu opens below. */}
          <WindowControls />
        </div>
        {menuOpen && <MobileMenu onClose={() => setMenuOpen(false)} />}
      </header>}

      {/* `relative overflow-hidden` is inside the pinned branch only: making main
          a containing block on every route would re-anchor other pages'
          absolutely positioned descendants. overflow-hidden covers both axes, so
          overflow-x-hidden moves into the unpinned branch. */}
      <main
        className={`min-h-0 w-full flex-1 ${
          pinned
            ? 'relative overflow-hidden'
            : 'overflow-y-auto overflow-x-hidden px-3 py-5 sm:px-6 sm:py-8'
        }`}
      >
        {/* Everything under the header: a crash in Suspense itself or a lazy page that will not load lands
            here (error, Back, Reload, sent to odin), never a black page under the title strip. */}
        <ErrorBoundary compact label="Page" onBack={() => window.history.back()}>
        <Suspense fallback={<PageFallback />}>
          {/* Per-route boundary: a crash in one page shows an inline error and
              keeps the nav usable; the key resets it when you navigate away. */}
          <ErrorBoundary compact key={location.pathname} onBack={() => window.history.back()}>
          <Routes>
            <Route path="/" element={<RootRedirect />} />
            <Route path="/dashboard" element={<PageContainer><Dashboard /></PageContainer>} />
            <Route path="/lights" element={<PageContainer><Lights /></PageContainer>} />
            <Route path="/calendar" element={<PageContainer><Calendar /></PageContainer>} />
            <Route path="/meals" element={<PageContainer><Meals /></PageContainer>} />
            <Route path="/sessions" element={<PageContainer><Sessions /></PageContainer>} />
            <Route path="/projects" element={<PageContainer><Projects /></PageContainer>} />
            {/* Bare: an open session fills the window, so the page sizes itself
                to main's height (ProjectPage) and a wrapper here would break the
                h-full chain. The page caps its own width. */}
            <Route path="/projects/:projectId" element={<Projects />} />
            {/* Bare, like /pad and /phone: PageContainer's mx-auto max-w-[1800px]
                exists for prose line length, and a non-positioned wrapper between
                main and an absolute inset-0 page root is dead weight. */}
            <Route path="/sessions/terminal" element={<TerminalRoute />} />
            {/* The terminal had its own tab for a day. Bookmarks from then. */}
            <Route path="/terminal" element={<Navigate to="/sessions/terminal" replace />} />
            {/* The VR workspace: bare like the terminal, its panes fill main. */}
            <Route path="/vr" element={<Vr />} />
            {/* Older Steam Frame app panel addresses, forwarded to v2 (pages/Xr.tsx). */}
            <Route path="/xr" element={<Xr />} />
            <Route path="/services" element={<PageContainer><Services /></PageContainer>} />
            <Route path="/vault" element={<PageContainer><Vault /></PageContainer>} />
            <Route path="/trade" element={<PageContainer><TradeBot /></PageContainer>} />
            <Route path="/activity" element={<PageContainer><Activity /></PageContainer>} />
            <Route path="/plex" element={<PageContainer><Plex /></PageContainer>} />
            <Route path="/pad" element={<Pad />} />
            <Route path="/settings" element={<PageContainer><Settings /></PageContainer>} />
            <Route path="/phone" element={<Phone />} />
            {FEATURE_PAGES.map(({ path, Page }) => <Route key={path} path={path} element={<PageContainer><Page /></PageContainer>} />)}
            {/* An address with no page used to render nothing: the header over a black page (2026-12-10).
                Now it says so, offers a way back, and tells odin which address it was. */}
            <Route path="*" element={<NoRoute />} />
          </Routes>
          </ErrorBoundary>
        </Suspense>
        </ErrorBoundary>
      </main>
      {/* Music now-playing bar. Empty (renders nothing) until a track is queued;
          shrink-0 like the header, so main gives up the height instead of
          being overlapped. */}
      {!isEmbedded && <PlayerBar />}
      {!isEmbedded && <CommandPalette />}
    </div>
  )
}

// /m/*: v2 brings its own header, tabs and player bar, so it renders without the
// classic header, menu, player bar and command palette. Black while its chunk
// loads, so the phone never flashes the classic loading line.
function V2Route() {
  useLayoutEffect(() => { setTabUi('v2') }, [])
  return (
    <ErrorBoundary>
      <Suspense fallback={<div className="fixed inset-0 bg-black" />}>
        <V2 />
      </Suspense>
    </ErrorBoundary>
  )
}

/** The desktop Raven widget's "Open in Valkyrie" and its links land in this window (lib/ravenWidget). */
function RavenWidgetBridge() {
  useRavenWidgetBridge()
  return null
}

function logout() {
  setAuthSkipped(false)
  clearToken()
}

export default function App() {
  // Apply the saved accent color immediately on launch so the correct color
  // is shown before the user opens the hamburger menu (ThemePicker mounts
  // lazily inside MobileMenu, causing a green flash without this).
  useEffect(() => {
    applyAccent(localStorage.getItem('valkyrie-accent') ?? localStorage.getItem('mc-accent') ?? '#00ff41')
  }, [])
  // Restore saved UI zoom and enable Ctrl/Cmd +/-/0 to resize the whole UI.
  useEffect(() => setupZoom(), [])
  return (
    <QueryClientProvider client={queryClient}>
      <AuthGate>
        <BrowserRouter>
          <RavenWidgetBridge />
          <Routes>
            <Route path="/m/*" element={<V2Route />} />
            <Route path="*" element={<Shell />} />
          </Routes>
        </BrowserRouter>
      </AuthGate>
    </QueryClientProvider>
  )
}
