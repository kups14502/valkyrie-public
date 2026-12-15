import { memo, useCallback, useLayoutEffect, useRef, useState, type Ref } from 'react'
import { Bar, Press } from '../kit/ui'
import { chatgptStateWords, onAccount, resetET, resetWhen, useSwitchStatus, useTick, useUsage, type ChatGPTVM } from '../kit/data'
import { useShell } from '../kit/shell'
import './ravenusage.css'

// The Raven header's usage strip (Messages.tsx): the account thor's terminals are on now, its 5-hour and week windows
// as a number and a thin bar each, and when each resets. It reads exactly what AI > Usage's "thor is on" card reads
// (useUsage every 30 s, useSwitchStatus every 15 s, the same cached queries), so when the switcher moves thor to
// another account the strip follows, and nothing new is asked of odin or the accounts. A press opens AI > Usage.
//
// It sits in the header row right after the status (the buttons stay at the row's right end), taking what the row has left after its buttons and the
// status's first word: with less room it drops the resets, then the bars, down to the account and the two numbers.
// When even that does not fit (a phone, whose row also carries Needs you), it takes its own line under the row
// instead, so nothing is cut. A hidden ruler inside it holds every part at its natural width for that choice.
//
// The ChatGPT subscription (the Codex sign-in) rides along only when there is room for it on top of the full strip:
// fit "xl" shows its plan and both windows' numbers and bars, fit "xs" (less room) "GPT" and the two numbers, 5h then week, as the Claude part reads. Its
// resets, in New York time, are always in the title. It is never the account the strip follows.

type Fit = 'xl' | 'xs' | 'full' | 'mid' | 'tight'
/** the fit, and "own" when the strip has its own line under the header row */
type Place = `${Fit}` | `${Fit} own`

/** the status keeps at least this much beside the strip (its first word, "relaying") */
const STATUS_MIN = 64

const high = (v: number | null) => v != null && v >= 85

/** "3:10 PM" (":00" dropped: "3 AM"), with the date in front when it is not today: "Dec 5 3 AM"; null when unknown or past */
function resetAt(iso: string | null, now: number): string | null {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t) || t <= now) return null
  const at = new Date(t)
  const time = at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(':00 ', ' ')
  if (at.toDateString() === new Date(now).toDateString()) return time
  return `${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`
}

const isStatus = (c: Element) => c.classList.contains('rv-status')
const px = (e: Element | null | undefined) => (e ? e.getBoundingClientRect().width : 0)
const gapOf = (e: Element | null | undefined) => (e ? parseFloat(getComputedStyle(e).columnGap) || 0 : 0)

/** Where the strip goes: the richest fit that leaves the status its first word in the row, else its own line. */
function place(el: HTMLElement, ruler: HTMLElement): Place | null {
  const head = el.parentElement
  if (!head || head.clientWidth <= 0) return null
  const cs = getComputedStyle(head)
  const inner = head.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0)
  // the row's room with the strip in it: less the other items (the status only its first word) and the gaps
  let row = inner
  let n = 0
  for (const c of Array.from(head.children) as HTMLElement[]) {
    // the phone's visually hidden heading takes no room
    if (getComputedStyle(c).position === 'absolute') continue
    n++
    if (c === el) continue
    row -= isStatus(c) ? STATUS_MIN : px(c)
  }
  row -= gapOf(head) * Math.max(0, n - 1)

  const wins = Array.from(ruler.querySelectorAll('[data-r="w"]'))
  const g = gapOf(wins[0])
  const bar = px(ruler.querySelector('[data-r="bar"]'))
  const es = getComputedStyle(el)
  const pad = (parseFloat(es.paddingLeft) || 0) + (parseFloat(es.paddingRight) || 0)
  const base = pad + px(ruler.querySelector('[data-r="acct"]')) + gapOf(el) * wins.length
  const sum = (f: (w: Element) => number) => wins.reduce((s, w) => s + f(w), 0)
  const part = (w: Element, r: string) => px(w.querySelector(`[data-r="${r}"]`))
  const at = (w: Element) => (w.querySelector('[data-r="at"]') ? g + part(w, 'at') : 0)
  const gpt = ruler.querySelector('[data-r="gpt"]')
  const gpts = ruler.querySelector('[data-r="gpts"]')
  const need: Record<Fit, number> = {
    xl: 0,
    xs: 0,
    full: base + sum((w) => part(w, 'kl') + g + part(w, 'b') + g + bar + at(w)),
    mid: base + sum((w) => part(w, 'kl') + g + part(w, 'b') + g + bar),
    tight: base + sum((w) => part(w, 'ks') + g + part(w, 'b')),
  }
  // ChatGPT beside the full strip, only when it is there to show
  need.xl = gpt ? need.full + gapOf(el) + px(gpt) : Infinity
  need.xs = gpts ? need.full + gapOf(el) + px(gpts) : Infinity
  // a pixel of slack for rounding
  const pick = (space: number): Fit | null => (['xl', 'xs', 'full', 'mid', 'tight'] as const).find((f) => space + 1 >= need[f]) ?? null
  const inRow = pick(row)
  if (inRow) return inRow
  return `${pick(inner) ?? 'tight'} own`
}

