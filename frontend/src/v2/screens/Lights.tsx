import {
  useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties, type KeyboardEvent as RKeyboardEvent, type PointerEvent as RPointerEvent, type ReactNode, type RefObject,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useShell, type ScreenProps } from '../kit/shell'
import { Button, Panel, Press, Segmented, cx, toast } from '../kit/ui'
import { Icon, type IconName } from '../kit/icons'
import { ago, useHosts, useLights, useThorRgb, useTick, type LightVM, type RgbVM } from '../kit/data'
import { usePalette } from '../kit/theme'
import { useReducedMotion } from '../kit/motion'
import { WireScene, apartment, apartmentView, parseColor, type CameraPose, type Light, type Model, type RGB } from '../kit/three'
import { fetchFollowSun, resumeFollowSun, setFollowSun, setThorRgb, type FollowSunState, type LightUpdate } from '../../lib/api'
import { useProfile } from '../../lib/deviceMode'
import { PRESETS, brightnessFromPct, hexToRgb, lightColor, pctFromBrightness, presetSwatchStyle, rgbToHex, useLightsControl } from '../../lib/lights'
import './lights.css'

// Lights in the red HUD style: the all-lights master as a big power plate, the
// real presets as glass plates plus a Custom plate (the browser's color picker),
// one icon-led row per bulb (a lit bulb's strip has the same Custom swatch) (its bulb icon glows
// in the bulb's real color while it is on), Thor RGB, and the apartment model as a
// compact panel that shows every bulb where it is, in its real color. Every bulb control
// writes through src/lib/lights.ts useLightsControl: its desire overlay shows
// what was asked at once and falls back to the bulb's real state when the call
// fails, and the apartment re-lights from that same state.
// Phone: one column. Landscape and a narrow window: master + presets | bulbs | apartment + Thor RGB.
// The pad profile (an iPad, the headset) gets its own two layouts, everything a size up with
// touch targets of 48 px or more (see useShape and lights.css "the pad profile"). A desktop window
// gets the 'desk' layout: the controls on the left, the apartment filling the right, the whole
// window used (lights.css "the desktop window").

type Vars = CSSProperties & Record<`--${string}`, string | number>
/** raw: Home Assistant's 0-255 brightness, sent back with a color pick so the bulb keeps its level */
type Bulb = LightVM & { raw: number | null }
type RgbPick = 'relight' | 'dark' | 'screen'
type Swatch = (typeof SWATCHES)[number]

/** glow strength the room gives a lit bulb whose brightness is unknown (drawing only, never shown as a number) */
const UNKNOWN_GLOW = 0.7
/** " · " that keeps the dot on the line before: a wrapped status never starts with a dot */
const SEP = String.fromCharCode(160) + '· '

const SWATCHES = PRESETS.map((p) => ({ label: p.label, rgb: p.rgb, kelvin: p.kelvin, swatch: presetSwatchStyle(p), rgb3: parseColor(presetSwatchStyle(p)) }))
/** a preset as the color half of a light command: rgb, or a white by kelvin, never both */
const colorOf = (p: Swatch): Pick<LightUpdate, 'rgb_color' | 'color_temp_kelvin'> =>
  p.rgb ? { rgb_color: p.rgb } : p.kelvin ? { color_temp_kelvin: p.kelvin } : {}
/** the white presets get the sun / moon that says which end of white they are */
const PRESET_ICON: Partial<Record<string, IconName>> = { Warm: 'warm', Cool: 'night' }
const RGB_OPTS: { value: RgbPick; label: string; icon: IconName }[] = [
  { value: 'relight', label: 'Relight', icon: 'refresh' },
  { value: 'dark', label: 'Dark', icon: 'bulbOff' },
  // screen sync: the desk and the bulbs follow thor's main monitor. Relight or Dark ends it.
  { value: 'screen', label: 'Screen', icon: 'watch' },
]

// bulbs quantize color (the real backend allows 12 per channel), so match loosely, but tightly
// enough that lightColor's '#ffd9a0' fallback for an unknown color matches no preset
const near = (a: string, b: [number, number, number]) => {
  const c = parseColor(a)
  return Math.max(Math.abs(c[0] - b[0]), Math.abs(c[1] - b[1]), Math.abs(c[2] - b[2])) <= 16
}
const presetOf = (color: string): string | null => SWATCHES.find((p) => near(color, p.rgb3))?.label ?? null
/** any CSS color this screen draws ('rgb(...)' or '#rrggbb') as the '#rrggbb' a color input takes */
const hexOf = (color: string) => rgbToHex(parseColor(color).map((n) => Math.round(n)) as RGB)
/** the Custom plate's chip before anything was picked: a hue strip that says "any color" */
const HUES = 'linear-gradient(90deg, #ff4b4b, #ffb340, #5dff7a, #4bd2ff, #6a6bff, #e85bff)'
/** what the room picker opens on before the first pick (the classic control's default) */
const CUSTOM_START = '#ffb87a'

/** Why a write failed, short enough for a two-line toast: the backend's own word, else its status. */
function why(e: unknown): string {
  const x = (e ?? {}) as { response?: { status?: number; data?: { error?: unknown } }; detail?: unknown; message?: unknown }
  const msg = [x.response?.data?.error, x.detail, x.message].find((v): v is string => typeof v === 'string' && v.trim() !== '')
  const status = x.response?.status
  const text = msg ? (msg.length > 72 ? `${msg.slice(0, 71)}…` : msg) : 'no answer'
  return status ? `${status} ${text}` : text
}

// ---------- Thor RGB: the press and its wait ----------
//
// The classic ThorRgbControl's rules. The press does not wait for the work: a
// relight runs two OpenRGB cycles (about 45 s), so it fires thor's task and
// polls until thor reports the asked state. Not optimistic: the plates keep
// showing the real state, and the status line says what is in flight.

/** worst case for a relight, after which the screen stops claiming to be busy */
const RGB_SETTLE_MS = 90_000
/** a press that thor already agrees with (Relight while lit unsticks a wedged keyboard) still shows for this long */
const RGB_MIN_BUSY_MS = 6_000

type RgbPending = { id: number; mode: RgbPick; at: number; sent: boolean }
let rgbSeq = 0

function useRgbPress(state: RgbVM['state'] | undefined) {
  const qc = useQueryClient()
  const [pending, setPending] = useState<RgbPending | null>(null)

  // once the call has landed: done when thor agrees (after the floor), or when the worst case passes
  useEffect(() => {
    if (!pending?.sent) return
    const satisfied = state === { relight: 'lit', dark: 'dark', screen: 'screen' }[pending.mode]
    const wait = Math.max(0, (satisfied ? RGB_MIN_BUSY_MS : RGB_SETTLE_MS) - (Date.now() - pending.at))
    const t = setTimeout(() => setPending((p) => (p?.id === pending.id ? null : p)), wait)
    return () => clearTimeout(t)
  }, [pending, state])

  // ask thor every 3 s while a press is out, not every 30
  const out = pending !== null
  useEffect(() => {
    if (!out) return
    const t = setInterval(() => { void qc.invalidateQueries({ queryKey: ['v2', 'thorRgb'] }) }, 3000)
    return () => clearInterval(t)
  }, [out, qc])

  const press = (mode: RgbPick) => {
    if (pending) return
    const id = ++rgbSeq
    setPending({ id, mode, at: Date.now(), sent: false })
    setThorRgb(mode)
      .then((r) => {
        if (r && r.ok === false) throw new Error(r.detail || 'thor refused it')
        setPending((p) => (p?.id === id ? { ...p, sent: true } : p))
        void qc.invalidateQueries({ queryKey: ['v2', 'thorRgb'] })
      })
      .catch((e: unknown) => {
        setPending((p) => (p?.id === id ? null : p))
        toast(`Thor RGB ${{ relight: 'Relight', dark: 'Dark', screen: 'Screen' }[mode]} failed: ${why(e)}`)
      })
  }
  return { pending: pending?.mode ?? null, press }
}

