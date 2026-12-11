import { Component, type ErrorInfo, type ReactNode } from 'react'
import { copyText } from '../lib/clipboard'
import { isChunkError, reportCrash } from '../lib/crashLog'

// `compact` renders an inline card (keeps the surrounding shell/nav visible) —
// used for the per-route boundary. Default is the full-screen crash page used
// at the app root.
// `onBack` adds a Back button to the compact card: the one way out of a view
// that crashed while its shell (and so the nav) is the thing that broke.
type Props = { children: ReactNode; compact?: boolean; onBack?: () => void; backLabel?: string; label?: string }
type State = { hasError: boolean; message?: string }

// A phone cannot select text out of this card reliably, and a crash message
// that cannot leave the device cannot be reported. Writing the clipboard still
// works over plain http (copyText falls back to execCommand), unlike reading it.
function CopyMessage({ message }: { message?: string }) {
  return (
    <button
      type="button"
      onClick={(e) => {
        const btn = e.currentTarget
        void copyText(message || '').then((ok) => { btn.textContent = ok ? 'copied' : 'copy failed' })
      }}
      style={{ marginTop: '12px', padding: '8px 12px', minHeight: '38px', background: 'transparent', border: '1px solid rgba(255,95,114,0.35)', borderRadius: '6px', color: '#ffd3d9', fontSize: '11px', letterSpacing: '0.12em', textTransform: 'uppercase' }}
    >
      copy error
    </button>
  )
}

const BTN = { marginTop: '12px', padding: '8px 12px', minHeight: '38px', background: 'transparent', border: '1px solid rgba(255,95,114,0.35)', borderRadius: '6px', color: '#ffd3d9', fontSize: '11px', letterSpacing: '0.12em', textTransform: 'uppercase' } as const

function ReloadButton() {
  return <button type="button" onClick={() => window.location.reload()} style={BTN}>reload</button>
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false }

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || 'Unknown render error' }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[valkyrie] render crash${this.props.label ? ` in ${this.props.label}` : ''}`, error, info)
    reportCrash({
      kind: isChunkError(error) ? 'chunk' : 'render',
      message: error ? `${error.name}: ${error.message}` : 'Unknown render error',
      stack: error?.stack ?? null,
      componentStack: info?.componentStack ?? null,
      where: this.props.label ?? (this.props.compact ? 'page' : 'root'),
    })
  }

  render() {
    if (this.state.hasError) {
      // Compact: inline card so the shell/nav stay usable and navigating away
      // (which remounts this boundary via its key) recovers the app.
      if (this.props.compact) {
        return (
          <div style={{ margin: '24px auto', maxWidth: '840px', border: '1px solid rgba(255,95,114,0.35)', borderRadius: '12px', padding: '20px', background: 'rgba(20,10,16,0.92)', color: '#e6f1ff' }}>
            <div style={{ fontSize: '11px', letterSpacing: '0.28em', textTransform: 'uppercase', color: '#ff8b98' }}>{this.props.label ? `${this.props.label} crashed` : 'Page crashed'}</div>
            <p style={{ marginTop: '10px', color: '#b9c7d8' }}>{this.props.onBack ? 'This view hit a client-side error (sent to odin). Go back, or reload.' : 'This page hit a client-side error (sent to odin). Switch tabs and back, or reload.'}</p>
            <pre style={{ marginTop: '12px', whiteSpace: 'pre-wrap', color: '#ffd3d9' }}>{this.state.message}</pre>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              {this.props.onBack && (
                <button
                  type="button"
                  onClick={() => { this.setState({ hasError: false, message: undefined }); this.props.onBack?.() }}
                  style={{ marginTop: '12px', padding: '8px 12px', minHeight: '38px', background: 'rgba(255,95,114,0.12)', border: '1px solid rgba(255,95,114,0.55)', borderRadius: '6px', color: '#ffd3d9', fontSize: '11px', letterSpacing: '0.12em', textTransform: 'uppercase' }}
                >
                  {this.props.backLabel ?? 'Back'}
                </button>
              )}
              <ReloadButton />
              <CopyMessage message={this.state.message} />
            </div>
          </div>
        )
      }
      return (
        <div style={{ minHeight: '100vh', background: '#05070b', color: '#e6f1ff', padding: '32px', fontFamily: 'Inter, system-ui, sans-serif' }}>
          <div style={{ maxWidth: '840px', margin: '0 auto', border: '1px solid rgba(255,95,114,0.35)', borderRadius: '16px', padding: '24px', background: 'rgba(20,10,16,0.92)' }}>
            <div style={{ fontSize: '12px', letterSpacing: '0.28em', textTransform: 'uppercase', color: '#ff8b98' }}>Valkyrie Crash</div>
            <h1 style={{ marginTop: '12px', marginBottom: '12px', fontSize: '28px' }}>Frontend render failed</h1>
            <p style={{ color: '#b9c7d8' }}>The app hit a client-side error. It was sent to odin.</p>
            <pre style={{ marginTop: '16px', whiteSpace: 'pre-wrap', color: '#ffd3d9' }}>{this.state.message}</pre>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={() => { if (window.history.length > 1) { window.history.back(); window.setTimeout(() => window.location.reload(), 150) } else window.location.assign('/') }}
                style={BTN}
              >
                back
              </button>
              <ReloadButton />
              <CopyMessage message={this.state.message} />
            </div>
          </div>
        </div>
      )
    }

    return this.props.children
  }
}
