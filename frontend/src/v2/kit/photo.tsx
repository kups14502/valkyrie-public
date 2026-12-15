import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type SyntheticEvent } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, ExternalLink, X } from 'lucide-react'
import './photo.css'

// A picture shown full size over everything (a Raven thumbnail, a picture in a DM, a Markdown image open one). It is
// the file itself, never a smaller copy: Raven keeps every file as it was sent, and the thumbnail in the message is
// that same file drawn small. "Open original" opens it on its own.
//
// Zoom: on touch a pinch (zooms around the fingers) or a double tap (2.5x where it lands, again to come back); with a
// mouse the wheel (toward the pointer, a trackpad pinch too), a click or double click on the picture, and + - 0.
// Up to 5x, or more for a picture with more pixels than that. Zoomed in, one finger or the mouse drags it around.
// Out: the X in the top-right corner (clear of the notch and the home bar), a tap on the dark around the picture
// when it is not zoomed, Escape, and on touch a swipe down when it is not zoomed. A message with more than one
// picture: a left or right swipe, the arrow keys, or the side buttons move between them. In the desktop app it
// starts under the strip, so the window's own buttons stay where they are.
//
// iOS: the viewer takes every touch itself (touch-action: none, a touchmove that never scrolls, Safari's own
// gesture events stopped), the page under it does not scroll or bounce while it is open, and no event in it
// reaches the screen it was opened from, so nothing there pinches, swipes or scrolls with it.

export type Photo = { src: string; name: string }

/** how far down a finger must drag the picture to close it, in px; a fast flick needs less */
const DISMISS_PX = 90
const FLICK_PX = 30
const FLICK_SPEED = 0.6
/** how far sideways a swipe must go to move to the next picture */
const SWIPE_PX = 60
/** a press that moves less than this is a tap */
const TAP_SLOP = 10
/** a second tap this soon and this near the first is a double tap */
const DOUBLE_MS = 320
const DOUBLE_PX = 36
/** the zoom a double tap or a click goes to */
const STEP_ZOOM = 2.5
const MIN_MAX_ZOOM = 5

/** The pictures of one message, for the viewer: every [data-photo-src] in the message `el` sits in, in order. */
const GROUP = '[data-photo-group], .rv-msg, .fy-item, .vch-said, .vch-agent, .rv-q-reply, .rv-q-me'
function photosAround(el: Element, own: Photo): { items: Photo[]; start: number } {
  const box = el.closest(GROUP)
  const items: Photo[] = []
  for (const a of box ? box.querySelectorAll<HTMLElement>('[data-photo-src]') : []) {
    const src = a.dataset.photoSrc
    if (src && !items.some((p) => p.src === src)) items.push({ src, name: a.dataset.photoName ?? '' })
  }
  const start = items.findIndex((p) => p.src === own.src)
  return start < 0 ? { items: [own], start: 0 } : { items, start }
}

/** A plain click: no modifier, the main button. Anything else opens the link the browser's way (a tab). */
const plainClick = (e: ReactMouseEvent) => e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey

/**
 * A link to a picture that opens in the viewer, with every other picture of its message one swipe away. Ctrl or a
 * middle click still opens it in a tab.
 */
export function PhotoLink({ src, name, className, title, children, ...rest }: {
  src: string
  name: string
  className?: string
  title?: string
  children: ReactNode
} & Record<`data-${string}`, string | undefined>) {
  const [open, setOpen] = useState<{ items: Photo[]; start: number } | null>(null)
  return (
    <>
      <a
        {...rest}
        href={src}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        title={title}
        data-photo-src={src}
        data-photo-name={name}
        onClick={(e) => {
          if (!plainClick(e)) return
          e.preventDefault()
          setOpen(photosAround(e.currentTarget, { src, name }))
        }}
      >
        {children}
      </a>
      {open && <PhotoViewer items={open.items} start={open.start} onClose={() => setOpen(null)} />}
    </>
  )
}

