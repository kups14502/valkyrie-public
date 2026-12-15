import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy, X } from 'lucide-react'
import { copyText } from '../lib/clipboard'
import './copy.css'

// The small copy buttons on Raven's lines (a whole line, a code block, a quote) and the tap-to-copy inline
// code inside them. A button turns into a check with "Copied" for 1.5 s; on a screen with a mouse it shows on
// hover and on keyboard focus, on a touch screen it is always there (copy.css). An email address or a phone number
// in Raven's words copies itself on a tap too (TapCopy).

type State = 'idle' | 'ok' | 'fail'
const HOLD_MS = 1500

/** Copies `text()` (made on the tap, not on every render) and reports the outcome for HOLD_MS. */
function useCopied(): [State, (text: string) => Promise<void>] {
  const [state, setState] = useState<State>('idle')
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const run = async (text: string) => {
    const ok = await copyText(text)
    setState(ok ? 'ok' : 'fail')
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setState('idle'), HOLD_MS)
  }
  return [state, run]
}

export function CopyButton({ text, label, className }: { text: () => string; label: string; className?: string }) {
  const [state, run] = useCopied()
  return (
    <button
      type="button"
      className={`cp-btn${className ? ` ${className}` : ''}`}
      data-state={state}
      aria-label={state === 'ok' ? 'Copied' : state === 'fail' ? 'Could not copy' : label}
      title={label}
      // a click keeps the focus (the composer's caret) and any selection where they were
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => { e.stopPropagation(); void run(text()) }}
    >
      {state === 'ok' ? <Check size={14} strokeWidth={2} aria-hidden /> : state === 'fail' ? <X size={14} strokeWidth={2} aria-hidden /> : <Copy size={14} strokeWidth={1.7} aria-hidden />}
      {state === 'ok' && <span className="cp-word" aria-hidden>Copied</span>}
    </button>
  )
}

/**
 * Inline code that copies itself on a tap or a click, with "Copied" over it for a moment. Not inside a link (the
 * link wins), and not when the tap ends a selection made by hand. Not focusable: Chrome starts no drag selection on
 * a focusable element, and the keyboard has the line's own copy button. iOS sends the tap to a plain element only
 * with cursor: pointer on it (copy.css).
 */
export function TapCode({ className, children }: { className?: string; children: ReactNode }) {
  return <TapCopy as="code" className={`cp-code${className ? ` ${className}` : ''}`}>{children}</TapCopy>
}

/**
 * Text that copies itself on a tap, the way inline code does: an email address or a phone number in Raven's
 * words (components/Markdown.tsx). `text` is what lands on the clipboard (the address alone, never the ** around
 * it or the period after it); without it, what the element shows.
 */
export function TapCopy({ as: Tag = 'span', text, className, children }: {
  as?: 'span' | 'code'
  text?: string
  className?: string
  children: ReactNode
}) {
  const [state, run] = useCopied()
  const go = (el: HTMLElement) => {
    if (el.parentElement?.closest('a')) return
    const sel = window.getSelection()
    if (sel && !sel.isCollapsed && sel.containsNode(el, true)) return
    void run(text ?? el.textContent ?? '')
  }
  return (
    <Tag
      className={className ?? 'cp-tap'}
      data-state={state}
      data-copy={text}
      title="Copy"
      onClick={(e) => { e.stopPropagation(); e.preventDefault(); go(e.currentTarget) }}
    >{children}</Tag>
  )
}
