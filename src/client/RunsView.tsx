/** Live Sandbox/Worker call explorer with smart filtering, clean labels, and partitioned output/script/phase views. */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type { ObservedCallDetail, ObservedCallSummary, WorkerRunPhase } from '../shared/protocol.ts'
import { inspectorApi } from './api.ts'
import {
  extractUserScript,
  formatBytes,
  formatDurationMs,
  isActivePhase,
  parseCallLabel,
  shortId,
  type CallCategory,
} from './format.ts'
import { IconCheck, IconCopy, IconFolder, IconSearch, IconTerminal } from './icons.tsx'

export interface RunsViewProps {
  readonly calls: readonly ObservedCallSummary[]
  readonly currentSid?: string | undefined
  readonly liveDetails: ReadonlyMap<string, ObservedCallDetail>
  readonly onCacheDetail: (detail: ObservedCallDetail) => void
  readonly onOpenSessionFiles: (sid: string) => void
  readonly onOpenSessionTerminal: (sid: string) => void
}

type CategoryFilter = 'all' | CallCategory | 'attention'
type DetailTab = 'output' | 'script' | 'phases'
type StreamFilter = 'all' | 'stdout' | 'stderr'

function phaseTone(phase: WorkerRunPhase): 'ok' | 'warn' | 'err' | 'info' | undefined {
  if (phase === 'succeeded') return 'ok'
  if (phase === 'failed' || phase === 'cancelled') return 'err'
  if (phase === 'running' || phase === 'uploading' || phase === 'downloading') return 'info'
  if (phase === 'queued' || phase === 'preparing' || phase === 'probing') return 'warn'
  return undefined
}

function stderrSeverity(text: string): 'warn' | 'error' {
  if (/Traceback \(most recent call last\)|Error:|Exception:|FATAL|CRITICAL/i.test(text)) {
    return 'error'
  }
  return 'warn'
}

