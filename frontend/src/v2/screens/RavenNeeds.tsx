import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronRight, Mail } from 'lucide-react'
import { Press, toast } from '../kit/ui'
import { DraftParts } from '../kit/DraftBox'
import { ago, useTick } from '../kit/data'
import { NEEDS_KEY, refreshRavenUnread } from '../kit/ravenStore'
import { apiErrorText } from '../../lib/api'
import { needDone, needReopen, type Need, type NeedsPage } from '../../lib/ravenApi'
import { dueLabel, dueState } from '../../lib/taskDue'
import './ravenneeds.css'

// Needs you (backend lib/raven/needs.ts): what waits on Brendon, beside Raven's thread. The Raven tab docks it at the
// top of its right column on a wide screen and opens it as a sheet from the header's "Needs you" button on a phone
// (Messages.tsx). Each row: one plain line, then its area, how long it has waited and when it is due (New York time,
// red when overdue). A tap opens what it is about (a message or a proposal card in the thread, a page of the app, a
// link); the tickets row of a work area lists its tickets instead. The check marks it done and it leaves the list;
// Done shows the last 7 days, where the check puts one back. Order and rows come from the backend as they are.

/** "due Today, 3:00 PM ET", "was due Yesterday" (overdue), "due Fri" */
function dueText(due: string, now: number): string {
  const label = `${dueLabel(due, now)}${due.length > 10 ? ' ET' : ''}`
  return dueState(due, now) === 'overdue' ? `was due ${label}` : `due ${label}`
}

/** The row's look for its due: overdue (red), today, or none. */
const dueTone = (n: Need, now: number): 'overdue' | 'today' | undefined => {
  if (!n.due) return undefined
  const s = dueState(n.due, now)
  return s === 'overdue' || s === 'today' ? s : undefined
}

export function NeedsList({ page, failed, onOpen, headId }: {
  page: NeedsPage | undefined
  failed: boolean
  /** an app path (/m/...) to go to; links open on their own */
  onOpen: (path: string) => void
  /** the heading's id, for the sheet's aria-labelledby */
  headId?: string
}) {
  const now = useTick(60_000)
  const [showDone, setShowDone] = useState(false)
  const items = page?.items ?? []
  const done = page?.done ?? []
  return (
    <div className="nd">
      <div className="nd-head">
        <h3 id={headId}>Needs you{items.length > 0 && <span className="nd-count">{items.length}</span>}</h3>
        {done.length > 0 && (
          <Press className="nd-toggle" aria-expanded={showDone} onPress={() => setShowDone((v) => !v)}>
            {showDone ? 'Hide done' : `Done (${done.length})`}
          </Press>
        )}
      </div>
      {failed && !page && <p className="rv-quiet">Needs you did not load. It tries again in a minute.</p>}
      {!page && !failed && <p className="rv-quiet">Reading</p>}
      {page && !items.length && <p className="rv-quiet nd-empty">Nothing waits on you.</p>}
      {items.length > 0 && (
        <ul className="nd-list" aria-label="Waiting on you">
          {items.map((n) => <NeedRow key={n.key} n={n} now={now} onOpen={onOpen} />)}
        </ul>
      )}
      {showDone && done.length > 0 && (
        <ul className="nd-list nd-done" aria-label="Done in the last 7 days">
          {done.map((n) => <NeedRow key={`done-${n.key}`} n={n} now={now} onOpen={onOpen} done />)}
        </ul>
      )}
    </div>
  )
}

