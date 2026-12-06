import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Moon } from 'lucide-react'
import { apiErrorText } from '../../lib/api'
import { fetchRavenSchedule, saveRavenSchedule, type RavenSchedulePatch, type RavenScheduleView } from '../../lib/ravenApi'
import { ago, useTick } from './data'
import { Press, toast } from './ui'

// Settings > Raven schedule: Raven's own clock (backend lib/raven/schedule.ts). The row says when Raven wakes by
// itself and turns all of it on or off; Edit opens the times: the night shift (up to 2 jobs), the day checks (1 job
// each, named as the features name them: watchLabel) and the morning report (posted only when a job shipped). A time
// saves when the field changes; an empty field removes that wake.

const KEY = ['v2', 'raven-schedule'] as const

/** "01:00" to "1:00 AM". */
const clock12 = (at: string): string => {
  const h = Number(at.slice(0, 2))
  return `${h % 12 || 12}:${at.slice(3, 5)} ${h < 12 ? 'AM' : 'PM'}`
}

/** "day check" to "Day check". */
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1)

/** The row's one line: when Raven wakes on its own, or that it does not. */
function scheduleLine(v: RavenScheduleView): string {
  const s = v.schedule
  if (!s.on) return 'Off: Raven wakes only on messages and session output'
  const parts = [
    s.night ? `Night shift ${clock12(s.night)}` : '',
    s.watch.length ? `${cap(v.watchLabel)} ${s.watch.map(clock12).join(', ')}` : '',
    s.report ? `report ${clock12(s.report)}` : '',
  ].filter(Boolean)
  return parts.length ? `${parts.join(' · ')} ET` : 'On, with no times set'
}

export function RavenScheduleRow() {
  const qc = useQueryClient()
  const q = useQuery({ queryKey: KEY, queryFn: fetchRavenSchedule, refetchInterval: 60_000, staleTime: 30_000 })
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const v = q.data

  const save = async (patch: RavenSchedulePatch, done?: string) => {
    setBusy(true)
    try {
      qc.setQueryData(KEY, await saveRavenSchedule(patch))
      if (done) toast(done)
    } catch (e) {
      toast(`Schedule not saved: ${apiErrorText(e, 'the server did not answer')}`, { ms: 5000 })
      void qc.invalidateQueries({ queryKey: KEY })
    } finally {
      setBusy(false)
    }
  }

  const on = !!v?.schedule.on
  return (
    <>
      <div className="st-row">
        <span className="st-row-icon st-row-glyph" aria-hidden><Moon size={14} strokeWidth={1.7} className={on ? 'vl-icon' : 'vl-icon vl-icon-dim'} /></span>
        <span className="st-row-label">Raven schedule</span>
        <span className="st-row-value vl-ellipsis" title={v ? scheduleLine(v) : undefined}>
          {/* short enough for the narrow left column; the whole line is its tooltip, the times are under Edit */}
          {v ? (on ? <>On<span className="st-row-sub"> · next {v.next ? clock12(v.next.at) : 'none'}</span></> : 'Off') : <span style={{ color: q.isError ? 'var(--acc2)' : 'var(--dim)' }}>{q.isError ? 'Unreachable' : 'Checking'}</span>}
        </span>
        <Press className="vl-link vl-hit st-row-act" disabled={!v} aria-expanded={open} onPress={() => setOpen((x) => !x)}>{open ? 'Done' : 'Edit'}</Press>
        <Press className="vl-link vl-hit st-row-act" data-lit={!on || undefined} disabled={!v || busy}
          title={on ? 'Raven stops waking on its own: no night shift, no day checks, no morning report' : 'Raven wakes on its own at these times'}
          onPress={() => void save({ on: !on }, on ? 'Raven schedule off' : 'Raven schedule on')}>
          {on ? 'Turn off' : 'Turn on'}
        </Press>
      </div>
      {open && v && <ScheduleEdit v={v} busy={busy} save={save} />}
    </>
  )
}

function TimeField({ label, value, disabled, onSave }: { label: string; value: string; disabled: boolean; onSave: (t: string) => void }) {
  return (
    <input
      type="time"
      className="st-time"
      aria-label={label}
      title={label}
      // keyed by the saved value: a save or a refetch puts the field back to what the server holds
      key={value}
      defaultValue={value}
      disabled={disabled}
      onBlur={(e) => { if (e.currentTarget.value !== value) onSave(e.currentTarget.value) }}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
    />
  )
}

function ScheduleEdit({ v, busy, save }: { v: RavenScheduleView; busy: boolean; save: (p: RavenSchedulePatch, done?: string) => Promise<void> }) {
  const s = v.schedule
  const watchAt = (i: number, t: string) => {
    const next = [...s.watch]
    if (i < next.length) next[i] = t
    else next.push(t)
    void save({ watch: next.filter(Boolean) })
  }
  const now = useTick(60_000)
  return (
    <div className="st-sched" data-off={!s.on || undefined}>
      <div className="st-sched-row">
        <span className="st-sched-name">Night shift</span>
        <span className="st-sched-times"><TimeField label="Night shift time" value={s.night} disabled={busy} onSave={(t) => void save({ night: t })} /></span>
        <span className="st-sched-note">Picks from 35-Raven/Backlog.md, up to {v.caps.night} jobs</span>
      </div>
      <div className="st-sched-row">
        <span className="st-sched-name">{cap(v.watchLabel)}</span>
        <span className="st-sched-times">
          {s.watch.map((t, i) => <TimeField key={`${i}-${t}`} label={`${cap(v.watchLabel)} ${i + 1}`} value={t} disabled={busy} onSave={(x) => watchAt(i, x)} />)}
          {s.watch.length < 6 && <TimeField key={`add-${s.watch.length}`} label={`Add a ${v.watchLabel}`} value="" disabled={busy} onSave={(x) => { if (x) watchAt(s.watch.length, x) }} />}
        </span>
        <span className="st-sched-note">What the features ask Raven to check, up to {v.caps.watch} job each</span>
      </div>
      <div className="st-sched-row">
        <span className="st-sched-name">Morning report</span>
        <span className="st-sched-times"><TimeField label="Morning report time" value={s.report} disabled={busy} onSave={(t) => void save({ report: t })} /></span>
        <span className="st-sched-note">One post in Raven when a job shipped, with screenshots and undo</span>
      </div>
      <p className="st-warn">
        All times New York. Raven starts jobs only in <b>{v.targets.join(' or ')}</b> on thor: never your employer&apos;s work, never money,
        nothing sent out. An empty time removes that wake.
      </p>
      <div className="st-sched-foot">
        <Press className="vl-link vl-hit" disabled={busy} onPress={() => void save({ reset: true }, 'Raven schedule reset')}>Reset to defaults</Press>
      </div>
      {v.recent.length > 0 && (
        <ul className="st-devs st-sched-log" aria-label="What Raven's jobs did lately">
          {v.recent.map((e) => (
            <li key={`${e.at}-${e.title}`} className="st-dev">
              <span className="st-dev-main">
                <span className="st-dev-name vl-ellipsis">{e.title}</span>
                <span className="st-dev-meta">
                  {e.shipped ? 'Shipped' : 'Not shipped'}{e.version ? ` · ${e.version}` : ''} · {ago(Date.parse(e.at), now)} ago
                  {e.undo && <> · undo <code>{e.undo}</code></>}
                </span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