export function RunsView({
  calls,
  currentSid,
  liveDetails,
  onCacheDetail,
  onOpenSessionFiles,
  onOpenSessionTerminal,
}: RunsViewProps): ReactNode {
  const searchInputId = useId()
  const sidSelectId = useId()
  const [query, setQuery] = useState('')
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all')
  const [sidFilter, setSidFilter] = useState<string>('all')
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [detailTab, setDetailTab] = useState<DetailTab>('output')
  const [scriptViewMode, setScriptViewMode] = useState<'user' | 'wrapper'>('user')
  const [streamFilter, setStreamFilter] = useState<StreamFilter>('all')
  const [wrapLines, setWrapLines] = useState(true)
  const [autoFollow, setAutoFollow] = useState(true)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [detailError, setDetailError] = useState<string | undefined>()
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const logContainerRef = useRef<HTMLPreElement | null>(null)

  const parsedCalls = useMemo(
    () => calls.map(call => ({ call, meta: parseCallLabel(call) })),
    [calls],
  )

  const distinctSids = useMemo(() => {
    const sids: string[] = []
    const seen = new Set<string>()
    if (currentSid) {
      seen.add(currentSid)
      sids.push(currentSid)
    }
    for (const call of calls) {
      if (call.sid && !seen.has(call.sid)) {
        seen.add(call.sid)
        sids.push(call.sid)
      }
    }
    return sids
  }, [calls, currentSid])

  const counts = useMemo(() => {
    let script = 0
    let transfer = 0
    let probe = 0
    let attention = 0
    let failed = 0
    let scriptMs = 0
    let transferMs = 0
    let probeMs = 0
    let queueTotalMs = 0
    let queueCount = 0
    for (const { call, meta } of parsedCalls) {
      const dur = Math.max(0, call.timing?.totalMs ?? ((call.finishedAtMs ?? call.updatedAtMs) - call.startedAtMs))
      if (meta.category === 'script') { script++; scriptMs += dur }
      else if (meta.category === 'transfer') { transfer++; transferMs += dur }
      else { probe++; probeMs += dur }
      if (isActivePhase(call.phase) || call.phase === 'failed') attention++
      if (call.phase === 'failed') failed++
      if (call.timing) {
        queueTotalMs += call.timing.queueMs
        queueCount++
      }
    }
    return {
      all: parsedCalls.length,
      script,
      transfer,
      probe,
      attention,
      failed,
      scriptMs,
      transferMs,
      probeMs,
      avgQueueMs: queueCount > 0 ? queueTotalMs / queueCount : 0,
    }
  }, [parsedCalls])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return parsedCalls.filter(({ call, meta }) => {
      if (sidFilter !== 'all' && call.sid !== sidFilter) return false
      if (categoryFilter === 'attention') {
        if (!isActivePhase(call.phase) && call.phase !== 'failed') return false
      } else if (categoryFilter !== 'all' && meta.category !== categoryFilter) {
        return false
      }
      if (!q) return true
      return (
        call.label.toLowerCase().includes(q)
        || meta.displayName.toLowerCase().includes(q)
        || call.operation.toLowerCase().includes(q)
        || (call.sid?.toLowerCase().includes(q) ?? false)
        || (call.error?.toLowerCase().includes(q) ?? false)
      )
    })
  }, [parsedCalls, query, categoryFilter, sidFilter])

  const effectiveSelectedId = selectedId && filtered.some(item => item.call.callId === selectedId)
    ? selectedId
    : filtered[0]?.call.callId

  const selectedItem = effectiveSelectedId
    ? filtered.find(item => item.call.callId === effectiveSelectedId)
    : undefined
  const selectedSummary = selectedItem?.call
  const detail = effectiveSelectedId ? liveDetails.get(effectiveSelectedId) : undefined

  // Default to phases tab for artifact transfers with no output/script, and output tab for runnable calls.
  useEffect(() => {
    if (!selectedSummary) return
    if (selectedSummary.operation === 'put_and_run' || selectedSummary.operation === 'exec') {
      setDetailTab('output')
    } else if (selectedSummary.outputBytes === 0 && !selectedSummary.hasScriptPreview) {
      setDetailTab('phases')
    }
  }, [effectiveSelectedId, selectedSummary?.operation])

  useEffect(() => {
    if (!effectiveSelectedId) return
    if (liveDetails.has(effectiveSelectedId)) return
    const controller = new AbortController()
    setLoadingDetail(true)
    setDetailError(undefined)
    void inspectorApi.getCallDetail(effectiveSelectedId, controller.signal).then(
      (fetched) => {
        onCacheDetail(fetched)
        setLoadingDetail(false)
      },
      (error: unknown) => {
        if (controller.signal.aborted) return
        setDetailError(error instanceof Error ? error.message : String(error))
        setLoadingDetail(false)
      },
    )
    return () => { controller.abort() }
  }, [effectiveSelectedId, liveDetails, onCacheDetail])

  // Auto-scroll live output when follow mode is enabled.
  useEffect(() => {
    if (!autoFollow || detailTab !== 'output') return
    const el = logContainerRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [autoFollow, detailTab, detail?.output.length, detail?.outputBytes])

  async function copyText(key: string, value: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(cur => (cur === key ? null : cur)), 1500)
    } catch (_error) {
      /* Clipboard unavailable in current context. */
    }
  }

  const filteredOutput = useMemo(() => {
    if (!detail) return []
    if (streamFilter === 'all') return detail.output
    return detail.output.filter(chunk => chunk.stream === streamFilter)
  }, [detail, streamFilter])

  const extractedScript = useMemo(
    () => (detail ? extractUserScript(detail) : { hasWrapper: false }),
    [detail],
  )
  const displayedScript = scriptViewMode === 'wrapper' && extractedScript.wrapperScript !== undefined
    ? extractedScript.wrapperScript
    : (extractedScript.userScript ?? extractedScript.wrapperScript)

  return (
    <div className="tsi-split">
      <div className="tsi-pane-left">
        <div className="tsi-filter-bar">
          <div className="tsi-search-row">
            <div className="tsi-search-box">
              <label htmlFor={searchInputId} className="tsi-sr-only">搜索调用</label>
              <IconSearch size={13} className="tsi-search-icon" />
              <input
                id={searchInputId}
                type="search"
                className="tsi-input tsi-search-input"
                placeholder="筛选脚本、产物、sid 或报错…"
                value={query}
                onChange={e => setQuery(e.target.value)}
              />
            </div>
            {distinctSids.length > 0 ? (
              <>
                <label htmlFor={sidSelectId} className="tsi-sr-only">按会话筛选</label>
                <select
                  id={sidSelectId}
                  className="tsi-select tsi-mono"
                  style={{ maxWidth: 146 }}
                  value={sidFilter}
                  onChange={e => setSidFilter(e.target.value)}
                >
                  <option value="all">全部会话 ({distinctSids.length})</option>
                  {distinctSids.map(sid => (
                    <option key={sid} value={sid}>
                      {sid === currentSid ? `当前: ${shortId(sid, 8, 4)}` : shortId(sid, 10, 4)}
                    </option>
                  ))}
                </select>
              </>
            ) : null}
          </div>

          <div className="tsi-chip-list" role="group" aria-label="按调用类型筛选">
            <button
              type="button"
              className="tsi-chip"
              data-active={categoryFilter === 'all'}
              onClick={() => setCategoryFilter('all')}
            >
              全部 <span className="tsi-tabular">{counts.all}</span>
            </button>
            <button
              type="button"
              className="tsi-chip"
              data-active={categoryFilter === 'script'}
              onClick={() => setCategoryFilter('script')}
            >
              分析脚本 <span className="tsi-tabular">{counts.script}</span>
            </button>
            <button
              type="button"
              className="tsi-chip"
              data-active={categoryFilter === 'transfer'}
              onClick={() => setCategoryFilter('transfer')}
            >
              产物/输入 <span className="tsi-tabular">{counts.transfer}</span>
            </button>
            <button
              type="button"
              className="tsi-chip"
              data-active={categoryFilter === 'probe'}
              onClick={() => setCategoryFilter('probe')}
            >
              探针/查询 <span className="tsi-tabular">{counts.probe}</span>
            </button>
            {counts.attention > 0 ? (
              <button
                type="button"
                className="tsi-chip"
                data-active={categoryFilter === 'attention'}
                onClick={() => setCategoryFilter('attention')}
              >
                运行/失败 <span className="tsi-tabular">{counts.attention}</span>
              </button>
            ) : null}
          </div>

          {counts.all > 0 ? (
            <div className="tsi-meta-strip tsi-tabular" aria-label="耗时分布统计">
              <span className="tsi-meta-item">脚本 <span className="tsi-meta-value">{formatDurationMs(counts.scriptMs)}</span></span>
              <span className="tsi-meta-item">传输 <span className="tsi-meta-value">{formatDurationMs(counts.transferMs)}</span></span>
              <span className="tsi-meta-item">探针 <span className="tsi-meta-value">{formatDurationMs(counts.probeMs)}</span></span>
              {counts.avgQueueMs > 1 ? (
                <span className="tsi-meta-item">均排队 <span className="tsi-meta-value">{formatDurationMs(counts.avgQueueMs)}</span></span>
              ) : null}
              {counts.failed > 0 ? (
                <span className="tsi-meta-item" style={{ color: 'var(--tsi-err)' }}>失败 {counts.failed}</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="tsi-list-scroll tsi-scroll">
          {filtered.length === 0 ? (
            <div className="tsi-empty">
              <span>{calls.length === 0 ? '暂无 Worker / Sandbox 调用记录' : '当前筛选条件下没有匹配的调用'}</span>
              {calls.length > 0 ? (
                <button
                  type="button"
                  className="tsi-btn tsi-btn-sm"
                  onClick={() => {
                    setQuery('')
                    setCategoryFilter('all')
                    setSidFilter('all')
                  }}
                >
                  重置筛选
                </button>
              ) : null}
            </div>
          ) : (
            filtered.map(({ call, meta }) => {
              const durationMs = call.timing?.totalMs
                ?? ((call.finishedAtMs ?? call.updatedAtMs) - call.startedAtMs)
              const running = isActivePhase(call.phase)
              return (
                <button
                  key={call.callId}
                  type="button"
                  className="tsi-row"
                  data-selected={call.callId === effectiveSelectedId}
                  onClick={() => setSelectedId(call.callId)}
                >
                  <div className="tsi-row-top">
                    <div className="tsi-row-title-wrap">
                      <span className="tsi-row-title tsi-mono" title={call.label}>
                        {meta.displayName}
                      </span>
                      {meta.tag ? <span className="tsi-tag">{meta.tag}</span> : null}
                    </div>
                    <span className="tsi-badge" data-tone={phaseTone(call.phase)}>
                      {running ? <span className="tsi-dot" data-tone="info" data-pulse="true" /> : null}
                      {call.phase}
                    </span>
                  </div>
                  <div className="tsi-row-sub tsi-tabular">
                    <span>{call.operation}</span>
                    <span>·</span>
                    <span>{formatDurationMs(durationMs)}</span>
                    {call.exitCode !== undefined ? <><span>·</span><span>exit {call.exitCode}</span></> : null}
                    {call.transferredBytes !== undefined ? <><span>·</span><span>{formatBytes(call.transferredBytes)}</span></> : null}
                    {call.sid ? <><span>·</span><span className="tsi-mono">{shortId(call.sid, 8, 0)}</span></> : null}
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>

      <div className="tsi-pane-right">
        {!selectedSummary || !selectedItem ? (
          <div className="tsi-empty">在左侧选择一次调用查看输出、脚本源码与阶段时间线</div>
        ) : (
          <>
            <div className="tsi-detail-header">
              <div className="tsi-detail-title-row">
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="tsi-detail-title tsi-mono">{selectedItem.meta.displayName}</div>
                  <div className="tsi-meta-strip" style={{ marginTop: 3 }}>
                    <span className="tsi-meta-item tsi-mono">{selectedSummary.callId}</span>
                    <span className="tsi-meta-item">{selectedSummary.operation} ({selectedSummary.kind})</span>
                    {selectedSummary.label !== selectedItem.meta.displayName ? (
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm tsi-btn-ghost tsi-mono"
                        onClick={() => { void copyText('raw-label', selectedSummary.label) }}
                        title={selectedSummary.label}
                      >
                        {copiedKey === 'raw-label' ? <IconCheck /> : <IconCopy />}
                        <span>{copiedKey === 'raw-label' ? '已复制完整文件名' : '完整名'}</span>
                      </button>
                    ) : null}
                    {selectedSummary.transferredBytes !== undefined ? (
                      <span className="tsi-meta-item">传输 <span className="tsi-meta-value tsi-tabular">{formatBytes(selectedSummary.transferredBytes)}</span></span>
                    ) : null}
                  </div>
                </div>
                <span className="tsi-badge" data-tone={phaseTone(selectedSummary.phase)}>
                  {selectedSummary.phase}
                  {selectedSummary.exitCode !== undefined ? ` (${selectedSummary.exitCode})` : ''}
                </span>
              </div>

              {selectedSummary.sid ? (
                <div className="tsi-detail-actions">
                  <span className="tsi-meta-item tsi-mono" style={{ fontSize: 11, color: 'var(--tsi-ink-secondary)' }}>
                    sid: {selectedSummary.sid}
                  </span>
                  <button
                    type="button"
                    className="tsi-btn tsi-btn-sm"
                    onClick={() => onOpenSessionFiles(selectedSummary.sid!)}
                  >
                    <IconFolder size={12} />
                    <span>查看会话文件</span>
                  </button>
                  <button
                    type="button"
                    className="tsi-btn tsi-btn-sm"
                    onClick={() => onOpenSessionTerminal(selectedSummary.sid!)}
                  >
                    <IconTerminal size={12} />
                    <span>在会话开终端</span>
                  </button>
                </div>
              ) : null}

              {selectedSummary.error ? (
                <div className="tsi-notice" role="alert">{selectedSummary.error}</div>
              ) : null}

              {selectedSummary.timing ? <TimingWaterfall timing={selectedSummary.timing} /> : null}
            </div>

            <div className="tsi-subtabs">
              <div className="tsi-subtab-list" role="tablist" aria-label="调用详情视图">
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'output'}
                  className="tsi-subtab"
                  onClick={() => setDetailTab('output')}
                >
                  实时输出 ({formatBytes(selectedSummary.outputBytes)})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'script'}
                  className="tsi-subtab"
                  disabled={!selectedSummary.hasScriptPreview && detail?.scriptPreview === undefined}
                  onClick={() => setDetailTab('script')}
                >
                  脚本源码
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'phases'}
                  className="tsi-subtab"
                  onClick={() => setDetailTab('phases')}
                >
                  阶段时间线 ({detail?.phases.length ?? 1})
                </button>
              </div>
            </div>

            <div className="tsi-detail-content">
              {loadingDetail && !detail ? (
                <div className="tsi-empty">正在加载调用详情…</div>
              ) : detailError && !detail ? (
                <div style={{ padding: 14 }}>
                  <div className="tsi-notice" role="alert">{detailError}</div>
                </div>
              ) : detailTab === 'output' ? (
                <>
                  <div className="tsi-log-toolbar">
                    <div className="tsi-chip-list" role="group" aria-label="输出流筛选">
                      {(['all', 'stdout', 'stderr'] as const).map(mode => (
                        <button
                          key={mode}
                          type="button"
                          className="tsi-chip"
                          data-active={streamFilter === mode}
                          onClick={() => setStreamFilter(mode)}
                        >
                          {mode === 'all' ? '全部流' : mode}
                        </button>
                      ))}
                      {detail?.outputTruncated ? <span className="tsi-tag">已截断头部</span> : null}
                    </div>
                    <div className="tsi-detail-actions">
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm"
                        aria-pressed={wrapLines}
                        onClick={() => setWrapLines(v => !v)}
                      >
                        {wrapLines ? '自动换行: 开' : '自动换行: 关'}
                      </button>
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm"
                        aria-pressed={autoFollow}
                        onClick={() => setAutoFollow(v => !v)}
                      >
                        {autoFollow ? '跟随底部: 开' : '跟随底部: 关'}
                      </button>
                      <button
                        type="button"
                        className="tsi-btn tsi-btn-sm"
                        disabled={!detail || filteredOutput.length === 0}
                        onClick={() => {
                          if (!detail) return
                          void copyText('output', filteredOutput.map(c => c.chunk).join(''))
                        }}
                      >
                        {copiedKey === 'output' ? <IconCheck /> : <IconCopy />}
                        <span>{copiedKey === 'output' ? '已复制' : '复制输出'}</span>
                      </button>
                    </div>
                  </div>
                  <pre
                    ref={logContainerRef}
                    className="tsi-log-area tsi-scroll"
                    data-wrap={String(wrapLines)}
                  >
                    {filteredOutput.length === 0 ? (
                      <span style={{ color: 'var(--tsi-ink-tertiary)' }}>
                        {isActivePhase(selectedSummary.phase) ? '等待远端输出流…' : '(无输出)'}
                      </span>
                    ) : (
                      filteredOutput.map((chunk, idx) =>
                        chunk.stream === 'stderr' ? (
                          <span
                            key={idx}
                            className="tsi-chunk-stderr"
                            data-severity={stderrSeverity(chunk.chunk)}
                          >
                            {chunk.chunk}
                          </span>
                        ) : (
                          <span key={idx}>{chunk.chunk}</span>
                        ),
                      )
                    )}
                  </pre>
                </>
              ) : detailTab === 'script' ? (
                <>
                  <div className="tsi-log-toolbar">
                    <div className="tsi-chip-list">
                      {extractedScript.hasWrapper && extractedScript.userScript !== undefined ? (
                        <>
                          <button
                            type="button"
                            className="tsi-chip"
                            data-active={scriptViewMode === 'user'}
                            onClick={() => setScriptViewMode('user')}
                          >
                            业务脚本
                          </button>
                          <button
                            type="button"
                            className="tsi-chip"
                            data-active={scriptViewMode === 'wrapper'}
                            onClick={() => setScriptViewMode('wrapper')}
                          >
                            完整看门狗
                          </button>
                        </>
                      ) : (
                        <span className="tsi-meta-item">
                          {extractedScript.hasWrapper
                            ? '看门狗包装脚本（原业务代码超出截断上限，重跑后可直看业务源码）'
                            : '上传至 Sandbox 执行的脚本源码'}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="tsi-btn tsi-btn-sm"
                      disabled={!displayedScript}
                      onClick={() => {
                        if (displayedScript) void copyText('script', displayedScript)
                      }}
                    >
                      {copiedKey === 'script' ? <IconCheck /> : <IconCopy />}
                      <span>{copiedKey === 'script' ? '已复制' : '复制源码'}</span>
                    </button>
                  </div>
                  <pre className="tsi-log-area tsi-scroll" data-wrap="false">
                    {displayedScript ?? '(该操作无脚本源码)'}
                  </pre>
                </>
              ) : (
                <div className="tsi-timeline tsi-scroll">
                  {(detail?.phases ?? [{ phase: selectedSummary.phase, timestampMs: selectedSummary.updatedAtMs }]).map((entry, idx, arr) => {
                    const prev = idx > 0 ? arr[idx - 1] : undefined
                    const deltaMs = prev ? entry.timestampMs - prev.timestampMs : 0
                    const timeStr = new Date(entry.timestampMs).toLocaleTimeString('zh-CN', { hour12: false })
                    return (
                      <div key={`${entry.phase}-${idx}`} className="tsi-timeline-item">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span className="tsi-badge" data-tone={phaseTone(entry.phase)}>{entry.phase}</span>
                          {entry.exitCode !== undefined ? <span className="tsi-mono" style={{ fontSize: 11 }}>exit={entry.exitCode}</span> : null}
                          {entry.transferredBytes !== undefined ? <span className="tsi-tabular" style={{ fontSize: 11 }}>{formatBytes(entry.transferredBytes)}</span> : null}
                          {entry.error ? <span style={{ color: 'var(--tsi-err)', fontSize: 11 }}>{entry.error}</span> : null}
                        </div>
                        <div className="tsi-meta-strip tsi-tabular tsi-mono">
                          {idx > 0 ? <span>+{formatDurationMs(deltaMs)}</span> : <span>起点</span>}
                          <span>{timeStr}</span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}

function TimingWaterfall({ timing }: { readonly timing: NonNullable<ObservedCallSummary['timing']> }): ReactNode {
  const total = Math.max(1, timing.totalMs)
  const segments = [
    { key: 'queue', label: '排队', ms: timing.queueMs, color: 'var(--dsw-static-neutral-400, #94a3b8)' },
    { key: 'prepare', label: '准备', ms: timing.prepareMs, color: 'var(--dsw-static-amber-500, #f59e0b)' },
    { key: 'upload', label: '上传', ms: timing.uploadMs, color: 'var(--dsw-static-deepseek-500, #4176e6)' },
    { key: 'run', label: '执行', ms: timing.runMs, color: 'var(--dsw-static-green-500, #22c55e)' },
  ]
  return (
    <div className="tsi-timing-wrap">
      <div className="tsi-timing-bar" aria-label="阶段耗时分布">
        {segments.map(seg => (
          <div
            key={seg.key}
            title={`${seg.label}: ${formatDurationMs(seg.ms)}`}
            style={{ width: `${Math.max(1.5, (seg.ms / total) * 100)}%`, background: seg.color }}
          />
        ))}
      </div>
      <div className="tsi-timing-legend tsi-tabular">
        {segments.map(seg => (
          <span key={seg.key}>
            <span className="tsi-legend-dot" style={{ background: seg.color }} />
            {seg.label} {formatDurationMs(seg.ms)}
          </span>
        ))}
        <span style={{ color: 'var(--dsw-alias-label-primary, inherit)', fontWeight: 500 }}>
          总计 {formatDurationMs(timing.totalMs)}
        </span>
      </div>
    </div>
  )
}
