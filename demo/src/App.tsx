import { useCallback, useEffect, useRef, useState } from 'react'
import Papa from 'papaparse'
import Prism from 'prismjs'
import 'prismjs/components/prism-javascript'
import { marked } from 'marked'
import { LocalAssistant, ProxyClient, extractXlsxLocally } from '@localflow/core'
import type { AssistantResponse, DocumentMetadata } from '@localflow/core'
import logo from './logo.webp'
import { i18n } from './i18n'
import { readSeed } from './lib/seed'

const DEMO_PROXY_URL = import.meta.env.VITE_PROXY_URL ?? 'https://backoffice.daquota.io/demo'
// Local dev proxy (e.g. `localflow-proxy` running standalone). When the demo is
// served from localhost we prefer this one if it's reachable, falling back to the
// public demo proxy otherwise; in prod we always use the demo proxy.
const DEV_PROXY_URL  = import.meta.env.VITE_DEV_PROXY_URL ?? 'http://localhost:3000'
const DEMO_MODEL_ID  = import.meta.env.VITE_MODEL_ID  ?? 'gemini-flash'
const IS_LOCALHOST   = typeof window !== 'undefined' &&
  ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname)

// Shared sandbox theme for assistant-rendered UIs — mirrors the marketing site's
// hero showcase: neutral mid/light grays, only the darks subtly blue-tinted.
const SANDBOX_THEME = {
  extend: {
    colors: {
      primary: '#3b82f6',
      gray: {
        50: '#fafafa', 100: '#f2f2f2', 200: '#e0e0e0', 300: '#c0c0c0', 400: '#8a8a8a',
        500: '#6a6a6a', 600: '#4a4a4a', 700: '#2c3340', 800: '#1f2530', 900: '#141923', 950: '#0d111a',
      },
    },
  },
}

// ── Types ─────────────────────────────────────────────────────────────────────
type Phase = 'connecting' | 'idle' | 'parsing' | 'analyzing' | 'ready'

interface Message {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface PreviewData {
  rows: Record<string, unknown>[]
  fileName: string
  icon?: string
  totalRows: number
  /** All structured tabs of a workbook (dataset mode) — enables the tab switcher. */
  tabs?: { name: string; rows: Record<string, unknown>[] }[]
  /** Present for document imports — shown instead of the table. */
  documentText?: string
  onAnalyze: () => void
}

/** A parsed document file (workbook imported as document) — analyzed via addDocumentDataset. */
interface ParsedDocument {
  buffer: ArrayBuffer
  text: string
  pageCount: number
  documentMetadata?: DocumentMetadata
}

// ── File parsers ──────────────────────────────────────────────────────────────
// Two doors, chosen by the user for Excel (a workbook can be either):
// - dataset: clean tables, one per tab → addDataset per sheet (metadata-driven)
// - document: mixed content → text extracted locally → addDocumentDataset
function parseCsv(file: File): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    Papa.parse(file, {
      header: true, skipEmptyLines: true,
      complete: (r) => resolve(r.data as Record<string, unknown>[]),
      error: reject,
    })
  })
}

/** One structured tab of a workbook. */
interface DatasetTab { name: string; rows: Record<string, unknown>[] }

// All sheets become tabs (first one active). Same row shape as the historical
// single-sheet parser: first row = headers, Date cells rendered as local dates.
function parseWorkbookTabs(XLSX: typeof import('xlsx'), buffer: ArrayBuffer): DatasetTab[] {
  const wb = XLSX.read(new Uint8Array(buffer), { type: 'array', cellDates: true })
  return wb.SheetNames.map(name => {
    const grid = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: null }) as any[][]
    const [headers, ...dataRows] = grid
    if (!headers?.length) return { name, rows: [] }
    const rows = dataRows
      .filter(row => row?.some((v: unknown) => v != null && v !== ''))
      .map((row: any[]) =>
        Object.fromEntries(
          (headers as any[]).map((h: any, i: number) => {
            const v = row[i]
            const safe = v instanceof Date ? v.toLocaleDateString() : v
            return [String(h ?? `col${i + 1}`), safe ?? '']
          })
        )
      )
    return { name, rows }
  }).filter(tab => tab.rows.length > 0)
}

// Reveals text word-by-word (each word fades in turn) for a "being generated"
// feel that keeps the user reading during the wait. Layout is reserved up front
// (all words rendered, opacity toggled) so the paragraph never reflows.
function RevealWords({ text, className = '', perWordMs = 300 }: { text: string; className?: string; perWordMs?: number }) {
  const words = text.split(' ')
  const [shown, setShown] = useState(0)
  useEffect(() => {
    setShown(0)
    let i = 0
    const id = setInterval(() => {
      i += 1
      setShown(i)
      if (i >= words.length) clearInterval(id)
    }, perWordMs)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, perWordMs])
  return (
    <p className={className}>
      {words.map((w, i) => (
        <span key={i} className="transition-opacity duration-500 ease-out" style={{ opacity: i < shown ? 1 : 0 }}>
          {w}{i < words.length - 1 ? ' ' : ''}
        </span>
      ))}
    </p>
  )
}