function Win({ k, short, value, ticks, reset }: { k: string; short: string; value: number | null; ticks: number; reset: string | null }) {
  const hot = high(value)
  return (
    <span className="rv-use-w" data-high={hot || undefined}>
      <span className="rv-use-k"><span className="rv-use-long">{k}</span><span className="rv-use-short">{short}</span></span>
      <b>{value ?? '--'}<small>%</small></b>
      <Bar className="rv-use-bar" value={value} ticks={ticks} tone={hot ? 'acc2' : 'fg'} />
      {reset && <span className="rv-use-at">{reset}</span>}
    </span>
  )
}

/** ChatGPT's part: its name, then its windows (number and bar; the week only on a plan with no 5-hour window), or why
 *  there are none. Short: "GPT", the numbers. */
function Gpt({ c, r, short }: { c: ChatGPTVM; r?: boolean; short?: boolean }) {
  const words = chatgptStateWords(c)
  const numbers = c.state === 'ok' || c.state === 'stale'
  if (short) {
    return (
      <span className="rv-use-gpt" data-r={r ? 'gpts' : undefined} data-short="" data-old={c.state === 'stale' || undefined}>
        <span className="rv-use-acct">GPT</span>
        {numbers ? (
          <>
            {!c.noFive && <span className="rv-use-w" data-high={high(c.five) || undefined}><b>{c.five ?? '--'}<small>%</small></b></span>}
            <span className="rv-use-w" data-high={high(c.week) || undefined}><b>{c.week ?? '--'}<small>%</small></b></span>
          </>
        ) : <span className="rv-use-at">{words?.toLowerCase()}</span>}
      </span>
    )
  }
  return (
    <span className="rv-use-gpt" data-r={r ? 'gpt' : undefined} data-old={c.state === 'stale' || undefined}>
      <span className="rv-use-acct">{c.name}</span>
      {numbers ? (
        <>
          {!c.noFive && <Win k="5h" short="5h" value={c.five} ticks={5} reset={null} />}
          <Win k="week" short="wk" value={c.week} ticks={7} reset={null} />
          {c.state === 'stale' && <span className="rv-use-at">stale</span>}
        </>
      ) : <span className="rv-use-at">{words}</span>}
    </span>
  )
}

/** The words for ChatGPT in the title: each window with its reset in New York time, or why there are no numbers. */
function gptTitle(c: ChatGPTVM, now: number): string {
  const words = chatgptStateWords(c)
  if (c.state !== 'ok' && c.state !== 'stale') return `${c.name}: ${c.note ?? words}`
  const f = resetET(c.fiveResetsAt, now)
  const w = resetET(c.weekResetsAt, now)
  return `${c.name}: ${c.noFive ? '' : `5 hours ${c.five ?? '--'}%${f ? `, resets ${f}` : ''}; `}week ${c.week ?? '--'}%${w ? `, resets ${w}` : ''}${c.state === 'stale' ? ` (${c.note ?? 'stale'})` : ''}`
}

