/** Root right-sidebar Sandbox Inspector panel with compact lease header, accessible tablist, and cross-view links. */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  sanitizeSid,
  type InspectorCapabilities,
  type InspectorSseEvent,
  type ObservedCallDetail,
  type ObservedCallSummary,
  type SandboxLeaseSnapshot,
} from '../shared/protocol.ts'
import { inspectorApi } from './api.ts'
import { FilesView } from './FilesView.tsx'
import { isActivePhase, shortId } from './format.ts'
import { IconActivity, IconCheck, IconCopy, IconCpu, IconDownload, IconFolder, IconPin, IconTerminal } from './icons.tsx'
import { ProcessesView } from './ProcessesView.tsx'
import { RunsView } from './RunsView.tsx'
import { TerminalView } from './TerminalView.tsx'

export interface SandboxInspectorPanelProps {
  readonly sessionId?: string | undefined
}

type ActiveTab = 'runs' | 'terminal' | 'processes' | 'files'
const TAB_ORDER: readonly ActiveTab[] = ['runs', 'terminal', 'processes', 'files']

const DEFAULT_LEASE: SandboxLeaseSnapshot = {
  state: 'idle',
  activeUsers: 0,
  backgroundJobIds: [],
  updatedAtMs: 0,
}

const DEFAULT_CAPS: InspectorCapabilities = {
  enableInteractivePty: true,
  enableProcessKill: true,
  maxInteractivePtySessions: 2,
  ptyMaxDurationMs: 1_800_000,
}

function leaseTone(state: SandboxLeaseSnapshot['state']): 'ok' | 'warn' | 'err' | 'info' | undefined {
  if (state === 'active') return 'ok'
  if (state === 'provisioning' || state === 'renewing') return 'info'
  if (state === 'releasing') return 'warn'
  if (state === 'error') return 'err'
  return undefined
}

