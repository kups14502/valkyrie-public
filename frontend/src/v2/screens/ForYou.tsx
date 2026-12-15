import { useEffect, useMemo, useRef } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { BellRing } from 'lucide-react'
import { PageFrame } from './Calendar'
import { RavenFiles } from '../kit/raven'
import { DraftParts } from '../kit/DraftBox'
import { useTick } from '../kit/data'
import { refreshRavenUnread } from '../kit/ravenStore'
import { Markdown, safeHref } from '../../components/Markdown'
import { AppLink } from '../../components/AppLink'
import { api } from '../../lib/api'
import { etTime, type RavenMsg } from '../../lib/ravenApi'
import './foryou.css'

// Raven: For you (/m/foryou): Raven's second DM, apart from the thread (backend lib/raven/notify.ts). Brendon,
// 2026-12-11: what needs his reply, his attention or his eyes comes here, one item a message, and it is the one thing
// that still buzzes his phone. Each item: a short title, the detail, its images (tap for full size) and a link to
// what it is about (the thread message, a proposal card, Needs you, a page). Newest first. Read only: an answer goes
// in the Raven thread. A push tap lands with ?msg=<id>, which marks that item. A mail draft in an item shows as a
// card of its own with his sign-off and signature (DraftBox), apart from Raven's words.

const CHANNEL = 'raven-foryou'
const KEY = ['raven', 'foryou'] as const

type Page = { messages: RavenMsg[] }

async function fetchForYou(): Promise<Page> {
  try {
    return (await api.get<Page>(`/msg/channels/${CHANNEL}`, { params: { limit: 100 } })).data
  } catch (e) {
    // no item yet: the channel is made with the first one
    if ((e as { response?: { status?: number } }).response?.status === 404) return { messages: [] }
    throw e
  }
}

const NY_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric' })
const NY_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })

function dayLabel(t: number, now: number): string {
  const k = NY_KEY.format(t)
  if (k === NY_KEY.format(now)) return 'Today'
  if (k === NY_KEY.format(now - 86_400_000)) return 'Yesterday'
  return NY_DAY.format(t)
}

/** The detail: the text after the bold title line (and without the note line, shown on its own). */
function detailOf(m: RavenMsg): string {
  const f = m.meta.forYou
  let t = m.text
  if (f && t.startsWith(`**${f.title}**`)) t = t.slice(f.title.length + 4)
  if (f?.note) t = t.replace(`_${f.note}_`, '')
  return t.trim()
}

export default function ForYouPage() {
  return (
    <PageFrame id="foryou" title="Raven: For you" icon={BellRing} scroll>
      <ForYouList />
    </PageFrame>
  )
}

function ForYouList() {
  const [params] = useSearchParams()
  const asked = Number(params.get('msg')) || null
  const qc = useQueryClient()
  const q = useQuery({ queryKey: KEY, queryFn: fetchForYou, refetchInterval: 20_000, refetchOnWindowFocus: true, retry: 1 })
  const items = useMemo(() => [...(q.data?.messages ?? [])].filter((m) => m.author !== 'brendon').sort((a, b) => b.id - a.id), [q.data])
  const newest = items[0]?.id ?? 0

  // seen here: read, so the strip's bell clears
  useEffect(() => {
    if (!newest || document.hidden) return
    void api.post(`/msg/channels/${CHANNEL}/read`, { upTo: newest }).then(() => refreshRavenUnread(qc)).catch(() => {})
  }, [newest, qc])

  const rowRefs = useRef(new Map<number, HTMLElement>())
  const scrolled = useRef<number | null>(null)
  useEffect(() => {
    if (!asked || scrolled.current === asked) return
    const el = rowRefs.current.get(asked)
    if (!el) return
    scrolled.current = asked
    el.scrollIntoView({ block: 'center' })
  }, [asked, items])

  const now = useTick(60_000)
  if (q.isLoading) return <p className="fy-empty">Loading</p>
  if (q.isError && !q.data) return <p className="fy-empty">Could not load For you. It tries again in a moment.</p>
  if (!items.length) {
    return (
      <div className="fy-empty">
        <p>Nothing for you yet.</p>
        <p className="fy-dim">When something needs your reply, attention or eyes, Raven puts it here and your phone buzzes. Work items go to your work mail unless they are urgent.</p>
      </div>
    )
  }
  // a day heading over the first item of each day
  const heads = items.map((m, i) => {
    const day = dayLabel(Date.parse(m.createdAt), now)
    return i === 0 || day !== dayLabel(Date.parse(items[i - 1].createdAt), now) ? day : null
  })
  return (
    <div className="fy-list" role="feed" aria-label="Raven: For you">
      {items.map((m, i) => {
        const f = m.meta.forYou
        const head = heads[i]
        const link = m.refs.find((r) => r.type === 'link') as { url: string; label?: string } | undefined
        const href = link ? safeHref(link.url) : null
        const detail = detailOf(m)
        return (
          <section key={m.id}>
            {head && <h2 className="fy-day">{head}</h2>}
            <article
              ref={(el) => { if (el) rowRefs.current.set(m.id, el); else rowRefs.current.delete(m.id) }}
              className="fy-item"
              data-asked={m.id === asked || undefined}
              data-urgent={f?.urgent || undefined}
              aria-label={f?.title ?? 'Item'}
            >
              <header className="fy-head">
                <h3 className="fy-title">{f?.title ?? m.text.split('\n')[0].replace(/\*\*/g, '')}</h3>
                <span className="fy-meta">
                  {f?.urgent && <b className="fy-urgent">Urgent</b>}
                  {f?.areaLabel && <span className="fy-area">{f.areaLabel}</span>}
                  <time dateTime={m.createdAt}>{etTime(m.createdAt)}</time>
                </span>
              </header>
              {f?.parts?.length
                ? <DraftParts parts={f.parts} className="fy-detail" />
                : detail && <Markdown className="rv-md fy-detail" tap>{detail}</Markdown>}
              {m.meta.files && m.meta.files.length > 0 && <RavenFiles files={m.meta.files} />}
              {f?.note && <p className="fy-note">{f.note}</p>}
              {href && (
                <AppLink safe={href} className="fy-open vl-link vl-hit" none="fy-open fy-dim">{link?.label || 'Open'}</AppLink>
              )}
            </article>
          </section>
        )
      })}
      <p className="fy-foot fy-dim">Answer anything here in the Raven thread.</p>
    </div>
  )
}
