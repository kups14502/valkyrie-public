import { useEffect, type CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import { fetchRaven, type RavenEngine, type RavenPage } from '../../lib/ravenApi'
import { RAVEN_KEY, useRavenUnread } from './ravenStore'
import { accentOf, lookFor, paletteFor } from './theme'

// Raven's color follows its engine (Brendon, Raven thread #5078, 2026-12-15): orange while Claude is picked, purple
// while ChatGPT is. Every Raven surface (its tab, the quick sheet, the corner button and its badges, the Dashboard's
// Raven block, the desktop widget) paints the accent variables of the app's own Orange or Violet preset over itself,
// with the same formulas the app's scheme uses (kit/theme.ts), so the rest of the app keeps his accent. raven.css
// redeclares the variables v2.css derives from the accent (lines, glow, panel edges) under [data-rv-tone], so they
// follow too.

export const ENGINE_ACCENT: Record<RavenEngine, string> = { claude: accentOf('orange'), chatgpt: accentOf('violet') }
export const ENGINE_NAME: Record<RavenEngine, string> = { claude: 'Claude', chatgpt: 'ChatGPT' }

const KEY = 'v2.raven-engine'

const stored = (): RavenEngine => {
  try { return localStorage.getItem(KEY) === 'chatgpt' ? 'chatgpt' : 'claude' } catch { return 'claude' }
}

/** The accent variables of one engine's color, for a style attribute. */
export function engineVars(engine: RavenEngine): CSSProperties {
  const p = paletteFor(ENGINE_ACCENT[engine])
  const k = lookFor(p.fg)
  return {
    '--fg': p.fg, '--text': p.text, '--dim': p.dim, '--faint': p.faint, '--hot': p.hot, '--acc2': p.acc2, '--loss': p.loss,
    '--fg-rgb': p.fgRgb, '--hot-rgb': p.hotRgb, '--acc2-rgb': p.acc2Rgb, '--loss-rgb': p.lossRgb,
    '--plate': `${k.plate}%`, '--plate-ink': k.plateInk, '--plate-shadow': k.plateShadow, '--edge-w': `${k.edgeW}%`, '--ink-hi': k.inkHi,
    '--line-a': `${k.lineA}%`, '--panel-a': `${k.panelA}%`, '--fill-a': `${k.fillA}%`, '--fill-b': `${k.fillB}%`, '--glow-k': String(k.glowK),
  } as CSSProperties
}

/**
 * The engine Raven runs on now: the newer of the Raven page's pick (right after a change here) and the badge poll's
 * (every 30 s on every tab, so a change on the phone reaches the desktop), else the last one this device saw.
 */
export function useRavenEngine(): RavenEngine {
  const page = useQuery<RavenPage>({ queryKey: RAVEN_KEY, queryFn: fetchRaven, enabled: false })
  const count = useRavenUnread()
  const fromPage = page.data?.settings?.engine
  const fromCount = count.data?.engine
  const engine = (fromPage && (!fromCount || page.dataUpdatedAt >= count.updatedAt) ? fromPage : fromCount) ?? stored()
  useEffect(() => {
    try { localStorage.setItem(KEY, engine) } catch { /* storage unavailable */ }
  }, [engine])
  return engine
}

/** Spread on a Raven surface's root: its engine's color over it. */
export function useRavenTone(): { 'data-rv-tone': RavenEngine; style: CSSProperties } {
  const engine = useRavenEngine()
  return { 'data-rv-tone': engine, style: engineVars(engine) }
}
