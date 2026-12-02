/** Fetch + SSE streaming helpers compatible with both DSH Web and Desktop Electron. */
import {
  ROUTES,
  type BiotechStateResponse,
  type FileReadResponse,
  type FilesListResponse,
  type InspectorSseEvent,
  type InspectorStateResponse,
  type ObservedCallDetail,
  type ProcessesResponse,
  type PtyOpenResponse,
  type PtyStreamEvent,
  type SandboxMetricsResponse,
} from '../shared/protocol.ts'

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      accept: 'application/json',
      ...(init?.body ? { 'content-type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  })
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : undefined
  } catch (_error) {
    parsed = undefined
  }
  if (!response.ok) {
    const msg = typeof parsed === 'object' && parsed !== null && 'error' in parsed && typeof parsed.error === 'string'
      ? parsed.error
      : `请求失败（HTTP ${String(response.status)}）`
    throw new Error(msg)
  }
  return parsed as T
}

/**
 * Consume a `text/event-stream` response via `fetch` so it works identically over
 * browser HTTP and Electron's IPC fetch bridge.
 */
export async function consumeSse<T>(
  url: string,
  signal: AbortSignal,
  onEvent: (event: T) => void,
): Promise<void> {
  const response = await fetch(url, {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'text/event-stream' },
    signal,
  })
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '')
    let msg = `SSE 连接失败（HTTP ${String(response.status)}）`
    try {
      const parsed = JSON.parse(text) as { error?: string }
      if (parsed.error) msg = parsed.error
    } catch (_error) {
      /* Ignore non-JSON error body. */
    }
    throw new Error(msg)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const dataLines: string[] = []
        for (const line of frame.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
        if (dataLines.length > 0) {
          try {
            onEvent(JSON.parse(dataLines.join('\n')) as T)
          } catch (_error) {
            /* Ignore malformed SSE frames. */
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export const inspectorApi = {
  getState: (signal?: AbortSignal) =>
    requestJson<InspectorStateResponse>(ROUTES.state, { signal }),

  subscribeEvents: (signal: AbortSignal, onEvent: (event: InspectorSseEvent) => void) =>
    consumeSse<InspectorSseEvent>(ROUTES.events, signal, onEvent),

  getCallDetail: (callId: string, signal?: AbortSignal) =>
    requestJson<ObservedCallDetail>(`${ROUTES.callDetail}?id=${encodeURIComponent(callId)}`, { signal }),

  ensureSandbox: (signal?: AbortSignal) =>
    requestJson<{ sandboxId: string }>(ROUTES.sandboxEnsure, { method: 'POST', signal }),

  setLeasePin: (pinned: boolean, durationMs?: number, signal?: AbortSignal) =>
    requestJson<{ pinned: boolean; pinnedUntilMs?: number }>(ROUTES.leasePin, {
      method: 'POST',
      body: JSON.stringify({ pinned, ...(durationMs !== undefined ? { durationMs } : {}) }),
      signal,
    }),

  listProcesses: (sid?: string, signal?: AbortSignal) => {
    const q = sid ? `?sid=${encodeURIComponent(sid)}` : ''
    return requestJson<ProcessesResponse>(`${ROUTES.processes}${q}`, { signal })
  },

  getBiotechState: (sid?: string, signal?: AbortSignal) => {
    const q = sid ? `?sid=${encodeURIComponent(sid)}` : ''
    return requestJson<BiotechStateResponse>(`${ROUTES.biotechState}${q}`, { signal })
  },

  killBackgroundJob: (
    params: { sid: string; jobId: string; pid?: number; pgid?: number },
    signal?: AbortSignal,
  ) =>
    requestJson<{ jobId: string; killed: boolean; target?: number; reason?: string }>(ROUTES.jobKill, {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
    }),

  rawFileUrl: (path: string, download = false) =>
    `${ROUTES.filesRaw}?path=${encodeURIComponent(path)}${download ? '&download=1' : ''}`,

  exportDiagnosticsUrl: () => ROUTES.exportDiagnostics,

  attachProcess: (
    pid: number,
    signal: AbortSignal,
    onEvent: (event:
      | { type: 'ready'; pid: number }
      | { type: 'output'; stream: 'stdout' | 'stderr'; chunk: string; timestampMs: number }
      | { type: 'end'; exitCode?: number; error?: string }
      | { type: 'error'; message: string }) => void,
  ) => consumeSse(`${ROUTES.processAttach}?pid=${encodeURIComponent(String(pid))}`, signal, onEvent),

  killProcess: (pid: number, signal?: AbortSignal) =>
    requestJson<{ pid: number; killed: boolean }>(ROUTES.processKill, {
      method: 'POST',
      body: JSON.stringify({ pid }),
      signal,
    }),

  listFiles: (path?: string, signal?: AbortSignal) => {
    const q = path ? `?path=${encodeURIComponent(path)}` : ''
    return requestJson<FilesListResponse>(`${ROUTES.filesList}${q}`, { signal })
  },

  readFile: (path: string, tailBytes = 65_536, signal?: AbortSignal) =>
    requestJson<FileReadResponse>(
      `${ROUTES.filesRead}?path=${encodeURIComponent(path)}&tailBytes=${encodeURIComponent(String(tailBytes))}`,
      { signal },
    ),

  getMetrics: (signal?: AbortSignal) =>
    requestJson<SandboxMetricsResponse>(ROUTES.metrics, { signal }),

  openPty: (params: { cols: number; rows: number; cwd?: string }, signal?: AbortSignal) =>
    requestJson<PtyOpenResponse>(ROUTES.ptyOpen, {
      method: 'POST',
      body: JSON.stringify(params),
      signal,
    }),

  streamPty: (ptyId: string, signal: AbortSignal, onEvent: (event: PtyStreamEvent) => void) =>
    consumeSse<PtyStreamEvent>(`${ROUTES.ptyStream}?id=${encodeURIComponent(ptyId)}`, signal, onEvent),

  sendPtyInput: (ptyId: string, data: string) =>
    requestJson<{ ok: true }>(ROUTES.ptyInput, {
      method: 'POST',
      body: JSON.stringify({ ptyId, data }),
    }),

  resizePty: (ptyId: string, cols: number, rows: number) =>
    requestJson<{ ok: true }>(ROUTES.ptyResize, {
      method: 'POST',
      body: JSON.stringify({ ptyId, cols, rows }),
    }),

  closePty: (ptyId: string) =>
    requestJson<{ ok: true }>(ROUTES.ptyClose, {
      method: 'POST',
      body: JSON.stringify({ ptyId }),
    }),
}
