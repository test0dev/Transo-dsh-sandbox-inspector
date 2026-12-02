/** Presentation helpers for call classification, clean label formatting, and readable sizes/durations. */
import type { ObservedCallDetail, ObservedCallSummary } from '../shared/protocol.ts'

export type CallCategory = 'script' | 'transfer' | 'probe'

export interface ParsedCallLabel {
  /** Concise primary display name without UUID suffixes. */
  readonly displayName: string
  /** Optional compact qualifier such as `bounded`, `job-status`, or `probe`. */
  readonly tag?: string | undefined
  /** High-level functional category used by filter chips. */
  readonly category: CallCategory
}

const BOUNDED_RE = /^(.+)\.bounded-[0-9a-f-]{8,}\.(py|sh|R|r)$/
const UUID_PROBE_RE = /^(worker-[a-z-]+)-[0-9a-f-]{8,}\.(py|sh|R|r)$/
const PROBE_EXACT = new Set(['checkpoint-read.py', 'scanpy-preflight.py', 'info', 'jobs'])

export function parseCallLabel(call: ObservedCallSummary): ParsedCallLabel {
  if (call.displayLabel) {
    return {
      displayName: call.displayLabel,
      tag: BOUNDED_RE.test(call.label) ? 'bounded' : undefined,
      category: 'script',
    }
  }
  if (
    call.operation === 'artifact'
    || call.operation === 'fetch_workspace_artifact'
    || call.operation === 'prepare_input'
  ) {
    return {
      displayName: call.label,
      tag: call.operation === 'prepare_input' ? 'input' : 'artifact',
      category: 'transfer',
    }
  }

  if (call.operation === 'exec') {
    return {
      displayName: call.label,
      tag: 'control',
      category: 'probe',
    }
  }

  const bounded = BOUNDED_RE.exec(call.label)
  if (bounded && bounded[1]) {
    return {
      displayName: bounded[1],
      tag: 'bounded',
      category: 'script',
    }
  }

  const probeMatch = UUID_PROBE_RE.exec(call.label)
  if (probeMatch && probeMatch[1]) {
    return {
      displayName: probeMatch[1],
      tag: 'probe',
      category: 'probe',
    }
  }

  if (call.ephemeral || PROBE_EXACT.has(call.label)) {
    return {
      displayName: call.label,
      tag: 'probe',
      category: 'probe',
    }
  }

  return {
    displayName: call.label,
    category: 'script',
  }
}

export function formatDurationMs(ms: number): string {
  const safe = Math.max(0, ms)
  if (safe < 1000) return `${Math.round(safe)}ms`
  if (safe < 60_000) return `${(safe / 1000).toFixed(2)}s`
  const min = Math.floor(safe / 60_000)
  const sec = ((safe % 60_000) / 1000).toFixed(1)
  return `${min}m ${sec}s`
}

export function formatBytes(bytes?: number): string {
  if (bytes === undefined) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`
}

export function shortId(value: string, head = 12, tail = 4): string {
  if (value.length <= head + tail + 1) return value
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

export function isActivePhase(phase: ObservedCallSummary['phase']): boolean {
  return phase === 'queued'
    || phase === 'preparing'
    || phase === 'uploading'
    || phase === 'running'
    || phase === 'probing'
    || phase === 'downloading'
}

/**
 * Extract the real user/model script from a call detail.
 * Prefers the Host-provided `userScriptPreview`, falling back to parsing
 * `source.write_text(<json>, encoding='utf-8')` inside a bounded watchdog wrapper.
 */
export function extractUserScript(detail: Pick<ObservedCallDetail, 'scriptPreview' | 'userScriptPreview'>): {
  readonly userScript?: string | undefined
  readonly wrapperScript?: string | undefined
  readonly hasWrapper: boolean
} {
  if (detail.userScriptPreview !== undefined) {
    return {
      userScript: detail.userScriptPreview,
      wrapperScript: detail.scriptPreview,
      hasWrapper: detail.scriptPreview !== undefined && detail.scriptPreview !== detail.userScriptPreview,
    }
  }
  const raw = detail.scriptPreview
  if (!raw) return { hasWrapper: false }
  const marker = 'source.write_text('
  const startIdx = raw.indexOf(marker)
  if (startIdx !== -1 && raw.includes('def acquire_run_slot')) {
    const after = raw.slice(startIdx + marker.length)
    const endMarker = ", encoding='utf-8')"
    const endIdx = after.indexOf(endMarker)
    if (endIdx > 1) {
      try {
        const decoded = JSON.parse(after.slice(0, endIdx)) as unknown
        if (typeof decoded === 'string') {
          return { userScript: decoded, wrapperScript: raw, hasWrapper: true }
        }
      } catch (_error) {
        /* Truncated wrapper; fall back to raw preview. */
      }
    }
    return { wrapperScript: raw, hasWrapper: true }
  }
  return { userScript: raw, hasWrapper: false }
}

export function isImageFile(path: string): boolean {
  return /\.(png|jpe?g|webp|gif|svg)$/i.test(path)
}

export function isJsonFile(path: string): boolean {
  return /\.json$/i.test(path)
}

export function delimitedSeparator(path: string): ',' | '\t' | undefined {
  if (/\.csv$/i.test(path)) return ','
  if (/\.tsv$/i.test(path)) return '\t'
  return undefined
}

/** Parse bounded CSV/TSV preview rows (handles RFC-4180 quoted fields). */
export function parseDelimitedTable(
  text: string,
  separator: ',' | '\t',
  maxRows = 100,
): { readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[]; readonly truncatedRows: boolean } {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let truncatedRows = false

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i++
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === separator) {
      row.push(field)
      field = ''
    } else if (ch === '\r') {
      continue
    } else if (ch === '\n') {
      row.push(field)
      field = ''
      if (row.some(cell => cell.length > 0)) {
        rows.push(row)
        if (rows.length >= maxRows + 1) {
          truncatedRows = i < text.length - 1
          break
        }
      }
      row = []
    } else {
      field += ch
    }
  }

  if (!truncatedRows && (field.length > 0 || row.length > 0)) {
    row.push(field)
    if (row.some(cell => cell.length > 0)) rows.push(row)
  }

  if (rows.length === 0) return { headers: [], rows: [], truncatedRows: false }
  const [headers, ...body] = rows
  return { headers: headers ?? [], rows: body, truncatedRows }
}