function useMedia(q: string): boolean {
  const [m, setM] = useState(() => typeof matchMedia === 'function' && matchMedia(q).matches)
  useEffect(() => {
    const mq = matchMedia(q)
    const on = () => setM(mq.matches)
    on()
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [q])
  return m
}

/** the room panel's header band: the plan fits under it (the pad's and a tall desk's larger header need more) */
const ROOM_HD = 24
const ROOM_HD_PAD = 34
const ROOM_HD_TALL = 40
/** a room label's width per character: 11 px mono, the pad's 13 px and a tall desk's 15 px (lights.css --wire-label) */
const LABEL_CH = 6.8
const LABEL_CH_PAD = 8.3
const LABEL_CH_TALL = 9.6

/** a desktop window at least this wide, with a page at least this tall (CSS px, after the UI zoom), gets the 'desk' layout */
const DESK_W = 1100
const DESK_H = 600
/** a desk page this tall takes the larger step (lights.css data-tall) */
const DESK_TALL_H = 1030

/**
 * The layout, from the screen's real size (the UI zoom hides from media queries). The pad profile:
 * 'tall' (upright) puts the apartment across the top, 'wide' (on its side) gives the apartment
 * and the controls a half each, and a pad window too narrow for either (Split View) keeps the
 * phone column. Any other profile: 'desk' for a desktop-sized window (`tall` when its page has
 * the height for the larger step), else 'base'. Publishes the page's height as --lt-ph, which
 * the desk layout sizes the apartment column by.
 */
type Shape = 'base' | 'tall' | 'wide' | 'desk'
function useShape(box: RefObject<HTMLElement | null>, pad: boolean): { shape: Shape; tall: boolean } {
  const [s, setS] = useState<{ shape: Shape; tall: boolean }>({ shape: 'base', tall: false })
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const page = el.closest<HTMLElement>('.vl-page')
    const measure = () => {
      const w = el.clientWidth
      const ph = page?.clientHeight ?? 0
      if (el.style.getPropertyValue('--lt-ph') !== `${ph}px`) el.style.setProperty('--lt-ph', `${ph}px`)
      const shape: Shape = pad
        ? (w < 600 ? 'base' : w >= 960 && window.innerWidth > window.innerHeight ? 'wide' : 'tall')
        : (w >= DESK_W && ph >= DESK_H ? 'desk' : 'base')
      const tall = shape === 'desk' && ph >= DESK_TALL_H
      setS((cur) => (cur.shape === shape && cur.tall === tall ? cur : { shape, tall }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (page) ro.observe(page)
    window.addEventListener('resize', measure)
    return () => { ro.disconnect(); window.removeEventListener('resize', measure) }
  }, [box, pad])
  return s
}
/** a lit bulb's pool of light on the floor, plan meters (about one room's width) */
const POOL_M = 1.5
/** the dot floor reaches just past the apartment's walls, so the plan's outline reads */
const FLOOR_EXTENT = 1.3

/**
 * The room box's layout size (clientWidth/Height), so a tilted column or a
 * build-in transform does not skew it (the UI zoom stays out of it too).
 */
function useBoxSize(box: RefObject<HTMLElement | null>): { w: number; h: number } | null {
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const measure = () => {
      const w = el.clientWidth
      const h = el.clientHeight
      if (w < 20 || h < 60) return
      setSize((cur) => (cur && Math.abs(cur.w - w) < 1 && Math.abs(cur.h - h) < 1 ? cur : { w, h }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [box])
  return size
}

/** The Thor RGB status line, the real ThorRgbControl's wording. */
function rgbStatus(d: RgbVM | undefined, failed: boolean, updatedAt: number, pending: RgbPick | null, now: number, askedAt: number): { text: string; bad?: string } {
  if (failed) {
    // thor did not answer: say so, over the last good state and its age
    if (!d || !d.installed) return { text: '', bad: 'Thor is not answering' }
    const was = d.state === 'lit' ? 'lit' : d.state === 'dark' ? 'dark' : d.state === 'screen' ? 'following the screen' : 'state unknown'
    return { bad: 'Thor is not answering', text: `${was} ${ago(updatedAt, now)} ago` }
  }
  // thor's agent can take 8 s to time out, twice: past a few seconds, say what is going on and for how long
  if (!d) return { text: now - askedAt >= 5000 ? `Thor is slow to answer · ${ago(askedAt, now)}` : 'Checking' }
  if (!d.installed) return { text: 'Not set up on this backend' }
  if (pending) return { text: { relight: 'Relighting · up to 45s', dark: 'Going dark', screen: 'Starting screen sync' }[pending] }
  if (d.state === 'screen') return { text: 'Screen · the desk and the bulbs follow the main monitor' }
  if (d.state === 'lit') {
    const parts = ['Lit']
    if (d.storm) parts.push('storm streaming')
    if (d.relightAt) parts.push(`${d.relightOk === false ? 'relight failed' : 'relit'} ${ago(d.relightAt, now)} ago`)
    return { text: parts.join(' · ') }
  }
  if (d.state === 'dark') {
    const parts = ['Dark']
    if (d.darkAt) parts.push(`${d.darkOk === false ? 'blank failed' : 'blanked'} ${ago(d.darkAt, now)} ago`)
    return { text: parts.join(' · ') }
  }
  // nothing is streaming: say which half is up, it narrows the problem down
  return { text: d.openrgb ? 'Storm down · OpenRGB up' : 'Storm and OpenRGB down' }
}

/**
 * The bulbs this screen shows, and the one way it writes to them.
 *
 * Reads: server truth with the asked-for state laid over (useLightsControl's
 * desires), or the persisted read until the live one lands, so a cold open
 * paints the last bulbs in the first frame. A bulb's brightness stays null
 * (unknown) unless the bulb reported it or the user set it.
 *
 * Writes: every one goes through useLightsControl's mutation, which lays the
 * desire over the live state at once, sends one command at a time with the
 * newest per bulb winning, forgets the desire when the call fails (the bulb
 * falls back to what it really is) and refetches on success. Every press goes:
 * a tap is never dropped because an earlier one is still out, so the last
 * thing asked is where the bulb ends up. This adds the error toast, a refresh
 * of the dock's and Home's read, and the in-flight set the controls mark
 * themselves busy by.
 */
function useBulbs() {
  const qc = useQueryClient()
  const ctl = useLightsControl()
  const cached = useLights()
  const server = ctl.lights.data
  const all: Bulb[] = useMemo(() => (server
    ? ctl.all.map((l): Bulb => ({
      id: l.entity_id, name: l.name, on: l.on, unavailable: l.unavailable,
      pct: pctFromBrightness(l.brightness), color: lightColor(l), raw: l.brightness,
    }))
    : (cached.data ?? []).map((l): Bulb => ({ ...l, raw: null }))), [server, ctl.all, cached.data])
  const lights = server
    ? { has: true, failed: ctl.lights.isError, updatedAt: ctl.lights.dataUpdatedAt }
    : { has: !!cached.data, failed: cached.failed || ctl.lights.isError, updatedAt: cached.updatedAt }

  // commands in flight per bulb: the ref answers at once (two taps inside one
  // frame), the state re-renders the controls that wait on it
  const inflight = useRef(new Map<string, number>())
  const [busy, setBusy] = useState<Record<string, number>>({})
  const mark = (ids: string[], d: 1 | -1) => {
    for (const id of ids) {
      const n = (inflight.current.get(id) ?? 0) + d
      if (n > 0) inflight.current.set(id, n)
      else inflight.current.delete(id)
    }
    setBusy(Object.fromEntries(inflight.current))
  }
  const { mutateAsync } = ctl.mutation
  const send = (u: LightUpdate, failed: string) => {
    const ids = Array.isArray(u.entity_id) ? [...u.entity_id] : [u.entity_id]
    if (!ids.length) return
    if (!server) { toast('Lights: still reading Home Assistant'); return }
    mark(ids, 1)
    mutateAsync(u)
      .then(() => {
        void qc.invalidateQueries({ queryKey: ['v2', 'lights'] })
        // a percent or a color pauses follow the sun for that light, a plain on ends the pause
        void qc.invalidateQueries({ queryKey: FOLLOW_KEY })
      })
      .catch((e: unknown) => { toast(`${failed}: ${why(e)}`) })
      .finally(() => mark(ids, -1))
  }
  return { all, lights, busy, send }
}

export default function Lights({ active }: ScreenProps) {
  const { setPose, setCenter } = useShell()
  const palette = usePalette()
  const reduced = useReducedMotion()
  const wide = useMedia('(min-width: 1100px)')
  const pad = useProfile().size === 'pad'
  const layoutRef = useRef<HTMLDivElement>(null)
  const { shape, tall } = useShape(layoutRef, pad)
  const big = shape !== 'base'
  // a wide screen, the pad and the desk label every bulb
  const labelAll = wide || big
  const now = useTick(5000)

  const { all, lights, busy, send } = useBulbs()
  const rgbQ = useThorRgb()
  const hosts = useHosts()
  const [sel, setSel] = useState<string | null>(null)

  useEffect(() => {
    if (active) setPose('lights')
  }, [active, setPose])

  const avail = all.filter((b) => !b.unavailable)
  const lit = avail.filter((b) => b.on)
  const anyOn = lit.length > 0
  const allNA = all.length > 0 && avail.length === 0
  // one unknown bulb makes the room reading unknown (the real roomPct rule), never an invented average
  const avg = lit.length && lit.every((b) => b.pct != null)
    ? Math.round(lit.reduce((a, b) => a + (b.pct as number), 0) / lit.length)
    : null
  const ordered = [...avail, ...all.filter((b) => b.unavailable)]
  const activePreset = anyOn && lit.every((b) => presetOf(b.color) === presetOf(lit[0].color)) ? presetOf(lit[0].color) : null
  // every lit bulb shares one color that no preset matches: the Custom plate is the lit one
  const roomCustom = anyOn && !activePreset && lit.every((b) => near(b.color, parseColor(lit[0].color))) ? lit[0].color : null
  const presetValue: ReactNode = !anyOn ? undefined : activePreset ?? (
    <span className="lt-dimval">{lit.length > 1 && lit.some((b) => !near(b.color, parseColor(lit[0].color))) ? 'Mixed' : 'Custom'}</span>
  )

  // ---- Thor RGB ----
  const rgbD = rgbQ.data
  const rgbPress = useRgbPress(rgbD?.state)
  const rgbUsable = !!rgbD && rgbD.installed && !rgbQ.failed
  // the plates and the room show what the desk is really doing; a press in flight is the status line's to say
  const rgb: RgbPick | null = rgbD?.installed && (rgbUsable || rgbQ.failed) ? (rgbD.state === 'lit' ? 'relight' : rgbD.state === 'dark' ? 'dark' : rgbD.state === 'screen' ? 'screen' : null) : null
  const [rgbAskedAt] = useState(() => Date.now())
  const rgbLine = rgbStatus(rgbD, rgbQ.failed, rgbQ.updatedAt, rgbPress.pending, now, rgbAskedAt)

  const thorOn = !!hosts.data?.find((h) => h.id === 'thor' && h.online && !h.stale)

  useEffect(() => {
    if (!active || !lights.has) return
    setCenter(allNA ? `0/${all.length} reachable` : avail.length ? `${lit.length}/${avail.length} on${avg !== null ? ` · ${avg}%` : ''}` : null)
  }, [active, lights.has, allNA, all.length, avail.length, lit.length, avg, setCenter])

  // ---- writes (useBulbs sends them; a control shows busy while a command for its bulbs is out, and still takes presses) ----
  const availBusy = avail.some((b) => !!busy[b.id])
  const litBusy = lit.some((b) => !!busy[b.id])

  // switching on restores the level and color the bulb last had (the backend completes the command); unknown stays unknown
  const toggleBulb = (b: Bulb) => send({ entity_id: b.id, state: b.on ? 'off' : 'on' }, `Could not turn ${b.name} ${b.on ? 'off' : 'on'}`)
  const setBulbPct = (b: Bulb, v: number) => send(
    v <= 0 ? { entity_id: b.id, state: 'off' } : { entity_id: b.id, state: 'on', brightness: brightnessFromPct(v) },
    v <= 0 ? `Could not turn ${b.name} off` : `Could not set ${b.name} to ${v}%`,
  )
  // a color pick carries the level the bulb is at: sent without one, a Cync bulb changing color mode picks its own
  const colorBulb = (b: Bulb, p: Swatch) =>
    send({ entity_id: b.id, state: 'on', ...(b.raw != null ? { brightness: b.raw } : {}), ...colorOf(p) }, `Could not set ${b.name} to ${p.label}`)
  const toggleAll = () => {
    if (!avail.length) return
    send({ entity_id: avail.map((b) => b.id), state: anyOn ? 'off' : 'on' }, `Could not turn the lights ${anyOn ? 'off' : 'on'}`)
  }
  // the master drag owns the bulbs that were lit when it started (all of them when none were)
  const masterTargets = useRef<string[]>([])
  const startMaster = () => { masterTargets.current = (anyOn ? lit : avail).map((b) => b.id) }
  const setMaster = (v: number) => send(
    v <= 0 ? { entity_id: masterTargets.current, state: 'off' } : { entity_id: masterTargets.current, state: 'on', brightness: brightnessFromPct(v) },
    v <= 0 ? 'Could not turn the lights off' : `Could not set the lights to ${v}%`,
  )
  // presets color the bulbs that are ON, never a dark one, and carry no brightness:
  // five bulbs at five levels keep their own (the backend completes each bulb's command with its own level)
  const applyPreset = (p: Swatch) => {
    if (!lit.length) { toast('Turn a light on first'); return }
    send({ entity_id: lit.map((b) => b.id), state: 'on', ...colorOf(p) }, `Could not apply ${p.label}`)
  }
  // a picked color is one deliberate commit (ColorPick sends once per pick). The room gets it as a
  // preset does: no brightness, the backend completes each lit bulb's command with its own level.
  // One bulb gets the level it is at, as a preset tap on its strip does.
  const applyCustom = (rgb: RGB) => {
    if (!lit.length) { toast('Turn a light on first'); return }
    send({ entity_id: lit.map((b) => b.id), state: 'on', rgb_color: rgb }, 'Could not apply the custom color')
  }
  const customBulb = (b: Bulb, rgb: RGB) =>
    send({ entity_id: b.id, state: 'on', ...(b.raw != null ? { brightness: b.raw } : {}), rgb_color: rgb }, `Could not set ${b.name} to a custom color`)

  // ---- selection: a row tap lights its diamond (and opens a lit bulb's colors), a diamond tap finds its row ----
  const rowEls = useRef<Record<string, HTMLDivElement | null>>({})
  const selectFromRoom = (id: string) => {
    setSel((cur) => (cur === id ? null : id))
    rowEls.current[id]?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
  }
  const shownSel = active ? sel : null
  const selBulb = shownSel ? all.find((b) => b.id === shownSel) : undefined

  // ---- the apartment: a compact panel, the one 3D element on this screen ----
  const roomBox = useRef<HTMLDivElement>(null)
  const roomKey = all.map((l) => l.id + '\u0001' + l.name).join('\u0002')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const model = useMemo(() => apartment(all.map((l) => ({ id: l.id, name: l.name }))), [roomKey])
  const size = useBoxSize(roomBox)

  // The compact room on a narrow screen labels the selected bulb, or the lit ones while few are lit
  // (the light pools already say which are on), so names never pile up. Same segments, so the camera
  // and the floor stay put.
  const litKey = lit.map((b) => b.id).join('|')
  const sceneModel = useMemo<Model>(() => {
    if (labelAll) return model
    const litIds = litKey ? litKey.split('|') : []
    const show = new Set(shownSel ? [shownSel] : litIds.length <= 2 ? litIds : [])
    return { ...model, hotspots: model.hotspots.map((h) => (show.has(h.id) ? h : { ...h, label: '' })) }
  }, [model, labelAll, litKey, shownSel])

  // The plan fills the box under its header band. A wide screen labels every bulb, so the fit keeps
  // each label (11 px mono, 13 on the pad and the desk, 15 on a tall desk, starting 18 px right of
  // its diamond) inside the box too.
  const view = useMemo<CameraPose | null>(() => {
    if (!size) return null
    const ch = tall ? LABEL_CH_TALL : big ? LABEL_CH_PAD : LABEL_CH
    const labels = labelAll ? Object.fromEntries(model.hotspots.map((h) => [h.id, 24 + h.label.length * ch])) : undefined
    const side = tall ? 14 : big ? 10 : 6
    return apartmentView(model, size.w, size.h, { top: tall ? ROOM_HD_TALL : big ? ROOM_HD_PAD : ROOM_HD, right: side, bottom: side, left: side, labels })
  }, [model, size, labelAll, big, tall])
  const pose = useMemo<CameraPose | null>(() => {
    if (!view) return null
    // hidden: wait a little wider and lower, so opening the tab dollies into the apartment
    if (!active && !reduced) return { ...view, yaw: view.yaw - 48, pitch: view.pitch - 20, dist: view.dist * 1.22 }
    return view
  }, [view, active, reduced])

  const glowOf = (b: Bulb) => (b.pct == null ? UNKNOWN_GLOW : b.pct / 100)
  const lightKey = all.map((b) => `${b.id}|${b.on ? 1 : 0}|${b.pct ?? ''}|${b.color}|${b.unavailable ? 1 : 0}`).join(';')
  const sceneLights = useMemo<Light[]>(() => model.hotspots.flatMap((h) => {
    const b = all.find((x) => x.id === h.id)
    if (!b || !b.on || b.unavailable) return []
    // lamps sit low in their rooms: a glow and a pool on the floor, no cone through the furniture
    return [{ at: h.at, color: b.color, intensity: 0.22 + 0.78 * glowOf(b), cone: false, radius: POOL_M }]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [model, lightKey])
  const heat = useMemo(() => {
    const h: Record<string, number> = {
      screens: thorOn ? 0.5 : 0.06,
      fans: rgb === 'relight' ? 0.9 : rgb === 'dark' ? 0.03 : 0.3,
    }
    for (const b of all) h[`bulb.${b.id}`] = b.on && !b.unavailable ? 0.35 + 0.65 * glowOf(b) : 0.04
    return h
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lightKey, thorOn, rgb])

  // rows build in on half steps inside their panel, so no empty frame paints on a warm open
  const rowI = (j: number) => 3.4 + j * 0.4

  // ALL LIGHTS: the power plate toggles everything, the bar sets the lit bulbs
  const masterPanel = (
    <Panel
      key="master"
      className="lt-p-master"
      icon="lights"
      lit={anyOn}
      label="All lights"
      value={!lights.has || !all.length ? undefined : allNA
        ? <span className="lt-count-na"><Icon name="alert" size={13} tone="acc2" />All unavailable</span>
        : <span className="lt-count" data-stale={lights.failed || undefined}><b>{lit.length}</b> of {avail.length} on</span>}
      i={0}
    >
      <div className="lt-master">
        <Press
          className="lt-mpwr"
          data-on={anyOn || undefined}
          aria-pressed={anyOn}
          aria-label={anyOn ? 'Turn all lights off' : 'Turn all lights on'}
          aria-busy={availBusy || undefined}
          data-busy={availBusy || undefined}
          disabled={!avail.length}
          onPress={toggleAll}
        >
          <Icon name="power" size={22} tone={anyOn ? 'ink' : 'dim'} glow={anyOn} />
          <span className="lt-mpwr-cap">{anyOn ? 'On' : 'Off'}</span>
        </Press>
        <Slider
          size="lg"
          label="All lights brightness"
          value={anyOn ? avg : 0}
          readout={avg !== null}
          disabled={!avail.length}
          onStart={startMaster}
          onCommit={setMaster}
        />
      </div>
      {allNA && <div className="lt-note">Home Assistant cannot reach the bulbs. Cync may need re-auth.</div>}
    </Panel>
  )

  // PRESETS: the real list from src/lib/lights.ts
  const presetsPanel = (
    <Panel key="presets" className="lt-p-presets" icon="color" lit={!!activePreset || !!roomCustom} label="Presets" value={presetValue} i={1}>
      <PresetPlates
        active={activePreset}
        custom={roomCustom}
        idle={!anyOn}
        busy={anyOn && litBusy}
        onPick={applyPreset}
        onCustom={applyCustom}
      />
    </Panel>
  )

  // BULBS: one icon-led row each, unavailable ones dim at the bottom
  const bulbsPanel = (
    <Panel
      key="bulbs"
      className="lt-p-bulbs"
      icon="bulb"
      label="Bulbs"
      value={lights.has ? (
        <span className="lt-bulbs-val">
          {lights.failed
            ? <span className="lt-age" data-bad>unreachable · {ago(lights.updatedAt, now)}</span>
            : <span className="lt-age">{ago(lights.updatedAt, now)}</span>}
        </span>
      ) : undefined}
      i={3}
    >
      <div className="lt-bulbs">
        {ordered.map((b, j) => (
          <BulbRow
            key={b.id}
            b={b}
            i={rowI(j)}
            selected={shownSel === b.id}
            busy={!!busy[b.id]}
            rowRef={(el) => { rowEls.current[b.id] = el }}
            onSelect={() => setSel((cur) => (cur === b.id ? null : b.id))}
            onToggle={() => toggleBulb(b)}
            onPct={(v) => setBulbPct(b, v)}
            onColor={(p) => colorBulb(b, p)}
            onCustom={(rgb) => customBulb(b, rgb)}
          />
        ))}
        {!lights.has && <div className="lt-empty">{lights.failed ? 'Lights unreachable' : 'Loading lights'}</div>}
        {lights.has && !all.length && <div className="lt-empty">No bulbs reported</div>}
      </div>
    </Panel>
  )

  // APARTMENT: each bulb where it is in its real color; a diamond finds its row
  const roomPanel = (
    <section key="room" className="vl-panel vl-build lt-p-room" style={{ '--i': 2 } as Vars}>
      <div ref={roomBox} className="lt-room">
        {pose && (
          <WireScene
            className="h-full w-full"
            model={sceneModel}
            pose={pose}
            palette={palette}
            heat={heat}
            lights={sceneLights}
            floorExtent={FLOOR_EXTENT}
            orbit
            orbitArea="model"
            paused={!active}
            // the desk's apartment is a large box always on screen: a still plan redraws at the idle rate, not every
            // frame (a full-rate redraw of a box this size starved the page on a software renderer)
            idleFps={shape === 'desk' ? 24 : undefined}
            motion={reduced ? 'reduced' : 'full'}
            activeHotspot={shownSel}
            hotspotLabels
            onHotspot={(id) => selectFromRoom(id)}
          />
        )}
        <div className="lt-room-hd" aria-hidden>
          <span className="lt-room-label"><Icon name="home" size={14} tone="dim" className="lt-hd-ic" />Apartment</span>
          {selBulb && <span className="lt-room-sel">{selBulb.name}</span>}
        </div>
      </div>
    </section>
  )

  // THOR RGB
  const rgbPanel = (
    <Panel key="rgb" className="lt-p-rgb" i={4} dense>
      <div className="lt-rgb">
        <div className="lt-rgb-text min-w-0 flex-1">
          <div className="lt-rgb-name">
            <Icon name="thor" size={15} tone={rgb === 'relight' ? 'fg' : 'dim'} glow={rgb === 'relight'} className="lt-hd-ic" />
            Thor RGB
          </div>
          <div className="lt-rgb-state">
            {rgbLine.bad && <span className="lt-bad"><Icon name="alert" size={12} tone="acc2" />{rgbLine.bad}</span>}
            {rgbLine.bad && rgbLine.text && SEP}
            {/* each part wraps as a unit, its dot kept at the end of the line */}
            {rgbLine.text.split(' · ').flatMap((p, k, all) => [
              <span key={k} className="lt-part">{p}{k < all.length - 1 ? ' ·' : ''}</span>,
              k < all.length - 1 ? ' ' : null,
            ])}
          </div>
        </div>
        {/* a press in flight locks both plates and marks the one pressed until thor agrees */}
        <div
          className="lt-rgb-ctl"
          data-locked={!rgbUsable || undefined}
          data-pending={rgbPress.pending ?? undefined}
          aria-busy={!!rgbPress.pending || undefined}
          inert={!rgbUsable || !!rgbPress.pending}
        >
          <Segmented<RgbPick>
            className={cx('lt-rgb-seg', rgb === null && 'lt-seg-none')}
            options={RGB_OPTS}
            // no known state: a value that matches no option, so no cell claims to be on
            value={(rgb ?? '') as RgbPick}
            onChange={rgbPress.press}
          />
        </div>
      </div>
    </Panel>
  )

  // FOLLOW THE SUN: the switch, what the sun says now, and the lights set by hand with their resume
  const followPanel = <FollowSunPanel key="follow" active={active} i={5} />

  // The columns by layout. The apartment always lives in column c, so a pad turning between
  // its two layouts moves the panels around it and never rebuilds the 3D scene.
  //   base: master + presets | bulbs + follow the sun | apartment + Thor RGB (the phone stacks them, see lights.css)
  //   desk: the same columns; lights.css stacks master + presets over the bulbs, the apartment beside them
  //   tall: the apartment across the top; master + Thor RGB beside the presets; the bulbs across the bottom
  //   wide: master, apartment, Thor RGB | presets, bulbs
  const col = (id: 'a' | 'b' | 'c' | 'd', kids: ReactNode[]) => <div key={id} className={`lt-col lt-col-${id}`}>{kids}</div>
  const cols = shape === 'wide'
    ? [col('c', [masterPanel, roomPanel, rgbPanel, followPanel]), col('b', [presetsPanel, bulbsPanel])]
    : shape === 'tall'
      ? [col('c', [roomPanel]), col('a', [masterPanel, rgbPanel, followPanel]), col('d', [presetsPanel]), col('b', [bulbsPanel])]
      // follow the sun under the bulbs (the desk's room column is the page's height, it has no room for it)
      : [col('a', [masterPanel, presetsPanel]), col('b', [bulbsPanel, followPanel]), col('c', [roomPanel, rgbPanel])]

  return (
    <div ref={layoutRef} className="lt-layout vl-screen" data-shape={big ? shape : undefined} data-tall={tall || undefined}>
      {cols}
    </div>
  )
}

// ---------- follow the sun ----------
//
// The switch writes the schedule's follow.on, the one saved setting Raven's light_schedule (followSun) reads and
// writes too (backend lib/lightSchedule.ts). A light set by hand (a percent or a color from here or Raven, or a
// change in the Cync app) is left alone until it is next switched on (lib/lightFollow.ts); Resume hands it back
// to the sun now.

const FOLLOW_KEY = ['v2', 'followSun'] as const
type FollowPick = 'on' | 'off'
const FOLLOW_OPTS: { value: FollowPick; label: string; icon?: IconName }[] = [
  { value: 'on', label: 'On', icon: 'warm' },
  { value: 'off', label: 'Off' },
]
const FOLLOW_WORD: Record<FollowSunState['lights'][number]['follow'], string> = {
  following: 'following', paused: 'paused', sunrise: 'in a sunrise', 'screen sync': 'in screen sync', off: 'off',
  unavailable: 'unavailable', waiting: 'waiting', idle: 'idle',
}

/** a time the way the bulbs list says it: the clock today, the weekday and clock before */
function whenWords(iso: string, now: number): string {
  const d = new Date(iso)
  const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  if (new Date(now).toDateString() === d.toDateString()) return clock
  return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${clock}`
}

/** what the sun puts a lit light at now, in words */
function sunNowWords(f: FollowSunState, on: boolean): string {
  if (!on) return 'Off · lights stay where they are set'
  if (!f.running) return 'On · starting up'
  // just switched on: the sun's place arrives with the answer
  if (!f.now && !f.on) return 'On'
  if (!f.now) return 'On · waiting for the sun\'s times from Home Assistant'
  if (f.now.mode === 'day') return `Day · lights that are on go to ${f.now.kelvin}K white`
  const bed = new Date(f.now.bedtime).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  return `Night · ${f.now.percent}% amber, fading to deep red by ${bed}`
}

function FollowSunPanel({ active, i }: { active: boolean; i: number }) {
  const qc = useQueryClient()
  const now = useTick(30_000)
  const q = useQuery({
    queryKey: FOLLOW_KEY,
    queryFn: fetchFollowSun,
    refetchInterval: () => (active && !document.hidden ? 15_000 : false),
    refetchOnWindowFocus: true,
    retry: 1,
  })
  const toggle = useMutation({
    mutationFn: setFollowSun,
    onSuccess: (f) => qc.setQueryData(FOLLOW_KEY, f),
    onError: (e: unknown, on) => toast(`Could not turn follow the sun ${on ? 'on' : 'off'}: ${why(e)}`),
  })
  const resume = useMutation({
    mutationFn: resumeFollowSun,
    onSuccess: (f) => {
      qc.setQueryData(FOLLOW_KEY, f)
      // the sun's color goes out within a tick: the bulbs show it on their next read
      void qc.invalidateQueries({ queryKey: ['v2', 'lights'] })
    },
    onError: (e: unknown) => toast(`Could not resume follow the sun: ${why(e)}`),
  })

  const f = q.data
  const on = toggle.isPending ? toggle.variables : f?.on
  const paused = f?.lights.filter((l) => l.follow === 'paused') ?? []
  const others = f?.lights.filter((l) => l.follow !== 'paused') ?? []
  // the rest, one line per state: "Following: Table, TV Strip"
  const groups = [...new Set(others.map((l) => l.follow))].map((k) => ({ k, names: others.filter((l) => l.follow === k).map((l) => l.name) }))
  const resuming = (id: string) => resume.isPending && (resume.variables ?? []).includes(id)

  const value = !f ? undefined
    : !on ? <span className="lt-dimval">Off</span>
      : paused.length ? <span className="lt-fol-val">On<span className="lt-dimval"> · {paused.length} paused</span></span>
        : <span className="lt-fol-val">On</span>

  return (
    <Panel className="lt-p-follow" icon="warm" lit={!!on} label="Follow the sun" value={value} i={i}>
      <div className="lt-fol">
        <div className="lt-fol-ctl" aria-busy={toggle.isPending || undefined} inert={!f || toggle.isPending}>
          <Segmented<FollowPick>
            className={cx('lt-fol-seg', on === undefined && 'lt-seg-none')}
            options={FOLLOW_OPTS}
            value={(on === undefined ? '' : on ? 'on' : 'off') as FollowPick}
            onChange={(v) => { if (f && (v === 'on') !== f.on) toggle.mutate(v === 'on') }}
          />
        </div>
        {f && <div className="lt-fol-now">{sunNowWords(f, !!on)}</div>}
        {!f && <div className="lt-empty">{q.isError ? `Could not read it: ${why(q.error)}` : 'Reading the schedule'}</div>}
        {f && on && paused.length > 0 && (
          <div className="lt-fol-paused">
            <div className="lt-fol-hd">
              <span>Paused: set by hand, left alone until switched off and on</span>
              {paused.length > 1 && (
                <Button kind="link" icon="refresh" disabled={resume.isPending} onPress={() => resume.mutate(paused.map((l) => l.entity))}>Resume all</Button>
              )}
            </div>
            {paused.map((l) => (
              <div key={l.entity} className="lt-fol-row">
                <div className="lt-fol-row-text min-w-0">
                  <div className="lt-fol-name">{l.name}</div>
                  <div className="lt-fol-why">{l.why ?? 'set by hand'}{l.pausedAt ? ` · since ${whenWords(l.pausedAt, now)}` : ''}</div>
                </div>
                <Button
                  kind="line"
                  icon="refresh"
                  className="lt-fol-resume"
                  aria-label={`Resume follow the sun on ${l.name}`}
                  aria-busy={resuming(l.entity) || undefined}
                  disabled={resume.isPending}
                  onPress={() => resume.mutate([l.entity])}
                >
                  {resuming(l.entity) ? 'Resuming' : 'Resume'}
                </Button>
              </div>
            ))}
          </div>
        )}
        {f && on && groups.length > 0 && (
          <div className="lt-fol-rest">
            {groups.map((g) => <div key={g.k}><span className="lt-fol-k">{FOLLOW_WORD[g.k]}:</span> {g.names.join(', ')}</div>)}
          </div>
        )}
      </div>
    </Panel>
  )
}

// ---------- presets: glass plates, each with its swatch ----------

function PresetPlates({ active, custom, idle, busy, onPick, onCustom }: {
  active: string | null
  /** the one color every lit bulb shares when no preset matches it (lights the Custom plate) */
  custom: string | null
  /** nothing to color yet: dimmed, a tap explains why */
  idle?: boolean
  /** a command for the lit bulbs is in flight (a newer pick still goes, and wins) */
  busy?: boolean
  onPick: (p: Swatch) => void
  onCustom: (rgb: RGB) => void
}) {
  // the picker's value while it moves (the chip follows it), and the last color sent from here
  const [pick, setPick] = useState<string | null>(null)
  const [last, setLast] = useState(CUSTOM_START)
  const customOn = !!custom
  const sw = pick ?? custom ?? HUES
  const inner = (
    <>
      <span className="lt-chip" aria-hidden />
      <span className="lt-pre-name">Custom</span>
      <Icon name="color" size={13} tone={customOn ? 'ink' : 'dim'} className="lt-pre-ic" />
    </>
  )
  return (
    <div className="lt-pres" role="radiogroup" aria-label="Presets" data-idle={idle || undefined} data-busy={busy || undefined} aria-busy={busy || undefined}>
      {SWATCHES.map((p) => {
        const on = active === p.label
        const ic = PRESET_ICON[p.label]
        return (
          <Press
            key={p.label}
            role="radio"
            aria-checked={on}
            data-on={on || undefined}
            className="lt-pre"
            style={{ '--sw': p.swatch } as Vars}
            onPress={() => onPick(p)}
          >
            <span className="lt-chip" aria-hidden />
            <span className="lt-pre-name">{p.label}</span>
            {ic && <Icon name={ic} size={13} tone={on ? 'ink' : 'dim'} className="lt-pre-ic" />}
          </Press>
        )
      })}
      {/* Custom: nothing lit, a tap says why; otherwise the color picker sits over the plate */}
      {idle ? (
        <Press className="lt-pre lt-pre-custom" style={{ '--sw': sw } as Vars} onPress={() => toast('Turn a light on first')}>
          {inner}
        </Press>
      ) : (
        <label
          className="vl-press lt-pre lt-pre-custom"
          data-on={customOn || undefined}
          data-pick={pick !== null || undefined}
          style={{ '--sw': sw } as Vars}
          title="Custom color"
        >
          {inner}
          <ColorPick
            value={pick ?? (custom ? hexOf(custom) : last)}
            label="Custom color for the lit lights"
            onPreview={setPick}
            onCommit={(rgb, hex) => { setPick(null); setLast(hex); onCustom(rgb) }}
          />
        </label>
      )}
    </div>
  )
}

// ---------- custom color: the browser's own picker over a plate ----------

/** a run of change events this close together is one pick (see ColorPick) */
const PICK_SETTLE_MS = 450

/**
 * A color input laid over its plate (transparent, covering the hit area), so the tap lands on the
 * input itself: iOS opens the picker from a direct tap. It previews while the picker moves and
 * sends on the input's change event, not React's onChange (that is the input event, which fires
 * for every step of a drag; a command per step is what the brightness bars learned not to send a
 * cloud integration). A picker that fires change while it is still open gets one command for the
 * whole run: the last value, once the changes stop for PICK_SETTLE_MS. A pick still waiting when
 * the plate goes away (the strip closed) is sent at once. Blur drops a preview that never became a
 * change (the picker closed on the color it opened with).
 */
function ColorPick({ value, label, onPreview, onCommit }: {
  value: string
  label: string
  onPreview: (hex: string | null) => void
  onCommit: (rgb: RGB, hex: string) => void
}) {
  const ref = useRef<HTMLInputElement>(null)
  const cb = useRef({ onPreview, onCommit })
  useLayoutEffect(() => { cb.current = { onPreview, onCommit } })
  const waiting = useRef(false)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    let timer: ReturnType<typeof setTimeout> | null = null
    let hex = ''
    const send = () => {
      timer = null
      waiting.current = false
      const rgb = hexToRgb(hex)
      if (rgb) cb.current.onCommit(rgb, hex)
    }
    const change = () => {
      hex = el.value.toLowerCase()
      waiting.current = true
      if (timer !== null) clearTimeout(timer)
      timer = setTimeout(send, PICK_SETTLE_MS)
    }
    el.addEventListener('change', change)
    return () => {
      el.removeEventListener('change', change)
      if (timer !== null) { clearTimeout(timer); send() }
    }
  }, [])
  return (
    <input
      ref={ref}
      type="color"
      className="lt-cin"
      value={value}
      aria-label={label}
      onChange={(e) => cb.current.onPreview(e.currentTarget.value.toLowerCase())}
      onBlur={() => { if (!waiting.current) cb.current.onPreview(null) }}
    />
  )
}

// ---------- a lit bulb's own colors (the swatch strip under its row) ----------

function Swatches({ label, active, color, busy, onPick, onCustom }: {
  label: string
  active: string | null
  /** the bulb's real color: what the Custom swatch shows when no preset matches, and where its picker opens */
  color: string
  busy?: boolean
  onPick: (p: Swatch) => void
  onCustom: (rgb: RGB) => void
}) {
  const [pick, setPick] = useState<string | null>(null)
  const customOn = active === null
  return (
    <div className="lt-sws" role="radiogroup" aria-label={label} data-busy={busy || undefined} aria-busy={busy || undefined}>
      {SWATCHES.map((p, n) => (
        <Press
          key={p.label}
          role="radio"
          aria-checked={active === p.label}
          aria-label={p.label}
          title={p.label}
          data-on={active === p.label || undefined}
          className="lt-sw"
          style={{ '--sw': p.swatch, '--n': n } as Vars}
          onPress={() => onPick(p)}
        />
      ))}
      {/* Custom: a thin line box until the bulb is a color no preset matches, then that color, lit */}
      <label
        className="vl-press lt-sw lt-sw-custom"
        data-on={customOn || undefined}
        data-pick={pick !== null || undefined}
        style={{ '--sw': pick ?? color, '--n': SWATCHES.length } as Vars}
        title="Custom color"
      >
        <Icon name="color" size={14} tone="dim" className="lt-sw-ic" />
        <ColorPick
          value={pick ?? hexOf(color)}
          label={`${label}: custom`}
          onPreview={setPick}
          onCommit={(rgb) => { setPick(null); onCustom(rgb) }}
        />
      </label>
    </div>
  )
}

// ---------- one bulb ----------

function BulbRow({ b, i, selected, busy, rowRef, onSelect, onToggle, onPct, onColor, onCustom }: {
  b: Bulb
  i: number
  selected: boolean
  /** a command for this bulb is in flight (a newer press still goes, and wins) */
  busy: boolean
  rowRef: (el: HTMLDivElement | null) => void
  onSelect: () => void
  onToggle: () => void
  onPct: (v: number) => void
  onColor: (p: Swatch) => void
  onCustom: (rgb: RGB) => void
}) {
  const lit = b.on && !b.unavailable
  const open = selected && lit
  // the value under the finger while the bar is dragged (the bulb is only told on release)
  const [preview, setPreview] = useState<number | null>(null)
  const pct = preview !== null ? (preview > 0 ? preview : null) : b.on ? b.pct : null
  return (
    <div
      ref={rowRef}
      className="lt-bulb-wrap vl-build"
      style={{ '--i': i } as Vars}
      data-sel={selected || undefined}
    >
      <div className="lt-bulb" data-off={!b.on || undefined} data-na={b.unavailable || undefined}>
        <Press
          className="lt-bulb-id"
          aria-label={lit ? `${b.name} color` : `Show ${b.name} in the room`}
          aria-expanded={lit ? open : undefined}
          onPress={onSelect}
        >
          {/* lit: the bulb glows in its real color; off: the struck bulb, dim */}
          <Icon
            name={lit ? 'bulb' : 'bulbOff'}
            size={17}
            tone={lit ? 'fg' : b.unavailable ? 'faint' : 'dim'}
            glow={lit}
            className="lt-bulb-ic"
            style={lit ? { color: b.color } : undefined}
          />
          <span className="lt-bulb-name">{b.name}</span>
          {lit && <Icon name="color" size={12} tone={open ? 'fg' : 'dim'} glow={open} className="lt-bulb-more" />}
        </Press>
        {b.unavailable ? (
          <span className="lt-na"><Icon name="offline" size={12} tone="dim" />Unavailable</span>
        ) : (
          <>
            <Slider
              size="sm"
              label={`${b.name} brightness`}
              value={b.on ? b.pct : 0}
              look={(preview !== null ? preview > 0 : b.on) ? 'glass' : 'line'}
              onPreview={setPreview}
              onCommit={onPct}
            />
            <span className="lt-pct">{pct != null ? <>{pct}<small>%</small></> : null}</span>
            <Press
              className="lt-tg"
              data-on={b.on || undefined}
              data-busy={busy || undefined}
              aria-busy={busy || undefined}
              aria-pressed={b.on}
              aria-label={b.on ? `Turn ${b.name} off` : `Turn ${b.name} on`}
              onPress={onToggle}
            >
              <Icon name="power" size={15} tone={b.on ? 'fg' : 'dim'} glow={b.on} />
            </Press>
          </>
        )}
      </div>
      {open && (
        <div className="lt-strip">
          <Swatches label={`${b.name} color`} active={presetOf(b.color)} color={b.color} busy={busy} onPick={onColor} onCustom={onCustom} />
        </div>
      )}
    </div>
  )
}

// ---------- glass brightness bar (f016 "Display Brightness") ----------

/**
 * A glass bar you drag or tap. Lights up on pointerdown. A mouse sets the value
 * at once; a finger sets it on a sideways drag or on lift, and a vertical move
 * hands the gesture back to the page scroll (touch-action: pan-y). `value`
 * null = unknown: a dim full track with no head. `look` 'line' = an off bulb: a hairline in the same 44 px
 * hit box, still draggable to turn the bulb on.
 *
 * It commits ONCE per gesture (release, tap, or key up after the arrows), as
 * the classic Brightness does: a command per move sent a cloud integration
 * values the finger had already left. The held value owns the bar from the
 * first move until the light reports it back, or HOLD_MS for one that never does.
 */
const HOLD_MS = 4_000

function Slider({ value, onCommit, onStart, onPreview, size, label, disabled, look = 'glass', readout }: {
  value: number | null
  onCommit: (v: number) => void
  /** the gesture began (the master captures its target bulbs here) */
  onStart?: () => void
  /** the value under the finger while it moves; null when the gesture ends */
  onPreview?: (v: number | null) => void
  size: 'sm' | 'lg'
  label: string
  disabled?: boolean
  look?: 'glass' | 'line'
  /** the value inside the bar at its right end (f016 "100%"): false = only while held, true = also when idle, unset = never */
  readout?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  const cb = useRef({ onCommit, onStart, onPreview })
  useLayoutEffect(() => { cb.current = { onCommit, onStart, onPreview } })
  const [drag, setDrag] = useState(false)
  const [held, setHeld] = useState<number | null>(null)
  const last = useRef(0)
  const keying = useRef(false)
  const ceiling = useRef<ReturnType<typeof setTimeout> | null>(null)
  const shown = held ?? value
  const unknown = shown === null
  const v = unknown ? 0 : Math.max(0, Math.min(100, Math.round(shown)))

  const clearCeiling = () => {
    if (ceiling.current !== null) { clearTimeout(ceiling.current); ceiling.current = null }
  }
  useEffect(() => clearCeiling, [])
  // the light agreed (bulbs round, so within a point): it drives the bar again
  useEffect(() => {
    if (drag || keying.current || held === null || value === null || Math.abs(value - held) > 1) return
    clearCeiling()
    setHeld(null)
  }, [value, held, drag])

  const hold = (n: number) => {
    last.current = n
    setHeld(n)
    cb.current.onPreview?.(n)
  }
  const commit = () => {
    cb.current.onPreview?.(null)
    clearCeiling()
    ceiling.current = setTimeout(() => { ceiling.current = null; setHeld(null) }, HOLD_MS)
    cb.current.onCommit(last.current)
  }

  const at = (clientX: number) => {
    const bar = ref.current?.querySelector('.lt-sl-bar') as HTMLElement | null
    const r = (bar ?? ref.current!).getBoundingClientRect()
    return Math.max(0, Math.min(100, Math.round(((clientX - r.left) / Math.max(1, r.width)) * 100)))
  }

  const down = (e: RPointerEvent<HTMLDivElement>) => {
    if (disabled) return
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const el = ref.current
    if (!el) return
    const id = e.pointerId
    const x0 = e.clientX
    const y0 = e.clientY
    const mouse = e.pointerType === 'mouse'
    let mode: 'wait' | 'drag' = 'wait'
    el.dataset.pressed = ''
    const begin = (x: number) => {
      mode = 'drag'
      clearCeiling()
      setDrag(true)
      try { el.setPointerCapture(id) } catch { /* pointer gone */ }
      cb.current.onStart?.()
      hold(at(x))
    }
    if (mouse) begin(x0)
    const end = () => {
      delete el.dataset.pressed
      setDrag(false)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
    }
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return
      if (mode === 'wait') {
        const dx = Math.abs(ev.clientX - x0)
        const dy = Math.abs(ev.clientY - y0)
        if (dy > 8 && dy > dx) { end(); return }
        if (dx > 5 && dx >= dy) begin(ev.clientX)
        return
      }
      hold(at(ev.clientX))
    }
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return
      if (mode === 'wait') {
        // a tap: the value under the finger
        clearCeiling()
        cb.current.onStart?.()
        hold(at(ev.clientX))
      } else {
        hold(at(ev.clientX))
      }
      end()
      commit()
    }
    // the OS took a drag away (notification, palm): keep what the finger chose; a scroll takeover sends nothing
    const cancel = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return
      end()
      if (mode === 'drag') commit()
    }
    window.addEventListener('pointermove', move, { passive: true })
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
  }

  // arrows move the held value; the key up sends it, so a held key is one command
  const key = (e: RKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return
    const step = e.key === 'ArrowRight' || e.key === 'ArrowUp' ? 5 : e.key === 'ArrowLeft' || e.key === 'ArrowDown' ? -5 : 0
    if (!step) return
    e.preventDefault()
    if (!keying.current) {
      keying.current = true
      clearCeiling()
      cb.current.onStart?.()
    }
    hold(Math.max(0, Math.min(100, (unknown ? 50 : v) + step)))
  }
  const keyUp = () => {
    if (!keying.current) return
    keying.current = false
    commit()
  }
  const blur = () => {
    // focus left mid-arrow (no key up will come): send what was chosen
    if (keying.current) keyUp()
  }

  const vars: Vars = { '--v': v }
  return (
    <div
      ref={ref}
      className="lt-sl"
      data-size={size}
      data-look={look}
      data-unknown={unknown || undefined}
      data-drag={drag || undefined}
      data-disabled={disabled || undefined}
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={unknown ? undefined : v}
      aria-valuetext={unknown ? 'brightness unknown' : undefined}
      aria-disabled={disabled || undefined}
      style={vars}
      onPointerDown={down}
      onKeyDown={key}
      onKeyUp={keyUp}
      onBlur={blur}
    >
      <div className="lt-sl-bar">
        <div className="lt-sl-fill" />
        <div className="lt-sl-head" data-zero={v === 0 || undefined}><i /></div>
      </div>
      {readout !== undefined && (held !== null || (readout && !unknown)) && (
        <span className="lt-sl-reads">
          <span className="lt-sl-read">{v}<small>%</small></span>
          <span className="lt-sl-in" aria-hidden><span className="lt-sl-read">{v}<small>%</small></span></span>
        </span>
      )}
    </div>
  )
}