function formatCountdown(targetMs?: number, nowMs = Date.now()): string | undefined {
  if (!targetMs) return undefined
  const remainingSec = Math.max(0, Math.round((targetMs - nowMs) / 1000))
  const m = Math.floor(remainingSec / 60)
  const s = remainingSec % 60
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`
}

export function SandboxInspectorPanel({ sessionId }: SandboxInspectorPanelProps): ReactNode {
  const [activeTab, setActiveTab] = useState<ActiveTab>('runs')
  const [lease, setLease] = useState<SandboxLeaseSnapshot>(DEFAULT_LEASE)
  const [pinnedUntilMs, setPinnedUntilMs] = useState<number | undefined>()
  const [pinBusy, setPinBusy] = useState(false)
  const [calls, setCalls] = useState<ObservedCallSummary[]>([])
  const [capabilities, setCapabilities] = useState<InspectorCapabilities>(DEFAULT_CAPS)
  const [liveDetails, setLiveDetails] = useState<Map<string, ObservedCallDetail>>(() => new Map())
  const [sseConnected, setSseConnected] = useState(false)
  const [waking, setWaking] = useState(false)
  const [bannerError, setBannerError] = useState<string | undefined>()
  const [copiedId, setCopiedId] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Cross-view deep links (Runs -> Files/Terminal, Processes -> Files).
  const [requestedFilesDir, setRequestedFilesDir] = useState<string | undefined>()
  const [requestedFilePath, setRequestedFilePath] = useState<string | undefined>()
  const [requestedTerminalSid, setRequestedTerminalSid] = useState<string | undefined>()

  const tabRefs = useRef<Partial<Record<ActiveTab, HTMLButtonElement | null>>>({})
  const currentSid = useMemo(() => (sessionId ? sanitizeSid(sessionId) : undefined), [sessionId])

  const availableSids = useMemo(() => {
    const list: string[] = []
    const seen = new Set<string>()
    for (const call of calls) {
      if (call.sid && !seen.has(call.sid)) {
        seen.add(call.sid)
        list.push(call.sid)
      }
    }
    if (currentSid && !seen.has(currentSid)) {
      seen.add(currentSid)
      list.push(currentSid)
    }
    return list
  }, [calls, currentSid])

  const activeCallCount = useMemo(
    () => calls.reduce((acc, call) => acc + (isActivePhase(call.phase) ? 1 : 0), 0),
    [calls],
  )

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => { window.clearInterval(timer) }
  }, [])

  const cacheDetail = useCallback((detail: ObservedCallDetail) => {
    setLiveDetails((prev) => {
      const next = new Map(prev)
      next.set(detail.callId, detail)
      return next
    })
  }, [])

  const applySseEvent = useCallback((event: InspectorSseEvent) => {
    if (event.type === 'snapshot') {
      setLease(event.data.lease)
      setPinnedUntilMs(event.data.pinnedUntilMs)
      setCalls([...event.data.calls])
      setCapabilities(event.data.capabilities)
      setSseConnected(true)
      setBannerError(undefined)
      return
    }
    if (event.type === 'lease.change') {
      setLease(event.data)
      return
    }
    if (event.type === 'pin.change') {
      setPinnedUntilMs(event.data.pinnedUntilMs)
      return
    }
    if (event.type === 'call.start' || event.type === 'call.phase') {
      const incoming = event.data
      setCalls((prev) => {
        const idx = prev.findIndex(item => item.callId === incoming.callId)
        if (idx === -1) return [incoming, ...prev].slice(0, 200)
        const copy = [...prev]
        copy[idx] = incoming
        return copy
      })
      setLiveDetails((prev) => {
        const existing = prev.get(incoming.callId)
        if (!existing) return prev
        const next = new Map(prev)
        next.set(incoming.callId, { ...existing, ...incoming })
        return next
      })
      return
    }
    if (event.type === 'call.output') {
      const { callId, stream, chunk, timestampMs, outputBytes, outputTruncated } = event.data
      setLiveDetails((prev) => {
        const existing = prev.get(callId)
        if (!existing) return prev
        const next = new Map(prev)
        next.set(callId, {
          ...existing,
          outputBytes,
          outputTruncated,
          output: [...existing.output, { stream, chunk, timestampMs }],
        })
        return next
      })
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let retryTimer: number | undefined
    let activeAbort: AbortController | undefined

    const connect = (): void => {
      if (disposed) return
      activeAbort = new AbortController()
      void inspectorApi.subscribeEvents(activeAbort.signal, applySseEvent).then(
        () => {
          if (disposed) return
          setSseConnected(false)
          retryTimer = window.setTimeout(connect, 2000)
        },
        (error: unknown) => {
          if (disposed || activeAbort?.signal.aborted) return
          setSseConnected(false)
          setBannerError(error instanceof Error ? error.message : String(error))
          retryTimer = window.setTimeout(connect, 3000)
        },
      )
    }
    connect()

    return () => {
      disposed = true
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      activeAbort?.abort()
    }
  }, [applySseEvent])

  async function handleWake(): Promise<void> {
    setWaking(true)
    setBannerError(undefined)
    try {
      await inspectorApi.ensureSandbox()
    } catch (cause) {
      setBannerError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setWaking(false)
    }
  }

  async function handleTogglePin(): Promise<void> {
    const currentlyPinned = pinnedUntilMs !== undefined && pinnedUntilMs > Date.now()
    setPinBusy(true)
    setBannerError(undefined)
    try {
      const res = await inspectorApi.setLeasePin(!currentlyPinned)
      setPinnedUntilMs(res.pinned ? res.pinnedUntilMs : undefined)
    } catch (cause) {
      setBannerError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setPinBusy(false)
    }
  }

  function handleExportDiagnostics(): void {
    const anchor = document.createElement('a')
    anchor.href = inspectorApi.exportDiagnosticsUrl()
    anchor.download = `sandbox-diagnostics-${lease.sandboxId ?? 'idle'}.json`
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  }

  async function copySandboxId(): Promise<void> {
    if (!lease.sandboxId) return
    try {
      await navigator.clipboard.writeText(lease.sandboxId)
      setCopiedId(true)
      window.setTimeout(() => setCopiedId(false), 1500)
    } catch (_error) {
      /* Clipboard permission denied in current context. */
    }
  }

  const selectTab = useCallback((next: ActiveTab) => {
    setActiveTab(next)
    tabRefs.current[next]?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [])

  const handleTabKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const idx = TAB_ORDER.indexOf(activeTab)
    let nextIdx = idx
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % TAB_ORDER.length
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length
    else if (event.key === 'Home') nextIdx = 0
    else if (event.key === 'End') nextIdx = TAB_ORDER.length - 1
    else return
    event.preventDefault()
    const nextTab = TAB_ORDER[nextIdx]!
    selectTab(nextTab)
    tabRefs.current[nextTab]?.focus()
  }

  const handleOpenSessionFiles = useCallback((sid: string) => {
    const userMount = lease.mounts?.user
    if (userMount) {
      setRequestedFilePath(undefined)
      setRequestedFilesDir(`${userMount}/sessions/${sid}`)
    }
    selectTab('files')
  }, [lease.mounts?.user, selectTab])

  const handleOpenFilePath = useCallback((absPath: string) => {
    setRequestedFilePath(absPath)
    selectTab('files')
  }, [selectTab])

  const handleOpenSessionTerminal = useCallback((sid: string) => {
    setRequestedTerminalSid(sid)
    selectTab('terminal')
  }, [selectTab])

  const expiresIn = formatCountdown(lease.expiresAtMs, nowMs)
  const idleReleaseIn = formatCountdown(lease.idleReleaseAtMs, nowMs)
  const isPinned = pinnedUntilMs !== undefined && pinnedUntilMs > nowMs
  const pinCountdown = isPinned ? formatCountdown(pinnedUntilMs, nowMs) : undefined
  const tone = leaseTone(lease.state)

  return (
    <section className="tsi-root" data-transo-sandbox-inspector>
      <header className="tsi-header">
        <div className="tsi-header-main">
          <div className="tsi-header-left">
            <span className="tsi-status-pill" data-tone={tone}>
              <span
                className="tsi-dot"
                data-tone={tone}
                data-pulse={lease.state === 'active' || lease.state === 'provisioning' ? 'true' : undefined}
              />
              <span>Sandbox · {lease.state}</span>
            </span>

            {lease.sandboxId ? (
              <button
                type="button"
                className="tsi-id-chip tsi-mono"
                title={`点击复制完整 sandbox_id: ${lease.sandboxId}（可用于阿里云 SLS 检索）`}
                onClick={() => { void copySandboxId() }}
              >
                <span className="tsi-id-chip-text">{shortId(lease.sandboxId, 14, 6)}</span>
                {copiedId ? <IconCheck size={12} /> : <IconCopy size={12} />}
              </button>
            ) : null}

            {!sseConnected ? (
              <span className="tsi-status-pill" data-tone="warn" role="status">
                事件流重连中
              </span>
            ) : null}
          </div>

          <div className="tsi-header-right">
            <button
              type="button"
              className="tsi-btn tsi-btn-sm"
              aria-pressed={isPinned}
              disabled={pinBusy}
              title={isPinned ? '点击取消手动保活锁定，恢复 90 秒空闲释放' : '锁定沙箱保活 30 分钟，防止调试期间空闲自动释放（不占并发槽）'}
              onClick={() => { void handleTogglePin() }}
              style={isPinned ? { borderColor: 'var(--tsi-accent)', color: 'var(--tsi-accent)', background: 'var(--tsi-accent-soft)' } : undefined}
            >
              <IconPin size={12} />
              <span className="tsi-tabular">{isPinned ? `已保活 ${pinCountdown ?? ''}` : '保活锁定'}</span>
            </button>
            <button
              type="button"
              className="tsi-btn tsi-btn-sm tsi-btn-ghost"
              title="导出脱敏诊断包（JSON，不含任何令牌）"
              onClick={handleExportDiagnostics}
            >
              <IconDownload size={12} />
              <span>导出</span>
            </button>
            {lease.state !== 'active' ? (
              <button type="button" className="tsi-btn tsi-btn-sm tsi-btn-primary" disabled={waking} onClick={() => { void handleWake() }}>
                {waking ? '唤醒中…' : '唤醒沙箱'}
              </button>
            ) : null}
          </div>
        </div>

        <div className="tsi-meta-strip tsi-tabular">
          {lease.templateId ? (
            <span className="tsi-meta-item">模板 <span className="tsi-meta-value tsi-mono">{lease.templateId}</span></span>
          ) : null}
          {expiresIn ? (
            <span className="tsi-meta-item">凭证 <span className="tsi-meta-value tsi-mono">{expiresIn}</span></span>
          ) : null}
          {idleReleaseIn ? (
            <span className="tsi-meta-item">空闲释放 <span className="tsi-meta-value tsi-mono">{idleReleaseIn}</span></span>
          ) : null}
          <span className="tsi-meta-item">活跃调用 <span className="tsi-meta-value">{lease.activeUsers}</span></span>
          <span className="tsi-meta-item">保活锁 <span className="tsi-meta-value">{lease.backgroundJobIds.length}</span></span>
          <span className="tsi-meta-item" title={sseConnected ? 'Host 事件流已连接' : '正在重连 Host 事件流'}>
            <span className="tsi-dot" data-tone={sseConnected ? 'ok' : 'warn'} />
            <span>{sseConnected ? '实时同步' : '离线'}</span>
          </span>
        </div>

        {lease.error ? <div className="tsi-notice" role="alert">{lease.error}</div> : null}
        {bannerError ? <div className="tsi-notice" role="alert">{bannerError}</div> : null}
      </header>

      <div
        className="tsi-tabs"
        role="tablist"
        aria-label="Sandbox 观测分区"
        onKeyDown={handleTabKeyDown}
      >
        <button
          ref={el => { tabRefs.current.runs = el }}
          id="tsi-tab-runs"
          type="button"
          role="tab"
          aria-selected={activeTab === 'runs'}
          tabIndex={activeTab === 'runs' ? 0 : -1}
          className="tsi-tab"
          onClick={() => selectTab('runs')}
        >
          <IconActivity size={14} />
          <span>执行流</span>
          <span className="tsi-tab-count tsi-tabular" data-tone={activeCallCount > 0 ? 'info' : undefined}>
            {calls.length}
          </span>
        </button>

        <button
          ref={el => { tabRefs.current.terminal = el }}
          id="tsi-tab-terminal"
          type="button"
          role="tab"
          aria-selected={activeTab === 'terminal'}
          tabIndex={activeTab === 'terminal' ? 0 : -1}
          className="tsi-tab"
          onClick={() => selectTab('terminal')}
        >
          <IconTerminal size={14} />
          <span>终端</span>
        </button>

        <button
          ref={el => { tabRefs.current.processes = el }}
          id="tsi-tab-processes"
          type="button"
          role="tab"
          aria-selected={activeTab === 'processes'}
          tabIndex={activeTab === 'processes' ? 0 : -1}
          className="tsi-tab"
          onClick={() => selectTab('processes')}
        >
          <IconCpu size={14} />
          <span>进程与指标</span>
        </button>

        <button
          ref={el => { tabRefs.current.files = el }}
          id="tsi-tab-files"
          type="button"
          role="tab"
          aria-selected={activeTab === 'files'}
          tabIndex={activeTab === 'files' ? 0 : -1}
          className="tsi-tab"
          onClick={() => selectTab('files')}
        >
          <IconFolder size={14} />
          <span>文件</span>
        </button>
      </div>

      <div className="tsi-body">
        <div
          role="tabpanel"
          aria-labelledby="tsi-tab-runs"
          className="tsi-tabpanel"
          hidden={activeTab !== 'runs'}
        >
          {activeTab === 'runs' ? (
            <RunsView
              calls={calls}
              currentSid={currentSid}
              liveDetails={liveDetails}
              onCacheDetail={cacheDetail}
              onOpenSessionFiles={handleOpenSessionFiles}
              onOpenSessionTerminal={handleOpenSessionTerminal}
            />
          ) : null}
        </div>

        <div
          role="tabpanel"
          aria-labelledby="tsi-tab-terminal"
          className="tsi-tabpanel"
          hidden={activeTab !== 'terminal'}
        >
          <TerminalView
            lease={lease}
            availableSids={availableSids}
            requestedSid={requestedTerminalSid}
            enabled={capabilities.enableInteractivePty}
          />
        </div>

        <div
          role="tabpanel"
          aria-labelledby="tsi-tab-processes"
          className="tsi-tabpanel"
          hidden={activeTab !== 'processes'}
        >
          {activeTab === 'processes' ? (
            <ProcessesView
              lease={lease}
              canKill={capabilities.enableProcessKill}
              onOpenFilePath={handleOpenFilePath}
            />
          ) : null}
        </div>

        <div
          role="tabpanel"
          aria-labelledby="tsi-tab-files"
          className="tsi-tabpanel"
          hidden={activeTab !== 'files'}
        >
          {activeTab === 'files' ? (
            <FilesView
              lease={lease}
              availableSids={availableSids}
              requestedDir={requestedFilesDir}
              requestedFile={requestedFilePath}
            />
          ) : null}
        </div>
      </div>
    </section>
  )
}
