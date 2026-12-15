import { Markdown, safeHref } from '../../components/Markdown'
import type { DraftCard, DraftPart } from '../../lib/ravenApi'
import './draftbox.css'

// A draft in something Raven tells Brendon (backend lib/raven/draftBox.ts), as a card of its own: what it is, the
// header rows (To, Cc, From, Subject, Status), the body with its paragraphs, then the sign-off and his signature the
// way the send path adds them, so he reads what the recipient gets. Raven's own words stay outside the card. Used by
// the For you DM and the Needs you rows; the same card goes in his work mail as HTML.

export function DraftBox({ d }: { d: DraftCard }) {
  const what = d.heads.find((h) => h.label === 'What')?.value
  const rows = d.heads.filter((h) => h.label !== 'What')
  return (
    <section className="dbx" aria-label={what ? `Draft: ${what}` : 'Draft'}>
      <header className="dbx-top">
        <b className="dbx-tag">Draft</b>
        {what && <span className="dbx-what">{what}</span>}
      </header>
      {rows.length > 0 && (
        <dl className="dbx-heads">
          {rows.map((h) => (
            <div key={h.label} className="dbx-h" data-k={h.label.toLowerCase()}>
              <dt>{h.label}</dt>
              <dd>{h.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="dbx-body">
        {d.paras.length ? d.paras.map((p, i) => <p key={i}>{p}</p>) : <p className="dbx-dim">(no body)</p>}
        {d.closing && <p className="dbx-close">{d.closing}</p>}
        {d.signature && d.signature.length > 0 && (
          <div className="dbx-sig" data-closed={!d.closing || undefined}>
            {d.signature.map((l, i) => {
              const href = l.href ? (/^mailto:/i.test(l.href) ? l.href : safeHref(l.href)) : null
              const text = l.bold ? <b>{l.text}</b> : l.text
              return (
                <div key={i} className="dbx-sl" data-gap={l.gap || undefined}>
                  {href ? <a href={href} target="_blank" rel="noopener noreferrer">{text}</a> : text}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}

/** Raven's words (markdown) and the draft cards, in order. */
export function DraftParts({ parts, className }: { parts: DraftPart[]; className?: string }) {
  return (
    <div className={['dbx-parts', className].filter(Boolean).join(' ')}>
      {parts.map((p, i) => (p.kind === 'draft' ? <DraftBox key={i} d={p.draft} /> : <Markdown key={i} className="rv-md" tap>{p.text}</Markdown>))}
    </div>
  )
}