/** The same parts, unstyled for layout, so place() can read every one at its natural width whatever the fit shows. */
function Ruler({ who, wins, gpt, ref }: { who: string; wins: { k: string; short: string; value: number | null; reset: string | null }[]; gpt: ChatGPTVM | null; ref: Ref<HTMLSpanElement> }) {
  return (
    // a 0 x 0 clip around it: the parts keep their widths, and nothing past the strip's edge can scroll the page
    <span className="rv-use-clip" aria-hidden>
      <span className="rv-use-ruler" ref={ref}>
        <span className="rv-use-acct" data-r="acct">{who}</span>
        <span className="rv-use-bar vl-bar" data-r="bar" />
        {wins.map((w) => (
          <span key={w.k} className="rv-use-w" data-r="w">
            <span className="rv-use-k" data-r="kl">{w.k}</span>
            <span className="rv-use-k" data-r="ks">{w.short}</span>
            <b data-r="b">{w.value ?? '--'}<small>%</small></b>
            {w.reset && <span className="rv-use-at" data-r="at">{w.reset}</span>}
          </span>
        ))}
        {gpt && <Gpt c={gpt} r />}
        {gpt && <Gpt c={gpt} r short />}
      </span>
    </span>
  )
}

export const RavenUsage = memo(function RavenUsage() {
  const { go } = useShell()
  const usage = useUsage()
  const sw = useSwitchStatus()
  const now = useTick(30_000)
  const ref = useRef<HTMLButtonElement>(null)
  const rulerRef = useRef<HTMLSpanElement>(null)
  const [at, setAt] = useState<Place>('full')
  const u = usage.data
  const shown = !!u

  const read = useCallback(() => {
    const el = ref.current
    const ruler = rulerRef.current
    if (!el || !ruler) return
    const p = place(el, ruler)
    if (p) setAt(p)
  }, [])
  // new numbers, a new account or a reset passing change the widths
  useLayoutEffect(read)
  useLayoutEffect(() => {
    const head = ref.current?.parentElement
    if (!head) return
    // the header (the window) and its buttons (the panel button's counts) change the room, and so does a button
    // coming or going (Stop while Raven works, Needs you when the column is hidden, the panel button once loaded)
    const ro = new ResizeObserver(() => read())
    const watch = () => {
      ro.disconnect()
      ro.observe(head)
      for (const c of Array.from(head.children)) if (c !== ref.current && !isStatus(c)) ro.observe(c)
    }
    const mo = new MutationObserver(() => { watch(); read() })
    mo.observe(head, { childList: true })
    watch()
    // a late webfont changes every width
    void document.fonts?.ready.then(() => read())
    return () => { ro.disconnect(); mo.disconnect() }
  }, [shown, read])

  if (!u) return null
  // the account thor runs on now, as on the card; the hottest account only when the switcher has not taken thor over
  const on = onAccount(u, sw.data, 'thor')
  const who = on.label ?? 'no live account'
  const five = resetWhen(on.fiveResetsAt, now)
  const week = resetWhen(on.weekResetsAt, now)
  const gpt = u.chatgpt ?? null
  const wins = [
    { k: '5h', short: '5h', value: on.five, ticks: 5, reset: resetAt(on.fiveResetsAt, now) },
    { k: 'week', short: 'wk', value: on.week, ticks: 7, reset: resetAt(on.weekResetsAt, now) },
  ]
  const title = [
    on.source === 'host' ? `thor is on ${who}` : `Busiest account: ${who}${on.note ? ` (${on.note})` : ''}`,
    `5 hours ${on.five ?? '--'}%${five ? `, resets ${five}` : ''}`,
    `Week ${on.week ?? '--'}%${week ? `, resets ${week}` : ''}`,
    gpt ? gptTitle(gpt, now) : '',
    usage.failed ? 'Usage is not answering: these are the last numbers read' : '',
    'Open AI > Usage',
  ].filter(Boolean).join('\n')
  const [fit, own] = at.split(' ')
  return (
    <Press
      ref={ref}
      className="rv-use"
      data-fit={fit}
      data-own={own ? '' : undefined}
      data-old={usage.failed || undefined}
      title={title}
      aria-label={`AI usage, ${who}: 5 hours ${on.five ?? 'unknown'}%, week ${on.week ?? 'unknown'}%.${gpt && (fit === 'xl' || fit === 'xs') ? ` ${gptTitle(gpt, now)}.` : ''} Open Usage`}
      onPress={() => go('ai', 'usage')}
    >
      <span className="rv-use-acct">{who}</span>
      {wins.map((w) => <Win key={w.k} {...w} />)}
      {gpt && (fit === 'xl' || fit === 'xs') && <Gpt c={gpt} short={fit === 'xs'} />}
      <Ruler ref={rulerRef} who={who} wins={wins} gpt={gpt} />
    </Press>
  )
})