function NeedRow({ n, now, onOpen, done = false }: { n: Need; now: number; onOpen: (path: string) => void; done?: boolean }) {
  const qc = useQueryClient()
  const [open, setOpen] = useState(false)
  const [showDraft, setShowDraft] = useState(false)
  const hasDraft = !!n.parts?.some((p) => p.kind === 'draft')
  const tone = done ? undefined : dueTone(n, now)
  const check = useMutation({
    mutationFn: () => (done ? needReopen(n.key) : needDone(n.key)),
    // off the list at once; the read after it puts the true order back
    onMutate: async () => {
      await qc.cancelQueries({ queryKey: NEEDS_KEY })
      const before = qc.getQueryData<NeedsPage>(NEEDS_KEY)
      if (before) {
        const at = new Date().toISOString()
        qc.setQueryData<NeedsPage>(NEEDS_KEY, done
          ? { items: [...before.items, { ...n, doneAt: undefined, doneBy: undefined }], done: before.done.filter((x) => x.key !== n.key), count: before.count + 1 }
          : { items: before.items.filter((x) => x.key !== n.key), done: [{ ...n, doneAt: at, doneBy: 'brendon' }, ...before.done], count: Math.max(0, before.count - 1) })
      }
      return { before }
    },
    onError: (e, _v, ctx) => {
      if (ctx?.before) qc.setQueryData(NEEDS_KEY, ctx.before)
      toast(apiErrorText(e, done ? 'Could not put it back' : 'Could not mark it done'), { ms: 4000 })
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: NEEDS_KEY })
      refreshRavenUnread(qc)
    },
  })

  const meta: { text: string; due?: boolean }[] = [{ text: n.areaLabel }]
  if (done && n.doneAt) meta.push({ text: `done ${ago(Date.parse(n.doneAt), now)} ago` })
  else if (n.at && Number.isFinite(Date.parse(n.at))) meta.push({ text: `${ago(Date.parse(n.at), now)} ago` })
  if (n.due && !done) meta.push({ text: dueText(n.due, now), due: true })

  const body = (
    <>
      <span className="nd-title">{n.title}</span>
      <span className="nd-meta">
        {meta.map((m, i) => (
          <span key={i} className={m.due ? 'nd-due' : undefined} data-tone={m.due ? tone : undefined}>{m.text}</span>
        ))}
      </span>
    </>
  )
  const tickets = !done && n.tickets && n.tickets.length > 0 ? n.tickets : null
  let main
  if (tickets) {
    main = (
      <Press className="nd-main" aria-expanded={open} onPress={() => setOpen((v) => !v)}>
        {body}
        <ChevronRight className="nd-chev" size={14} strokeWidth={1.8} aria-hidden />
      </Press>
    )
  } else if (n.open && /^https:\/\//.test(n.open)) {
    main = <a className="nd-main" href={n.open} target="_blank" rel="noopener noreferrer">{body}</a>
  } else if (n.open && /^\/m\//.test(n.open)) {
    const to = n.open
    main = <Press className="nd-main" onPress={() => onOpen(to)}>{body}</Press>
  } else {
    main = <div className="nd-main" data-static="">{body}</div>
  }

  return (
    <li className="nd-row" data-tone={tone} data-done={done || undefined} data-kind={n.kind}>
      <div className="nd-line">
        {main}
        <Press
          className="nd-check"
          data-done={done || undefined}
          disabled={check.isPending}
          aria-label={done ? `Put back on the list: ${n.title}` : `Done: ${n.title}`}
          title={done ? 'Put back on the list' : 'Done'}
          onPress={() => check.mutate()}
        >
          <Check size={12} strokeWidth={2.4} aria-hidden />
        </Press>
      </div>
      {hasDraft && (
        <Press className="nd-draft-btn" aria-expanded={showDraft} onPress={() => setShowDraft((v) => !v)}>
          <Mail size={12} strokeWidth={1.8} aria-hidden />
          {showDraft ? 'Hide the draft' : 'Show the draft'}
        </Press>
      )}
      {hasDraft && showDraft && n.parts && <DraftParts parts={n.parts} className="nd-draft" />}
      {tickets && open && (
        <ul className="nd-tickets" aria-label={`Tickets that need you in ${n.areaLabel}`}>
          {tickets.map((t) => (
            <li key={t.number}>
              <a href={t.url} target="_blank" rel="noopener noreferrer">
                <span className="nd-t-title">{t.title}</span>
                <span className="nd-t-meta">{t.number} · {t.status}</span>
              </a>
            </li>
          ))}
          {(n.count ?? 0) > tickets.length && <li className="nd-t-more">and {(n.count ?? 0) - tickets.length} more</li>}
        </ul>
      )}
    </li>
  )
}