// ── Spinner / wait screen ───────────────────────────────────────────────────
// A gently pulsing logo over an ambient brand glow, a shimmering gradient label,
// and a simple dot spinner. Kept deliberately minimal.
function Spinner({ label, sublabel }: { label: string; sublabel?: string }) {
  return (
    <div className="min-h-dvh flex flex-col items-center justify-center bg-app-bg p-6 relative overflow-hidden">
      {/* ambient brand glow */}
      <div aria-hidden
        className="pointer-events-none absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-[520px] h-[520px] rounded-full blur-3xl opacity-25"
        style={{ background: 'radial-gradient(circle, var(--color-primary), transparent 65%)' }} />

      <img src={logo} alt="LocalFlow" className="relative w-14 h-14 mb-8 rounded-xl"
        style={{ animation: 'pulse-soft 2.2s ease-in-out infinite' }} />

      <p className="text-2xl font-bold mb-2 text-center text-gradient-animated">{label}</p>
      {sublabel && <RevealWords text={sublabel} className="text-muted text-base text-center max-w-md leading-relaxed mb-7" />}

      <div className="relative flex gap-2">
        {[0, 1, 2].map(i => (
          <span key={i} className="w-2.5 h-2.5 rounded-full bg-primary inline-block"
            style={{ animation: 'bounce 1.2s ease-in-out infinite', animationDelay: `${i * 0.2}s` }} />
        ))}
      </div>
    </div>
  )
}

