// navigator.clipboard is missing over plain http (the tailnet) and inside some
// webviews, and the iOS home-screen app can refuse it, so fall back to the old
// selection trick rather than silently doing nothing.
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText && window.isSecureContext !== false) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch { /* fall through to the textarea path */ }
  return legacyCopy(text)
}

// A hidden textarea, selected, and execCommand('copy'). iOS Safari selects a
// textarea's text only through setSelectionRange, and only while it is
// readonly does it keep the keyboard down; 16 px keeps it from zooming. The
// focus and any selection he had are put back afterwards.
function legacyCopy(text: string): boolean {
  const active = document.activeElement as HTMLElement | null
  const sel = document.getSelection()
  const ranges = sel ? Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i).cloneRange()) : []
  const ta = document.createElement('textarea')
  try {
    ta.value = text
    ta.setAttribute('readonly', '')
    ta.setAttribute('aria-hidden', 'true')
    Object.assign(ta.style, { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', padding: '0', border: '0', opacity: '0', fontSize: '16px', pointerEvents: 'none' })
    document.body.appendChild(ta)
    ta.focus({ preventScroll: true })
    ta.select()
    ta.setSelectionRange(0, text.length)
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    ta.remove()
    if (sel) {
      sel.removeAllRanges()
      for (const r of ranges) sel.addRange(r)
    }
    if (active && active !== document.body && typeof active.focus === 'function') active.focus({ preventScroll: true })
  }
}

// Reading is the half that has no fallback. navigator.clipboard only exists in
// a secure context, and on the tailnet this app is served over plain http, so
// on the phone and in the headset there is no clipboard object at all and
// execCommand has no read counterpart. Callers get null and have to put a field
// on screen instead, where the OS paste menu can do it (see PasteSheet).
export async function readText(): Promise<string | null> {
  try {
    if (!navigator.clipboard?.readText) return null
    const t = await navigator.clipboard.readText()
    return t || null
  } catch {
    // Denied, or a webview that answers with a rejected promise.
    return null
  }
}
