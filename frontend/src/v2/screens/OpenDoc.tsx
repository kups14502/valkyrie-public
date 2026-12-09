import { useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { Button, toast } from '../kit/ui'
import { api, apiErrorText } from '../../lib/api'
import { PageFrame } from './Calendar'
import './opendoc.css'

// One document on thor (/m/open?path=<absolute thor path>), the link Raven's
// thor_file_link hands him: its name, folder, size and modified time, with
// Open on PC (its own app on thor's screen, in front) and Download (to the
// device he is on, where his phone or iPad opens it in its own viewer).
// backend/src/routes/thorDocs.ts and thor's project-files service decide which
// files: his folders and work libraries, documents only, no place secrets live.

type DocInfo = { path: string; name: string; folder: string; root: string; size: number; mtime: number; type: string }

const NY = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' })

const sizeText = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

/** What a phone needs to offer the right viewer (Word, Excel, Quick Look). */
const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv', txt: 'text/plain', md: 'text/markdown', rtf: 'application/rtf', json: 'application/json', xml: 'application/xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav',
}

/** The error a blob request carries: its JSON body is a Blob too. */
async function blobError(err: unknown, fallback: string): Promise<string> {
  const data = (err as { response?: { data?: unknown } } | null)?.response?.data
  if (data instanceof Blob) {
    try { return ((JSON.parse(await data.text())) as { error?: string }).error || fallback } catch { return fallback }
  }
  return apiErrorText(err, fallback)
}

const touch = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches

function saveByLink(file: File) {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Hands the file to the device: the share sheet on a phone or tablet (Open in Word, Save to Files), a download elsewhere. */
async function handOver(file: File): Promise<'done' | 'needs-tap'> {
  if (touch() && typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file] })
      return 'done'
    } catch (e) {
      if ((e as Error).name === 'AbortError') return 'done'
      // the tap that started the download has expired while the file came: one more tap shares it
      if ((e as Error).name === 'NotAllowedError') return 'needs-tap'
    }
  }
  saveByLink(file)
  return 'done'
}

export default function OpenDocPage() {
  return (
    <PageFrame id="open" title="Document" icon="projects" scroll>
      <OpenDoc />
    </PageFrame>
  )
}

function OpenDoc() {
  const [params] = useSearchParams()
  const path = (params.get('path') ?? '').trim()
  const [ready, setReady] = useState<File | null>(null)

  const info = useQuery({
    queryKey: ['thor-doc', path],
    enabled: Boolean(path),
    retry: false,
    queryFn: async () => (await api.get<DocInfo>('/thor-doc', { params: { path } })).data,
  })

  const open = useMutation({
    mutationFn: async () => (await api.post<{ ok: true }>('/thor-doc/open', { path })).data,
    onSuccess: () => toast(`Opening ${info.data?.name ?? 'it'} on thor`, { ms: 3000 }),
    onError: (e) => toast(apiErrorText(e, 'thor could not open it'), { ms: 5000 }),
  })

  const download = useMutation({
    mutationFn: async () => {
      const r = await api.get<Blob>('/thor-doc/file', { params: { path }, responseType: 'blob', timeout: 300_000 }).catch(async (e) => {
        throw new Error(await blobError(e, 'the download failed'))
      })
      const d = info.data
      const name = d?.name ?? path.slice(path.lastIndexOf('\\') + 1)
      const file = new File([r.data], name, { type: MIME[d?.type ?? ''] ?? 'application/octet-stream' })
      return { file, how: await handOver(file) }
    },
    onSuccess: ({ file, how }) => { setReady(how === 'needs-tap' ? file : null) },
    onError: (e) => toast((e as Error).message || 'the download failed', { ms: 5000 }),
  })

  if (!path) return <div className="od"><p className="od-quiet">No file named: this page opens a link like /m/open?path=C:\Users\Brendon\Documents\file.docx.</p></div>

  const d = info.data
  const name = d?.name ?? path.slice(path.lastIndexOf('\\') + 1)
  return (
    <div className="od">
      <div className="od-card" data-state={info.isError ? 'error' : d ? 'ok' : 'loading'}>
        <div className="od-kind">{(d?.type ?? name.slice(name.lastIndexOf('.') + 1)).toUpperCase()}</div>
        <h2 className="od-name">{name}</h2>
        <dl className="od-facts">
          <dt>Folder</dt><dd className="od-path">{d?.folder ?? path.slice(0, path.lastIndexOf('\\'))}</dd>
          <dt>Size</dt><dd>{d ? sizeText(d.size) : info.isError ? '–' : '…'}</dd>
          <dt>Modified</dt><dd>{d ? `${NY.format(d.mtime)} ET` : info.isError ? '–' : '…'}</dd>
        </dl>
        {info.isError && <p className="od-error" role="alert">{apiErrorText(info.error, 'thor did not answer')}</p>}
        <div className="od-actions">
          <Button icon="thor" lit disabled={!d || open.isPending} onPress={() => open.mutate()}>
            {open.isPending ? 'Opening…' : 'Open on PC'}
          </Button>
          {ready ? (
            <Button icon="download" onPress={() => { void handOver(ready).then((h) => { if (h === 'done') setReady(null) }) }}>Save {sizeText(ready.size)}</Button>
          ) : (
            <Button icon="download" disabled={!d || download.isPending} onPress={() => download.mutate()}>
              {download.isPending ? 'Downloading…' : 'Download'}
            </Button>
          )}
        </div>
        {info.isError && <Button kind="link" icon="refresh" onPress={() => void info.refetch()}>Try again</Button>}
      </div>
    </div>
  )
}