// ── Formula modal ─────────────────────────────────────────────────────────────
function FormulaModal({ formula, onClose }: { formula: string; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const highlighted = Prism.highlight(formula, Prism.languages.javascript, 'javascript')

  function copy() {
    navigator.clipboard.writeText(formula)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return (
    <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-surface sm:border sm:border-white/15 sm:rounded-2xl p-5 w-full h-full sm:w-[min(760px,92vw)] sm:h-auto sm:max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-3">
          <span className="text-fg text-sm font-semibold">{i18n.formula.title}</span>
          <div className="flex gap-2">
            <button onClick={copy} className="bg-transparent text-muted border border-white/15 rounded-lg px-3 py-1.5 text-xs cursor-pointer">
              {copied ? i18n.formula.copied : i18n.formula.copy}
            </button>
            <button onClick={onClose} className="bg-transparent text-fg/70 border-none text-lg cursor-pointer">✕</button>
          </div>
        </div>
        <pre className="flex-1 overflow-auto font-mono text-[13px] leading-relaxed text-fg/85 bg-code-bg rounded-lg p-4 whitespace-pre">
          <code dangerouslySetInnerHTML={{ __html: highlighted }} />
        </pre>
      </div>
    </div>
  )
}

// Upload-to-tray arrow — used both in the drop zone and the "load a new file"
// action, so the two read as the same gesture. Color/size via className.
function UploadIcon({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  )
}

// Closed padlock — the "stays on your device" privacy cue (color via className).
function LockIcon({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="3" y="11" width="18" height="11" rx="2" />
      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
    </svg>
  )
}

// ── Data modal ────────────────────────────────────────────────────────────────
function DataModal({ rows, tabs, fileName, onClose, totalRows, documentText, onAnalyze }: {
  rows: Record<string, unknown>[]
  /** Dataset mode with several tabs: enables the tab switcher (overrides `rows`). */
  tabs?: { name: string; rows: Record<string, unknown>[] }[]
  fileName: string
  onClose: () => void
  totalRows?: number
  /** Document mode: show the extracted text instead of a table. */
  documentText?: string
  onAnalyze?: () => void
}) {
  const [tabIdx, setTabIdx] = useState(0)
  const shownRows = tabs ? tabs[tabIdx].rows.slice(0, 100) : rows
  const shownTotal = tabs ? tabs[tabIdx].rows.length : totalRows
  const columns = shownRows.length > 0 ? Object.keys(shownRows[0]) : []
  const rowLabel = documentText != null
    ? i18n.chat.sheetCount(totalRows ?? 0)
    : shownTotal != null
      ? i18n.chat.rowCountPreview(shownRows.length, shownTotal)
      : i18n.chat.rowCount(shownRows.length)
  return (
    <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50" onClick={onClose}>
      <div className="bg-surface sm:border sm:border-white/15 sm:rounded-2xl p-5 w-full h-full sm:w-[min(900px,95vw)] sm:h-auto sm:max-h-[80vh] flex flex-col" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-1.5">
          <span className="text-fg text-sm font-semibold flex items-center gap-2 min-w-0">
            <LockIcon className="w-4 h-4 text-safe shrink-0" />
            <span className="truncate">{fileName} — {rowLabel}</span>
          </span>
          <button onClick={onClose} className="bg-transparent text-fg/70 border-none text-lg cursor-pointer shrink-0 ml-3">✕</button>
        </div>
        <p className="text-muted text-xs mb-3 leading-snug">{documentText != null ? i18n.privacy.documentNote : i18n.privacy.local}</p>
        {tabs && tabs.length > 1 && (
          <div className="flex gap-1.5 mb-2 flex-wrap">
            {tabs.map((t, i) => (
              <button key={t.name} onClick={() => setTabIdx(i)}
                className={`rounded-lg px-2.5 py-1 text-xs cursor-pointer border ${i === tabIdx ? 'border-white/40 bg-white/10 text-fg' : 'border-white/10 bg-transparent text-muted hover:text-fg'}`}>
                {t.name}
              </button>
            ))}
          </div>
        )}
        <div className="overflow-auto flex-1">
          {documentText != null ? (
            <pre className="text-xs font-mono text-fg whitespace-pre-wrap leading-relaxed">{documentText}</pre>
          ) : (
          <table className="w-full border-collapse text-xs font-mono">
            <thead>
              <tr>
                {columns.map(col => (
                  <th key={col} className="px-2.5 py-1.5 text-left whitespace-nowrap text-muted border-b border-white/10 sticky top-0 bg-surface">
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownRows.map((row, i) => (
                <tr key={i} className={i % 2 !== 0 ? 'bg-white/[0.02]' : ''}>
                  {columns.map(col => (
                    <td key={col} className="px-2.5 py-1 whitespace-nowrap text-fg border-b border-white/5 max-w-60 overflow-hidden text-ellipsis">
                      {row[col] == null ? <span className="text-muted">—</span> : String(row[col])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          )}
        </div>
        {onAnalyze && (
          <div className="mt-4 flex justify-end border-t border-white/10 pt-4">
            <button onClick={onAnalyze}
              className="bg-gradient-brand text-white border-none rounded-xl px-6 py-2.5 text-sm font-semibold cursor-pointer shadow-[0_0_24px_hsl(217_91%_70%/0.45)] hover:shadow-[0_0_36px_hsl(217_91%_70%/0.6)] hover:opacity-90 transition-all">
              {i18n.chat.startAnalysis}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

// ── Import choice (Excel) ─────────────────────────────────────────────────────
// A workbook can be a pure dataset (clean tables, one per tab) or a document
// (mixed content) — only the user knows which, so the choice is explicit.
function ImportChoiceModal({ fileName, onDataset, onDocument, onClose }: {
  fileName: string
  onDataset: () => void
  onDocument: () => void
  onClose: () => void
}) {
  return (
    <div className="fixed inset-0 bg-black/65 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div className="bg-surface border border-white/15 rounded-2xl p-5 w-full max-w-md" onClick={e => e.stopPropagation()}>
        <div className="flex justify-between items-center mb-1.5">
          <span className="text-fg text-sm font-semibold truncate">{fileName}</span>
          <button onClick={onClose} className="bg-transparent text-fg/70 border-none text-lg cursor-pointer shrink-0 ml-3">✕</button>
        </div>
        <p className="text-muted text-xs mb-4 leading-snug">{i18n.importChoice.subtitle}</p>
        <div className="flex flex-col gap-2.5">
          <button onClick={onDataset}
            className="text-left rounded-xl border border-white/15 bg-white/[0.03] hover:border-white/35 px-4 py-3 cursor-pointer transition-colors">
            <span className="block text-fg text-sm font-semibold mb-0.5">📊 {i18n.importChoice.datasetTitle}</span>
            <span className="block text-muted text-xs leading-snug">{i18n.importChoice.datasetDesc}</span>
          </button>
          <button onClick={onDocument}
            className="text-left rounded-xl border border-white/15 bg-white/[0.03] hover:border-white/35 px-4 py-3 cursor-pointer transition-colors">
            <span className="block text-fg text-sm font-semibold mb-0.5">📄 {i18n.importChoice.documentTitle}</span>
            <span className="block text-muted text-xs leading-snug">{i18n.importChoice.documentDesc}</span>
          </button>
        </div>
      </div>
    </div>
  )
}

// ── Drop zone ─────────────────────────────────────────────────────────────────
const BASE = import.meta.env.BASE_URL

const SAMPLE_DATASETS = [
  { icon: '🌦️', rows: 1461, cols: 6,  file: 'seattle-weather.csv',        ...i18n.samples[0] },
  { icon: '🦅', rows: 9999, cols: 14, file: 'birdstrikes.csv',             ...i18n.samples[1] },
  { icon: '🌍', rows: 802,  cols: 3,  file: 'disasters.csv',               ...i18n.samples[2] },
  { icon: '📊', rows: 188,  cols: 5,  file: 'gapminder-health-income.csv', ...i18n.samples[3] },
]

function DropZone({ onFile, genaiLimit, parseError, onDismissError }: {
  onFile: (f: File) => void
  genaiLimit: number | null
  parseError: string | null
  onDismissError: () => void
}) {
  const [dragging, setDragging] = useState(false)
  const [loadingSample, setLoadingSample] = useState<string | null>(null)
  const [view, setView] = useState<'upload' | 'samples'>('upload')
  const inputRef = useRef<HTMLInputElement>(null)

  async function loadSample(dataset: typeof SAMPLE_DATASETS[0]) {
    if (loadingSample) return
    setLoadingSample(dataset.file)
    try {
      const res = await fetch(`${BASE}datasets/${dataset.file}`)
      const blob = await res.blob()
      onFile(new File([blob], dataset.file, { type: 'text/csv' }))
    } finally {
      setLoadingSample(null)
    }
  }

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file) onFile(file)
  }, [onFile])

  return (
    <div className="flex-1 overflow-y-auto flex flex-col bg-app-bg">

      {/* ── Hero ── */}
      <div className="flex flex-col items-center pt-8 pb-6 px-8 text-center">
        <img src={logo} alt="LocalFlow" className="w-16 h-16 rounded-2xl mb-4" />
        <span className="text-primary/80 text-lg font-semibold uppercase tracking-[0.15em] mb-2">
          {i18n.hero.eyebrow}
        </span>
        <h1 className="text-fg text-3xl font-bold mb-2">
          {i18n.hero.title}<span className="text-gradient">{i18n.hero.titleHighlight}</span>
        </h1>
        <p className="text-muted text-base max-w-xl leading-relaxed">
          {i18n.hero.subtitle}
        </p>
      </div>

      {/* ── Upload / Samples (toggled) ── */}
      <div className="flex flex-col items-center px-8 pb-6 w-full max-w-4xl mx-auto">

        {view === 'upload' ? (
          <>
            <div
              onDragOver={e => { e.preventDefault(); setDragging(true) }}
              onDragLeave={() => setDragging(false)}
              onDrop={handleDrop}
              className={`w-full max-w-[520px] relative border-[1.5px] border-dashed rounded-2xl px-10 py-7 flex flex-col items-center cursor-pointer transition-all duration-150 ${
                dragging ? 'border-primary bg-primary/5 scale-[1.01]' : 'border-white/20 bg-white/[0.03]'
              }`}
            >
              <div className="absolute top-3 left-3 flex items-center gap-1.5 text-safe">
                <LockIcon className="h-4 w-4" />
                <span className="text-xs font-semibold uppercase tracking-wide">{i18n.upload.safeLocal}</span>
              </div>
              <UploadIcon className={`w-9 h-9 mb-3 ${dragging ? 'text-primary' : 'text-muted'}`} />
              <p className="text-fg text-lg font-medium mb-1 text-center">{i18n.upload.dropMessage}</p>
              <p className="text-muted text-base text-center mb-4">{i18n.upload.formats}</p>
              <button onClick={() => inputRef.current?.click()}
                className="bg-primary text-[oklch(0.10_0_0)] border-none rounded-xl px-5 py-2 text-sm font-semibold cursor-pointer">
                {i18n.upload.browse}
              </button>
              <input ref={inputRef} type="file" accept=".csv,.xlsx,.xls" className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) onFile(f) }} />
              <p className="text-muted text-xs font-light text-center mt-4">{i18n.upload.localNote}</p>
            </div>
            {parseError && (
              <div className="mt-4 w-full max-w-[520px] flex items-start gap-2 bg-red-500/10 border border-red-500/30 rounded-xl px-4 py-3 text-sm text-red-300">
                <span className="shrink-0">⚠</span>
                <span className="flex-1">{parseError}</span>
                <button onClick={onDismissError} className="bg-transparent border-none text-red-300/70 cursor-pointer text-base leading-none hover:text-red-300">✕</button>
              </div>
            )}
            <button onClick={() => setView('samples')}
              className="mt-4 bg-transparent border-none text-primary text-base font-medium cursor-pointer hover:text-primary/80 underline decoration-primary/40 underline-offset-4">
              {i18n.upload.trySample}
            </button>
          </>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 w-full">
              {SAMPLE_DATASETS.map(ds => (
                <button
                  key={ds.file}
                  onClick={() => loadSample(ds)}
                  disabled={!!loadingSample}
                  className="bg-card border border-white/10 rounded-2xl p-4 flex flex-col gap-1.5 text-left cursor-pointer hover:border-primary/40 hover:bg-card/80 transition-colors disabled:opacity-60 disabled:cursor-wait"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-2xl">{loadingSample === ds.file ? '⏳' : ds.icon}</span>
                      <span className="text-fg text-base font-semibold">{ds.title}</span>
                    </div>
                    <span className="text-muted text-xs shrink-0 tabular-nums">{i18n.upload.statsLabel(ds.rows, ds.cols)}</span>
                  </div>
                  <p className="text-muted text-sm leading-relaxed">{ds.description}</p>
                </button>
              ))}
            </div>
            <button onClick={() => setView('upload')}
              className="mt-4 bg-transparent border-none text-primary text-base font-medium cursor-pointer hover:text-primary/80 underline decoration-primary/40 underline-offset-4">
              {i18n.upload.useOwn}
            </button>
          </>
        )}

      </div>

      {/* ── Footer ── */}
      <div className="text-center text-sm text-muted/50 pb-6 px-8 flex flex-col gap-1.5">
        {genaiLimit != null && <span>{i18n.footer.rateLimit(genaiLimit)}</span>}
        <span>
          {i18n.footer.poweredBy}{' '}
          <a href="https://localflow.fr" target="_blank" rel="noreferrer" className="text-primary/70 underline">LocalFlow</a>
          {' · '}
          <a href="https://localflow.fr/contact" target="_blank" rel="noreferrer" className="text-primary/70 underline">{i18n.footer.contact}</a>
        </span>
      </div>

    </div>
  )
}

// ── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const [phase, setPhase] = useState<Phase>('connecting')
  const [mobileView, setMobileView] = useState<'chat' | 'chart'>('chat')
  const [genaiLimit, setGenaiLimit] = useState<number | null>(null)
  const [previewData, setPreviewData] = useState<PreviewData | null>(null)
  const [parseError, setParseError] = useState<string | null>(null)
  const [fileName, setFileName] = useState<string | null>(null)
  const [rowCount, setRowCount] = useState(0)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [srcdoc, setSrcdoc] = useState<string | null>(null)
  const [iframeLoading, setIframeLoading] = useState(false)
  const [formula, setFormula] = useState<string | null>(null)
  const [showFormula, setShowFormula] = useState(false)
  const [rows, setRows] = useState<Record<string, unknown>[]>([])
  const [dataTabs, setDataTabs] = useState<DatasetTab[] | null>(null)  // dataset mode: all workbook tabs
  const [docText, setDocText] = useState<string | null>(null)   // document mode: locally extracted text
  const [importChoice, setImportChoice] = useState<File | null>(null)  // Excel: dataset-or-document gate
  const [showData, setShowData] = useState(false)
  const assistantRef = useRef<LocalAssistant | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false

    // Quick reachability probe: fetch a proxy's public config, returning it or
    // null. Short timeout so a down local proxy doesn't stall startup.
    async function probe(url: string, timeoutMs = 1500): Promise<any | null> {
      try {
        const ctrl = new AbortController()
        const timer = setTimeout(() => ctrl.abort(), timeoutMs)
        const r = await fetch(`${url}/public/config`, { signal: ctrl.signal })
        clearTimeout(timer)
        return r.ok ? await r.json() : null
      } catch {
        return null
      }
    }

    async function connect() {
      // On localhost, try the dev proxy first, then fall back to the demo proxy.
      // In prod, only the demo proxy.
      const candidates = IS_LOCALHOST ? [DEV_PROXY_URL, DEMO_PROXY_URL] : [DEMO_PROXY_URL]
      for (const url of candidates) {
        const cfg = await probe(url)
        if (cancelled) return
        if (!cfg) continue
        try {
          const proxy = new ProxyClient(url)
          await proxy.connect('public')
          if (cancelled) return
          const assistant = new LocalAssistant({
            proxy,
            llm: { modelId: DEMO_MODEL_ID },
            darkMode: true,
            sandboxTheme: SANDBOX_THEME,
          })
          assistantRef.current = assistant
          setGenaiLimit(cfg.publicSessions?.rateLimits?.genaiPerIpPerDay ?? null)
          // Deep-link from the marketing site's "Chat" button: pre-load the
          // example's data + pre-generated analysis as a first chat turn (no LLM
          // call), then let the user continue chatting normally.
          const seed = readSeed()
          if (seed) {
            assistant.clearHistory()
            assistant.addDataset('data', seed.rows)
            setFileName(seed.name)
            setRowCount(seed.rows.length)
            setRows(seed.rows)
            setMessages([
              { id: 'seed-u', role: 'user', content: seed.question },
              { id: 'seed-a', role: 'assistant', content: seed.answer || i18n.chat.seededAnswer },
            ])
            setIframeLoading(true)
            setSrcdoc(assistant.buildSandboxDocument(seed.formula))
            setFormula(seed.formula)
            setMobileView('chart')
          }
          setPhase(seed ? 'ready' : 'idle')
          return
        } catch {
          // unreachable/handshake failed — try the next candidate
        }
      }
      if (cancelled) return
      setMessages([{ id: 'conn-err', role: 'assistant', content: i18n.errors.connection }])
      setPhase('idle')
    }

    connect()
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [messages, loading])

  // Shared first-turn flow once a dataset (tabular or document) is registered.
  async function runInitialAnalysis(assistant: LocalAssistant) {
    setPhase('analyzing')
    try {
      const res: AssistantResponse = await assistant.prompt(i18n.chat.initialPrompt)
      if (res.formula) { setIframeLoading(true); setSrcdoc(assistant.buildSandboxDocument(res.formula)); setFormula(res.formula); setMobileView('chart') }
      setMessages(res.answer ? [{ id: 'a-init', role: 'assistant', content: res.answer }] : [])
    } catch (err: unknown) {
      handlePromptError(err)
      setPhase('ready')
      return
    }
    setPhase('ready')
  }

  async function startAnalysis(tabs: DatasetTab[], displayName: string) {
    const assistant = assistantRef.current
    if (!assistant) return
    setFileName(displayName)
    setRowCount(tabs[0].rows.length)
    setRows(tabs[0].rows)
    setDataTabs(tabs.length > 1 ? tabs : null)
    setDocText(null)
    setMobileView('chat')
    assistant.clearHistory()
    assistant.clearDatasets?.()
    // Every sheet becomes a tab the model can use (`datasets`); the first is active.
    for (const tab of tabs) assistant.addDataset(tab.name, tab.rows)
    assistant.setActiveDataset(tabs[0].name)
    await runInitialAnalysis(assistant)
  }

  async function startDocumentAnalysis(doc: ParsedDocument, displayName: string) {
    const assistant = assistantRef.current
    if (!assistant) return
    setFileName(displayName)
    setRowCount(doc.pageCount)
    setRows([])
    setDataTabs(null)
    setDocText(doc.text)
    setMobileView('chat')
    assistant.clearHistory()
    assistant.clearDatasets?.()
    assistant.addDocumentDataset('data', doc.buffer, doc.text, doc.pageCount, doc.documentMetadata)
    await runInitialAnalysis(assistant)
  }

  async function handleFile(file: File) {
    setParseError(null)
    const ext = file.name.split('.').pop()?.toLowerCase()
    if (ext === 'xlsx' || ext === 'xls') {
      // A workbook can be a pure dataset (clean tables) or a document (mixed
      // content) — only the user knows which, so ask.
      setImportChoice(file)
      return
    }
    setPhase('parsing')
    let parsedRows: Record<string, unknown>[]
    try {
      parsedRows = await parseCsv(file)
    } catch {
      setParseError(i18n.errors.parseFile)
      setPhase('idle')
      return
    }
    if (parsedRows.length === 0) {
      setParseError(i18n.errors.emptyFile)
      setPhase('idle')
      return
    }
    const matched = SAMPLE_DATASETS.find(ds => ds.file === file.name)
    setPreviewData({
      rows: parsedRows.slice(0, 100),
      fileName: matched?.title ?? file.name,
      icon: matched?.icon,
      totalRows: parsedRows.length,
      onAnalyze: () => { setPreviewData(null); startAnalysis([{ name: 'data', rows: parsedRows }], matched?.title ?? file.name) },
    })
    setPhase('idle')
  }

  async function importWorkbook(file: File, as: 'dataset' | 'document') {
    setImportChoice(null)
    setPhase('parsing')
    try {
      const XLSX = await import('xlsx')   // loaded only when a workbook is imported
      const buffer = await file.arrayBuffer()
      if (as === 'document') {
        const doc: ParsedDocument = { buffer, ...extractXlsxLocally(XLSX, buffer) }
        setPreviewData({
          rows: [],
          fileName: file.name,
          totalRows: doc.pageCount,
          documentText: doc.text,
          onAnalyze: () => { setPreviewData(null); startDocumentAnalysis(doc, file.name) },
        })
      } else {
        const tabs = parseWorkbookTabs(XLSX, buffer)
        if (tabs.length === 0) {
          setParseError(i18n.errors.emptyFile)
          setPhase('idle')
          return
        }
        const matched = SAMPLE_DATASETS.find(ds => ds.file === file.name)
        setPreviewData({
          rows: tabs[0].rows.slice(0, 100),
          tabs,
          fileName: matched?.title ?? file.name,
          icon: matched?.icon,
          totalRows: tabs[0].rows.length,
          onAnalyze: () => { setPreviewData(null); startAnalysis(tabs, matched?.title ?? file.name) },
        })
      }
    } catch {
      setParseError(i18n.errors.parseFile)
    }
    setPhase('idle')
  }

  function handlePromptError(err: unknown) {
    const msg = (err as Error).message ?? ''
    let content: string
    if (msg.includes('429')) {
      // The proxy embeds an ISO reset instant in the message; render it in the
      // user's local time (the instant is timezone-agnostic, the browser localizes).
      const m = msg.match(/(\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/)
      let when: string | null = null
      if (m) {
        const d = new Date(m[1])
        if (!isNaN(d.getTime())) when = d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })
      }
      content = i18n.errors.rateLimit(when)
    } else if (msg.includes('403') && msg.toLowerCase().includes('disabled')) {
      content = i18n.errors.disabled
    } else if (msg.includes('500') || msg.includes('suspended') || msg.includes('Permission denied')) {
      content = i18n.errors.unavailable
    } else {
      content = i18n.errors.generic(msg)
    }
    setMessages(prev => [...prev, { id: `e-${Date.now()}`, role: 'assistant', content }])
  }

  async function doSend(text: string) {
    const assistant = assistantRef.current
    if (!assistant) return
    setMessages(prev => [...prev, { id: `u-${Date.now()}`, role: 'user', content: text }])
    setLoading(true)
    try {
      const res: AssistantResponse = await assistant.prompt(text)
      setMessages(prev => [...prev, { id: `a-${Date.now()}`, role: 'assistant', content: res.answer }])
      if (res.formula) { setIframeLoading(true); setSrcdoc(assistant.buildSandboxDocument(res.formula)); setFormula(res.formula); setMobileView('chart') }
    } catch (err: unknown) {
      handlePromptError(err)
    } finally {
      setLoading(false)
    }
  }

  async function send() {
    const text = input.trim()
    if (!text || loading) return
    setInput('')
    await doSend(text)
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  if (phase === 'connecting') {
    return <Spinner label={i18n.spinner.connecting} />
  }

  if (phase === 'idle') {
    return (
      <>
        {previewData && (
          <DataModal
            rows={previewData.rows}
            tabs={previewData.tabs}
            fileName={previewData.fileName}
            totalRows={previewData.totalRows}
            documentText={previewData.documentText}
            onClose={() => setPreviewData(null)}
            onAnalyze={previewData.onAnalyze}
          />
        )}
        <DropZone onFile={handleFile} genaiLimit={genaiLimit} parseError={parseError} onDismissError={() => setParseError(null)} />
      </>
    )
  }

  if (phase === 'parsing') {
    return <Spinner label={i18n.spinner.parsing} sublabel={i18n.spinner.parsingSubtitle} />
  }

  if (phase === 'analyzing') {
    return <Spinner label={i18n.spinner.analyzing} sublabel={i18n.spinner.analyzingSubtitle} />
  }

  // ready
  return (
    <>
      {showFormula && formula && <FormulaModal formula={formula} onClose={() => setShowFormula(false)} />}
      {showData && <DataModal rows={rows} tabs={dataTabs ?? undefined} fileName={fileName ?? ''} documentText={docText ?? undefined} totalRows={docText ? rowCount : undefined} onClose={() => setShowData(false)} />}
      {importChoice && (
        <ImportChoiceModal
          fileName={importChoice.name}
          onDataset={() => void importWorkbook(importChoice, 'dataset')}
          onDocument={() => void importWorkbook(importChoice, 'document')}
          onClose={() => setImportChoice(null)}
        />
      )}

      <div className="flex flex-col flex-1 overflow-hidden">

        {/* Mobile header — always visible above the tabs */}
        <div className="flex md:hidden shrink-0 justify-between items-center px-3.5 py-3 border-b border-white/15 bg-sidebar">
          <a href="https://localflow.fr" target="_blank" rel="noreferrer" title="localflow.fr"
            className="flex items-center gap-2 hover:opacity-80 transition-opacity">
            <img src={logo} alt="LocalFlow" className="w-6 h-6 rounded-[5px]" />
            <span className="font-semibold text-sm text-fg">LocalFlow</span>
          </a>
          <button onClick={() => { setPhase('idle'); setMessages([]); setSrcdoc(null); setPreviewData(null); setParseError(null) }}
            title={i18n.chat.loadNewFile}
            className="bg-transparent border-none cursor-pointer text-fg/55 p-1 rounded hover:text-fg/80">
            <UploadIcon className="w-[18px] h-[18px]" />
          </button>
        </div>

        {/* Mobile tab bar */}
        <div className="flex md:hidden shrink-0 border-b border-white/15 bg-sidebar">
          <button
            onClick={() => setMobileView('chat')}
            className={`flex-1 py-2.5 text-sm font-medium transition-colors ${mobileView === 'chat' ? 'text-primary border-b-2 border-primary' : 'text-muted'}`}
          >
            {i18n.chat.tabChat}
          </button>
          <button
            onClick={() => setMobileView('chart')}
            className={`flex-1 py-2.5 text-sm font-medium transition-colors ${mobileView === 'chart' ? 'text-primary border-b-2 border-primary' : 'text-muted'}`}
          >
            {srcdoc ? `${i18n.chat.tabResult} ●` : i18n.chat.tabResult}
          </button>
        </div>

        <div className="flex flex-1 overflow-hidden">
        {/* Sidebar */}
        <div className={`flex flex-col border-r border-white/15 bg-sidebar w-full md:w-[336px] ${mobileView === 'chart' ? 'hidden md:flex' : 'flex'}`}>
          <div className="hidden md:flex justify-between items-center px-3.5 py-3 border-b border-white/15">
            <a href="https://localflow.fr" target="_blank" rel="noreferrer" title="localflow.fr"
              className="flex items-center gap-2 hover:opacity-80 transition-opacity">
              <img src={logo} alt="LocalFlow" className="w-6 h-6 rounded-[5px]" />
              <span className="font-semibold text-sm text-fg">LocalFlow</span>
            </a>
            <button onClick={() => { setPhase('idle'); setMessages([]); setSrcdoc(null); setPreviewData(null); setParseError(null) }}
              title={i18n.chat.loadNewFile}
              className="bg-transparent border-none cursor-pointer text-fg/55 p-1 rounded hover:text-fg/80">
              <UploadIcon className="w-[18px] h-[18px]" />
            </button>
          </div>

          <div className="border-b border-white/15 bg-white/[0.025]">
            <div className="flex items-center px-3.5 pt-2 gap-1.5">
              <LockIcon className="w-4 h-4 text-safe shrink-0" />
              <button onClick={() => setShowData(true)} title={i18n.chat.viewRawData}
                className="flex-1 bg-transparent border-none p-0 cursor-pointer overflow-hidden text-ellipsis whitespace-nowrap text-sm text-primary text-left underline decoration-primary/40">
                {fileName}
              </button>
              <span className="text-muted text-xs shrink-0 mr-1.5">{docText ? i18n.chat.sheetCount(rowCount) : i18n.chat.rowCount(rowCount)}</span>
              {formula && (
                <button onClick={() => setShowFormula(true)} title={i18n.chat.inspectFormula}
                  className="bg-transparent border-none cursor-pointer text-[11px] text-fg/55 font-mono font-bold hover:text-fg/80">
                  {'</>'}
                </button>
              )}
            </div>
            <p className="px-3.5 pt-0.5 pb-2 text-muted text-[11px] leading-snug">{i18n.privacy.chatNote}</p>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5 flex flex-col gap-2">
            {messages.length === 0 && (
              <p className="text-muted text-sm leading-relaxed py-1">{i18n.chat.empty}</p>
            )}
            {messages.map(msg => (
              <div key={msg.id} className={`flex items-end gap-1.5 ${msg.role === 'user' ? 'flex-row-reverse' : 'flex-row'}`}>
                {msg.role === 'assistant' ? (
                  <img src={logo} alt="AI" className="w-5 h-5 rounded-[4px] shrink-0 mb-0.5" />
                ) : (
                  <div className="w-5 h-5 rounded-full bg-user-bubble flex items-center justify-center shrink-0 mb-0.5">
                    <svg viewBox="0 0 24 24" fill="currentColor" className="w-3 h-3 text-fg/70">
                      <path d="M12 12c2.7 0 4.8-2.1 4.8-4.8S14.7 2.4 12 2.4 7.2 4.5 7.2 7.2 9.3 12 12 12zm0 2.4c-3.2 0-9.6 1.6-9.6 4.8v2.4h19.2v-2.4c0-3.2-6.4-4.8-9.6-4.8z"/>
                    </svg>
                  </div>
                )}
                <div className={`rounded-xl px-3 py-2 max-w-[80%] text-sm leading-snug ${
                  msg.role === 'user' ? 'bg-user-bubble text-fg' : 'bg-card text-fg'
                }`}>
                  {msg.role === 'assistant'
                    ? <span className="[&_p]:my-0.5 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_ul]:my-0.5 [&_ul]:pl-4 [&_ol]:my-0.5 [&_ol]:pl-4 [&_li]:my-0 [&_strong]:font-semibold [&_em]:italic [&_h1]:text-sm [&_h1]:font-semibold [&_h2]:text-xs [&_h2]:font-semibold [&_h3]:text-xs [&_h3]:font-medium"
                        dangerouslySetInnerHTML={{ __html: marked.parse(msg.content) as string }} />
                    : msg.content}
                </div>
              </div>
            ))}
            {loading && (
              <div className="flex items-end gap-1.5">
                <img src={logo} alt="AI" className="w-5 h-5 rounded-[4px] shrink-0 mb-0.5" />
                <div className="bg-card rounded-xl px-3 py-2.5 flex gap-1.5 items-center">
                  {[0, 1, 2].map(i => (
                    <span key={i} className="w-2 h-2 rounded-full bg-primary inline-block"
                      style={{ animation: 'bounce 1.2s ease-in-out infinite', animationDelay: `${i * 0.2}s` }} />
                  ))}
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          <div className="border-t border-white/15 px-3 pt-2.5 pb-1.5">
            <div className="flex gap-1.5 items-end">
              <textarea
                value={input}
                rows={1}
                disabled={loading}
                placeholder={i18n.chat.placeholder}
                className="flex-1 bg-white/[0.06] text-fg border border-white/15 rounded-lg px-2.5 py-2 text-sm resize-none outline-none font-[inherit] min-h-[34px] max-h-[120px] disabled:opacity-50"
                onChange={e => setInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
              />
              <button onClick={send} disabled={!input.trim() || loading}
                className="bg-primary text-[oklch(0.10_0_0)] border-none rounded-lg w-[34px] h-[34px] cursor-pointer text-base font-bold shrink-0 disabled:opacity-50">
                ➤
              </button>
            </div>
          </div>
        </div>

        {/* Result panel */}
        <div className={`flex-1 overflow-hidden bg-app-bg relative ${mobileView === 'chat' ? 'hidden md:block' : 'block'}`}>
          {srcdoc ? (
            <iframe
              key={srcdoc}
              srcDoc={srcdoc}
              className="w-full h-full border-0"
              sandbox="allow-scripts allow-downloads"
              title="Analysis result"
              onLoad={() => setIframeLoading(false)}
            />
          ) : (
            <div className="h-full flex items-center justify-center text-muted text-sm">
              {i18n.chat.noResult}
            </div>
          )}
          {iframeLoading && (
            <div className="absolute inset-0 flex items-center justify-center bg-app-bg/70 backdrop-blur-sm">
              <div className="flex flex-col items-center gap-3">
                <div className="flex gap-2">
                  {[0, 1, 2].map(i => (
                    <span key={i} className="w-2.5 h-2.5 rounded-full bg-primary inline-block"
                      style={{ animation: 'bounce 1.2s ease-in-out infinite', animationDelay: `${i * 0.2}s` }} />
                  ))}
                </div>
                <p className="text-fg/70 text-sm">{i18n.spinner.rendering}</p>
              </div>
            </div>
          )}
        </div>
        </div>{/* inner flex row */}
      </div>{/* outer flex col */}
    </>
  )
}