type View = { s: number; tx: number; ty: number; dx: number; dy: number }
type Press = {
  id: number; x: number; y: number; t: number; touch: boolean
  /** began on the dark around the picture */
  back: boolean
  moved: boolean
  /** what the drag does, once it has moved */
  mode: 'none' | 'pan' | 'dismiss' | 'swipe'
  tx0: number; ty0: number
}
type Pinch = { d0: number; mx0: number; my0: number; s0: number; tx0: number; ty0: number }

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))

/** The viewer. Mount it while it is open; `onClose` unmounts it. One picture (`src`, `name`) or several (`items`). */
export function PhotoViewer(props: { onClose: () => void } & ({ src: string; name: string } | { items: Photo[]; start?: number })) {
  const items: Photo[] = 'items' in props ? props.items : [{ src: props.src, name: props.name }]
  const [index, setIndex] = useState(() => clamp('items' in props ? props.start ?? 0 : 0, 0, Math.max(0, items.length - 1)))
  const photo = items[index] ?? items[0]
  const many = items.length > 1

  const root = useRef<HTMLDivElement>(null)
  const img = useRef<HTMLImageElement>(null)
  const xBtn = useRef<HTMLButtonElement>(null)
  const close = useRef(props.onClose)
  useLayoutEffect(() => { close.current = props.onClose })
  const view = useRef<View>({ s: 1, tx: 0, ty: 0, dx: 0, dy: 0 })
  const press = useRef<Press | null>(null)
  const pinch = useRef<Pinch | null>(null)
  const pointers = useRef(new Map<number, { x: number; y: number }>())
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null)
  const closing = useRef(false)
  const [zoomed, setZoomed] = useState(false)
  const go = useRef<(step: number) => void>(() => {})

  // ---- the picture's place: where CSS lays it out (offset*, which ignore the transform), and the zoom on top ----
  const geo = () => {
    const el = img.current
    const r = root.current
    if (!el || !r) return null
    return { bx: el.offsetLeft + el.offsetWidth / 2, by: el.offsetTop + el.offsetHeight / 2, w: el.offsetWidth, h: el.offsetHeight, vw: r.clientWidth, vh: r.clientHeight }
  }
  const maxZoom = () => {
    const el = img.current
    if (!el || !el.offsetWidth || !el.naturalWidth) return MIN_MAX_ZOOM
    // a picture with more pixels than the screen shows: room to see each of them twice over
    return clamp((el.naturalWidth / el.offsetWidth) * 2, MIN_MAX_ZOOM, 12)
  }
  /**
   * keeps a zoomed picture in its place: on each side, while it is smaller than the screen it stays whole on it, and
   * once it is larger it covers it (no dark gap opens on a side it covers)
   */
  const fit = (v: View) => {
    const g = geo()
    if (!g || v.s <= 1.001) { v.s = 1; v.tx = 0; v.ty = 0; return }
    const axis = (t: number, b: number, size: number, screen: number) => {
      const half = (size * v.s) / 2
      const lo = Math.min(half, screen - half)
      const hi = Math.max(half, screen - half)
      return clamp(b + t, lo, hi) - b
    }
    v.tx = axis(v.tx, g.bx, g.w, g.vw)
    v.ty = axis(v.ty, g.by, g.h, g.vh)
  }
  const apply = (animate: boolean) => {
    const el = img.current
    const r = root.current
    if (!el || !r) return
    const v = view.current
    el.style.transition = animate ? '' : 'none'
    r.style.transition = animate ? '' : 'none'
    const x = v.tx + v.dx
    const y = v.ty + v.dy
    el.style.transform = v.s === 1 && !x && !y ? '' : `translate3d(${x}px, ${y}px, 0) scale(${v.s})`
    r.style.setProperty('--fade', String(Math.max(0, 1 - v.dy / 400)))
    const z = v.s > 1
    if ((r.dataset.zoomed === '1') !== z) {
      r.dataset.zoomed = z ? '1' : ''
      setZoomed(z)
    }
  }
  /** zoom to `s`, keeping the point under (cx, cy) (client px) where it is */
  const zoomAt = (cx: number, cy: number, s: number, animate: boolean) => {
    const g = geo()
    const r = root.current?.getBoundingClientRect()
    if (!g || !r) return
    const v = view.current
    const s2 = clamp(s, 1, maxZoom())
    const px = cx - r.left - (g.bx + v.tx)
    const py = cy - r.top - (g.by + v.ty)
    v.tx += px * (1 - s2 / v.s)
    v.ty += py * (1 - s2 / v.s)
    v.s = s2
    fit(v)
    apply(animate)
  }
  const center = () => {
    const r = root.current?.getBoundingClientRect()
    return r ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : { x: 0, y: 0 }
  }
  /** a double tap or a click: in to STEP_ZOOM where it landed, or back out */
  const toggleAt = (cx: number, cy: number) => {
    if (view.current.s > 1) zoomAt(cx, cy, 1, true)
    else zoomAt(cx, cy, Math.min(STEP_ZOOM, maxZoom()), true)
  }
  const reset = (animate: boolean) => {
    view.current = { s: 1, tx: 0, ty: 0, dx: 0, dy: 0 }
    apply(animate)
  }

  useLayoutEffect(() => {
    go.current = (step: number) => {
      const next = index + step
      if (next < 0 || next >= items.length) { view.current.dx = 0; apply(true); return }
      setIndex(next)
    }
  })
  // a new picture starts whole, not zoomed
  useLayoutEffect(() => {
    view.current = { s: 1, tx: 0, ty: 0, dx: 0, dy: 0 }
    press.current = null
    pinch.current = null
    lastTap.current = null
    apply(false)
    // the pictures either side, ready before a swipe gets there
    for (const p of [items[index - 1], items[index + 1]]) if (p) { const i = new Image(); i.src = p.src }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [index])

  useEffect(() => {
    const before = document.activeElement instanceof HTMLElement ? document.activeElement : null
    xBtn.current?.focus({ preventScroll: true })
    // capture, before every other key in the app: the viewer acts, nothing under it does
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return
      const k = e.key
      if (k === 'Escape') close.current()
      else if (k === 'ArrowRight' && many) go.current(1)
      else if (k === 'ArrowLeft' && many) go.current(-1)
      else if (k === '+' || k === '=') { const c = center(); zoomAt(c.x, c.y, view.current.s * 1.5, true) }
      else if (k === '-' || k === '_') { const c = center(); zoomAt(c.x, c.y, view.current.s / 1.5, true) }
      else if (k === '0') reset(true)
      else return
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    window.addEventListener('keydown', onKey, true)

    const r = root.current
    // the wheel zooms toward the pointer (a trackpad pinch comes as a wheel with ctrl); never the page or the
    // desktop app's own zoom. Native and not passive, so it can say no.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if ((e.target as Element).closest?.('.vk-photo-ui')) return
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1
      const dy = clamp(e.deltaY * unit, -200, 200)
      zoomAt(e.clientX, e.clientY, view.current.s * Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.002)), false)
    }
    // iOS: no scroll, bounce or page zoom from a touch in the viewer
    const noScroll = (e: TouchEvent) => { if (e.cancelable) e.preventDefault() }
    const noGesture = (e: Event) => e.preventDefault()
    r?.addEventListener('wheel', onWheel, { passive: false })
    r?.addEventListener('touchmove', noScroll, { passive: false })
    document.addEventListener('gesturestart', noGesture, { passive: false } as AddEventListenerOptions)
    document.addEventListener('gesturechange', noGesture, { passive: false } as AddEventListenerOptions)
    // the page under it holds still
    const html = document.documentElement
    const was = { overflow: html.style.overflow, overscroll: html.style.overscrollBehavior }
    html.style.overflow = 'hidden'
    html.style.overscrollBehavior = 'none'
    return () => {
      window.removeEventListener('keydown', onKey, true)
      r?.removeEventListener('wheel', onWheel)
      r?.removeEventListener('touchmove', noScroll)
      document.removeEventListener('gesturestart', noGesture)
      document.removeEventListener('gesturechange', noGesture)
      html.style.overflow = was.overflow
      html.style.overscrollBehavior = was.overscroll
      if (before?.isConnected) before.focus({ preventScroll: true })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ------------------------------------------------------------------ touch and mouse ----

  const startPinch = () => {
    const [a, b] = [...pointers.current.values()]
    const v = view.current
    v.dx = 0
    v.dy = 0
    pinch.current = { d0: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), mx0: (a.x + b.x) / 2, my0: (a.y + b.y) / 2, s0: v.s, tx0: v.tx, ty0: v.ty }
    if (press.current) press.current.moved = true
  }

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (closing.current) return
    const t = e.target as Element
    // the buttons and the link work as buttons: no drag, no zoom
    if (t.closest('.vk-photo-ui')) { press.current = null; return }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    root.current?.setPointerCapture?.(e.pointerId)
    if (pointers.current.size === 2) { startPinch(); return }
    if (pointers.current.size > 2) return
    const v = view.current
    press.current = {
      id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, touch: e.pointerType !== 'mouse',
      back: !t.closest('.vk-photo-img'), moved: false, mode: 'none', tx0: v.tx, ty0: v.ty,
    }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (!pointers.current.has(e.pointerId)) return
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    const v = view.current
    const pz = pinch.current
    if (pz && pointers.current.size >= 2) {
      const [a, b] = [...pointers.current.values()]
      const d = Math.hypot(a.x - b.x, a.y - b.y)
      const mx = (a.x + b.x) / 2
      const my = (a.y + b.y) / 2
      // zoom around where the fingers began, then follow them as they move
      v.s = pz.s0
      v.tx = pz.tx0
      v.ty = pz.ty0
      const g = geo()
      const r = root.current?.getBoundingClientRect()
      if (!g || !r) return
      const s2 = clamp(pz.s0 * (d / pz.d0), 1, maxZoom())
      v.tx += (pz.mx0 - r.left - (g.bx + pz.tx0)) * (1 - s2 / pz.s0) + (mx - pz.mx0)
      v.ty += (pz.my0 - r.top - (g.by + pz.ty0)) * (1 - s2 / pz.s0) + (my - pz.my0)
      v.s = s2
      fit(v)
      apply(false)
      return
    }
    const p = press.current
    if (!p || p.id !== e.pointerId) return
    const dx = e.clientX - p.x
    const dy = e.clientY - p.y
    if (!p.moved && Math.hypot(dx, dy) > TAP_SLOP) {
      p.moved = true
      if (v.s > 1) p.mode = 'pan'
      else if (p.touch) p.mode = many && Math.abs(dx) > Math.abs(dy) ? 'swipe' : 'dismiss'
    }
    if (p.mode === 'pan') {
      v.tx = p.tx0 + dx
      v.ty = p.ty0 + dy
      fit(v)
      apply(false)
    } else if (p.mode === 'swipe') {
      // at either end it gives a little, then holds
      const end = (dx > 0 && index === 0) || (dx < 0 && index === items.length - 1)
      v.dx = end ? dx / 4 : dx
      apply(false)
    } else if (p.mode === 'dismiss') {
      v.dy = Math.max(0, dy)
      apply(false)
    }
  }

  const finishPinch = () => {
    pinch.current = null
    const v = view.current
    if (v.s < 1.02) reset(true)
    else { fit(v); apply(true) }
    // a finger still down carries on as a drag, never a tap
    const [left] = [...pointers.current.entries()]
    if (left) {
      const [id, at] = left
      press.current = { id, x: at.x, y: at.y, t: 0, touch: true, back: false, moved: true, mode: v.s > 1 ? 'pan' : 'none', tx0: v.tx, ty0: v.ty }
    }
  }

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (!pointers.current.delete(e.pointerId)) return
    if (pinch.current) { if (pointers.current.size < 2) finishPinch(); return }
    const p = press.current
    if (!p || p.id !== e.pointerId) return
    const v = view.current
    if (p.mode === 'dismiss') {
      const dy = Math.max(0, e.clientY - p.y)
      const speed = dy / Math.max(1, e.timeStamp - p.t)
      if (dy >= DISMISS_PX || (dy >= FLICK_PX && speed >= FLICK_SPEED)) {
        closing.current = true
        if (document.documentElement.dataset.motion === 'reduced') { close.current(); return }
        v.dy = Math.max(dy, window.innerHeight)
        apply(true)
        window.setTimeout(() => close.current(), 160)
        return
      }
      v.dy = 0
      apply(true)
    } else if (p.mode === 'swipe') {
      const dx = e.clientX - p.x
      if (dx <= -SWIPE_PX) go.current(1)
      else if (dx >= SWIPE_PX) go.current(-1)
      else { v.dx = 0; apply(true) }
    } else if (!p.moved && p.touch) {
      // a double tap zooms; a single one waits to see whether it is one
      const last = lastTap.current
      if (last && e.timeStamp - last.t < DOUBLE_MS && Math.hypot(e.clientX - last.x, e.clientY - last.y) < DOUBLE_PX) {
        lastTap.current = null
        p.moved = true // its click closes nothing
        toggleAt(e.clientX, e.clientY)
      } else {
        lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY }
      }
    }
  }

  const onPointerCancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation()
    pointers.current.delete(e.pointerId)
    if (pinch.current) { if (pointers.current.size < 2) finishPinch(); return }
    if (press.current?.id !== e.pointerId) return
    press.current = null
    const v = view.current
    v.dx = 0
    v.dy = 0
    fit(v)
    apply(true)
  }

  // A tap on the dark closes it while it is not zoomed; a tap on the picture, or a drag, does not. With a mouse a
  // click on the picture zooms in where it lands and the next one zooms back out (the second click of a double click
  // does nothing more, so a double click is one step too). Judged by where the press began: a press is captured by
  // the viewer, so its click lands on the viewer itself. On click, not pointerup, so the tap's own click never lands
  // on whatever is under the viewer once it is gone.
  const onClick = (e: ReactMouseEvent) => {
    e.stopPropagation()
    const p = press.current
    press.current = null
    if (closing.current) return
    if ((e.target as Element).closest('.vk-photo-ui')) return
    const back = p ? p.back : !(e.target as Element).closest('.vk-photo-img')
    if (p?.moved) return
    if (back) {
      if (view.current.s === 1) close.current()
      return
    }
    if (p && !p.touch && e.detail <= 1) toggleAt(e.clientX, e.clientY)
  }

  // nothing in the viewer reaches the thread row it was opened from (React passes a portal's events up its tree)
  const stop = (e: SyntheticEvent) => e.stopPropagation()

  return createPortal(
    <div
      ref={root}
      className="vk-photo"
      role="dialog"
      aria-modal="true"
      aria-label={photo?.name || 'Picture'}
      data-zoomed={zoomed ? '1' : ''}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClick={onClick}
      onDoubleClick={stop}
      onContextMenu={stop}
      onTouchStart={stop}
      onTouchMove={stop}
      onTouchEnd={stop}
    >
      <img key={photo?.src} ref={img} className="vk-photo-img" src={photo?.src} alt={photo?.name ?? ''} draggable={false} />
      {many && (
        <>
          <span className="vk-photo-count vk-photo-ui" aria-live="polite">{index + 1} / {items.length}</span>
          <button type="button" className="vk-photo-nav vk-photo-prev vk-photo-ui" aria-label="Previous picture" title="Previous (←)" disabled={index === 0}
            onClick={(e) => { e.stopPropagation(); go.current(-1) }}>
            <ChevronLeft size={26} strokeWidth={1.8} aria-hidden />
          </button>
          <button type="button" className="vk-photo-nav vk-photo-next vk-photo-ui" aria-label="Next picture" title="Next (→)" disabled={index === items.length - 1}
            onClick={(e) => { e.stopPropagation(); go.current(1) }}>
            <ChevronRight size={26} strokeWidth={1.8} aria-hidden />
          </button>
        </>
      )}
      <a
        className="vk-photo-open vk-photo-ui"
        href={photo?.src}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Open original"
        title={zoomed ? 'Open original (0 to zoom out)' : 'Open original'}
        onClick={(e) => e.stopPropagation()}
      >
        <ExternalLink size={19} strokeWidth={1.8} aria-hidden />
      </a>
      <button
        ref={xBtn}
        type="button"
        className="vk-photo-x vk-photo-ui"
        aria-label="Close"
        title="Close (Esc)"
        onClick={(e) => { e.stopPropagation(); if (!closing.current) close.current() }}
      >
        <X size={22} strokeWidth={1.8} aria-hidden />
      </button>
    </div>,
    document.body,
  )
}
