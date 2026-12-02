/** Sandbox resource gauges with sparklines, active-only polling, envd commands, detached jobs, run slots, and checkpoints. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  BiotechStateResponse,
  ProcessesResponse,
  RemoteBackgroundJobEntry,
  SandboxLeaseSnapshot,
  SandboxMetricsResponse,
} from '../shared/protocol.ts'
import { inspectorApi } from './api.ts'
import { formatBytes, shortId } from './format.ts'
import { IconFile, IconLock, IconRefresh } from './icons.tsx'

export interface ProcessesViewProps {
  readonly lease: SandboxLeaseSnapshot
  readonly canKill: boolean
  readonly onOpenFilePath: (absPath: string) => void
}

interface MetricSample {
  readonly cpuPct?: number | undefined
  readonly memPct?: number | undefined
}

const MAX_SAMPLES = 40

function pctOf(used?: number, total?: number): number | undefined {
  if (used === undefined || total === undefined || total <= 0) return undefined
  return Math.min(100, Math.max(0, (used / total) * 100))
}

function Sparkline({
  values,
  tone = 'accent',
  label,
}: {
  readonly values: readonly number[]
  readonly tone?: 'accent' | 'warn' | 'err'
  readonly label: string
}): ReactNode {
  if (values.length < 2) return null
  const width = 140
  const height = 28
  const pad = 2
  const maxVal = Math.max(100, ...values)
  const stepX = (width - pad * 2) / Math.max(1, values.length - 1)
  const coords = values.map((v, idx) => {
    const x = pad + idx * stepX
    const ratio = Math.min(1, Math.max(0, v / maxVal))
    const y = height - pad - ratio * (height - pad * 2)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const linePoints = coords.join(' ')
  const areaPoints = `${pad.toFixed(1)},${(height - pad).toFixed(1)} ${linePoints} ${(pad + (values.length - 1) * stepX).toFixed(1)},${(height - pad).toFixed(1)}`

  return (
    <svg
      className="tsi-sparkline"
      data-tone={tone}
      viewBox={`0 0 ${String(width)} ${String(height)}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={label}
    >
      <polygon className="tsi-sparkline-area" points={areaPoints} />
      <polyline className="tsi-sparkline-line" points={linePoints} />
    </svg>
  )
}

export function ProcessesView({ lease, canKill, onOpenFilePath }: ProcessesViewProps): ReactNode {
  const pollSelectId = useId()
  const [processes, setProcesses] = useState<ProcessesResponse | undefined>()
  const [metrics, setMetrics] = useState<SandboxMetricsResponse | undefined>()
  const [biotech, setBiotech] = useState<BiotechStateResponse | undefined>()
  const [samples, setSamples] = useState<MetricSample[]>([])
  const [pollIntervalMs, setPollIntervalMs] = useState<number>(5000)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [confirmKillPid, setConfirmKillPid] = useState<number | null>(null)
  const [killingPid, setKillingPid] = useState<number | null>(null)
  const [confirmKillJobKey, setConfirmKillJobKey] = useState<string | null>(null)
  const [killingJobKey, setKillingJobKey] = useState<string | null>(null)

  const [attachedPid, setAttachedPid] = useState<number | null>(null)
  const [attachLines, setAttachLines] = useState<Array<{ stream: 'stdout' | 'stderr' | 'sys'; text: string }>>([])
  const attachAbortRef = useRef<AbortController | null>(null)
  const inFlightRef = useRef(false)
  const lastSandboxIdRef = useRef<string | undefined>(lease.sandboxId)

  useEffect(() => {
    if (lastSandboxIdRef.current !== lease.sandboxId) {
      lastSandboxIdRef.current = lease.sandboxId
      setSamples([])
    }
  }, [lease.sandboxId])

  const refresh = useCallback(async (silent = false) => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    if (!silent) setLoading(true)
    setError(undefined)
    try {
      const [procRes, metricRes, biotechRes] = await Promise.all([
        inspectorApi.listProcesses(undefined),
        inspectorApi.getMetrics(),
        inspectorApi.getBiotechState(undefined),
      ])
      setProcesses(procRes)
      setMetrics(metricRes)
      setBiotech(biotechRes)
      if (metricRes.active) {
        const nextCpu = metricRes.cpuUsedPct
        const nextMem = pctOf(metricRes.memUsedBytes, metricRes.memTotalBytes)
        if (nextCpu !== undefined || nextMem !== undefined) {
          setSamples(prev => [...prev.slice(-(MAX_SAMPLES - 1)), { cpuPct: nextCpu, memPct: nextMem }])
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      inFlightRef.current = false
      if (!silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh(false)
    return () => {
      attachAbortRef.current?.abort()
      attachAbortRef.current = null
    }
  }, [refresh])

  // Active-only auto-refresh: never wakes an idle sandbox, and pauses in hidden browser tabs.
  useEffect(() => {
    if (pollIntervalMs <= 0 || lease.state !== 'active') return
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void refresh(true)
    }, pollIntervalMs)
    return () => {
      window.clearInterval(timer)
    }
  }, [pollIntervalMs, lease.state, refresh])

  function startAttach(pid: number): void {
    attachAbortRef.current?.abort()
    const abort = new AbortController()
    attachAbortRef.current = abort
    setAttachedPid(pid)
    setAttachLines([{ stream: 'sys', text: `[已 Attach PID ${String(pid)}；断开不会终止远端进程]\n` }])
    void inspectorApi.attachProcess(pid, abort.signal, (event) => {
      if (event.type === 'output') {
        setAttachLines(prev => [...prev.slice(-400), { stream: event.stream, text: event.chunk }])
      } else if (event.type === 'end') {
        const msg = event.error
          ? `[Attach 结束：${event.error}]\n`
          : `[进程已结束，退出码 ${String(event.exitCode ?? '未知')}]\n`
        setAttachLines(prev => [...prev, { stream: 'sys', text: msg }])
      } else if (event.type === 'error') {
        setAttachLines(prev => [...prev, { stream: 'stderr', text: `[错误] ${event.message}\n` }])
      }
    }).catch((cause: unknown) => {
      if (abort.signal.aborted) return
      setAttachLines(prev => [...prev, { stream: 'stderr', text: `[连接中断] ${cause instanceof Error ? cause.message : String(cause)}\n` }])
    })
  }

  function stopAttach(): void {
    attachAbortRef.current?.abort()
    attachAbortRef.current = null
    setAttachedPid(null)
  }

  async function confirmKill(pid: number): Promise<void> {
    setKillingPid(pid)
    setError(undefined)
    try {
      await inspectorApi.killProcess(pid)
      setConfirmKillPid(null)
      await refresh(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setKillingPid(null)
    }
  }

  async function confirmKillJob(job: RemoteBackgroundJobEntry): Promise<void> {
    const key = `${job.sid}:${job.jobId}`
    setKillingJobKey(key)
    setError(undefined)
    try {
      const res = await inspectorApi.killBackgroundJob({
        sid: job.sid,
        jobId: job.jobId,
        ...(job.pid !== undefined ? { pid: job.pid } : {}),
        ...(job.pgid !== undefined ? { pgid: job.pgid } : {}),
      })
      if (!res.killed && res.reason) {
        setError(`未能终止作业 ${job.jobId}：${res.reason}`)
      }
      setConfirmKillJobKey(null)
      await refresh(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setKillingJobKey(null)
    }
  }

  const memPct = pctOf(metrics?.memUsedBytes, metrics?.memTotalBytes)
  const diskPct = pctOf(metrics?.diskUsedBytes, metrics?.diskTotalBytes)
  const cpuPct = metrics?.cpuUsedPct

  const cpuSeries = useMemo(
    () => samples.map(s => s.cpuPct).filter((v): v is number => v !== undefined),
    [samples],
  )
  const memSeries = useMemo(
    () => samples.map(s => s.memPct).filter((v): v is number => v !== undefined),
    [samples],
  )

  const lockedSlotCount = useMemo(
    () => (biotech?.slots ?? []).reduce((acc, slot) => acc + (slot.locked ? 1 : 0), 0),
    [biotech?.slots],
  )

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="tsi-toolbar">
        <span className="tsi-meta-item">
          {processes?.active
            ? <>活跃实例 <span className="tsi-meta-value tsi-mono">{processes.sandboxId}</span></>
            : '当前无活跃 Sandbox 实例（只读查询不会自动拉起）'}
        </span>
        <div className="tsi-detail-actions">
          <label htmlFor={pollSelectId} className="tsi-sr-only">自动刷新频率</label>
          <select
            id={pollSelectId}
            className="tsi-select tsi-tabular"
            value={pollIntervalMs}
            title="仅在 Sandbox 处于 active 且页面可见时自动刷新，不会唤醒空闲沙箱"
            onChange={(e) => setPollIntervalMs(Number(e.target.value))}
          >
            <option value={0}>自动刷新: 手动</option>
            <option value={3000}>自动刷新: 3s</option>
            <option value={5000}>自动刷新: 5s</option>
            <option value={10000}>自动刷新: 10s</option>
          </select>
          <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => { void refresh(false) }} disabled={loading}>
            <IconRefresh />
            <span>{loading ? '刷新中…' : '刷新'}</span>
          </button>
        </div>
      </div>

      <div className="tsi-list-scroll tsi-scroll" style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error ? <div className="tsi-notice" role="alert">{error}</div> : null}

        <section className="tsi-section">
          <div className="tsi-section-header">
            <span className="tsi-section-title">容器资源 ({metrics?.source ?? 'none'})</span>
            {samples.length > 1 ? (
              <span className="tsi-meta-item tsi-tabular">最近 {samples.length} 次采样</span>
            ) : null}
          </div>
          <div className="tsi-card-grid">
            <div className="tsi-card">
              <div className="tsi-section-header">
                <span className="tsi-section-title">CPU</span>
                {metrics?.cpuCount !== undefined ? <span className="tsi-tag tsi-tabular">{metrics.cpuCount} vCPU</span> : null}
              </div>
              <span className="tsi-card-value tsi-mono tsi-tabular">
                {cpuPct !== undefined ? `${cpuPct.toFixed(1)}%` : metrics?.cpuCount !== undefined ? `${metrics.cpuCount} cores` : '—'}
              </span>
              {cpuPct !== undefined ? (
                <div className="tsi-meter">
                  <div className="tsi-meter-fill" style={{ width: `${Math.min(100, cpuPct)}%` }} data-warn={cpuPct >= 75} data-high={cpuPct >= 90} />
                </div>
              ) : null}
              <Sparkline
                values={cpuSeries}
                tone={cpuPct !== undefined && cpuPct >= 90 ? 'err' : cpuPct !== undefined && cpuPct >= 75 ? 'warn' : 'accent'}
                label="CPU 使用率趋势"
              />
            </div>

            <div className="tsi-card">
              <div className="tsi-section-header">
                <span className="tsi-section-title">内存</span>
                {memPct !== undefined ? <span className="tsi-tag tsi-tabular">{memPct.toFixed(0)}%</span> : null}
              </div>
              <span className="tsi-card-value tsi-mono tsi-tabular">{formatBytes(metrics?.memUsedBytes)}</span>
              {memPct !== undefined ? (
                <div className="tsi-meter">
                  <div className="tsi-meter-fill" style={{ width: `${memPct}%` }} data-warn={memPct >= 75} data-high={memPct >= 90} />
                </div>
              ) : null}
              <Sparkline
                values={memSeries}
                tone={memPct !== undefined && memPct >= 90 ? 'err' : memPct !== undefined && memPct >= 75 ? 'warn' : 'accent'}
                label="内存使用率趋势"
              />
              <span className="tsi-meta-item tsi-tabular">上限 {formatBytes(metrics?.memTotalBytes)}</span>
            </div>

            <div className="tsi-card">
              <div className="tsi-section-header">
                <span className="tsi-section-title">磁盘</span>
                {diskPct !== undefined ? <span className="tsi-tag tsi-tabular">{diskPct.toFixed(0)}%</span> : null}
              </div>
              <span className="tsi-card-value tsi-mono tsi-tabular">{formatBytes(metrics?.diskUsedBytes)}</span>
              {diskPct !== undefined ? (
                <div className="tsi-meter">
                  <div className="tsi-meter-fill" style={{ width: `${diskPct}%` }} data-warn={diskPct >= 75} data-high={diskPct >= 90} />
                </div>
              ) : null}
              <span className="tsi-meta-item tsi-tabular">总计 {formatBytes(metrics?.diskTotalBytes)}</span>
            </div>
          </div>
        </section>

        <section className="tsi-section">
          <div className="tsi-section-header">
            <span className="tsi-section-title">
              远端并发槽 .transo-worker-runs（占用 {lockedSlotCount}/{biotech?.slots.length ?? 0}）
            </span>
            {biotech?.slotsDirectory ? (
              <span className="tsi-meta-item tsi-mono">{biotech.slotsDirectory}</span>
            ) : null}
          </div>
          {!biotech?.active ? (
            <div className="tsi-empty">沙箱未启动</div>
          ) : biotech.slots.length === 0 ? (
            <div className="tsi-empty">尚未创建远端并发槽文件</div>
          ) : (
            <div className="tsi-slot-grid">
              {biotech.slots.map(slot => (
                <span key={slot.name} className="tsi-slot-pill tsi-mono" data-locked={String(slot.locked)}>
                  <IconLock size={12} />
                  <span>{slot.name}</span>
                  <span>· {slot.locked ? '占用中' : '空闲'}</span>
                </span>
              ))}
            </div>
          )}
        </section>

        <section className="tsi-section">
          <div className="tsi-section-header">
            <span className="tsi-section-title">envd 运行中进程与 PTY（{processes?.envdProcesses.length ?? 0}）</span>
          </div>
          {!processes?.active ? (
            <div className="tsi-empty">沙箱未启动</div>
          ) : processes.envdProcesses.length === 0 ? (
            <div className="tsi-empty">当前没有运行中的 envd 命令或 PTY</div>
          ) : (
            <div style={{ border: '1px solid var(--tsi-border)', borderRadius: 'var(--tsi-radius-sm)', overflow: 'hidden' }}>
              {processes.envdProcesses.map(proc => (
                <div key={proc.pid} className="tsi-row" style={{ cursor: 'default' }}>
                  <div className="tsi-row-top">
                    <div className="tsi-row-title-wrap">
                      <span className="tsi-tag tsi-mono tsi-tabular">PID {proc.pid}</span>
                      <span className="tsi-row-title tsi-mono" title={`${proc.cmd} ${proc.args.join(' ')}`}>
                        {proc.cmd} {proc.args.join(' ')}
                      </span>
                    </div>
                    <div className="tsi-detail-actions">
                      <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => startAttach(proc.pid)}>
                        Attach
                      </button>
                      {canKill ? (
                        confirmKillPid === proc.pid ? (
                          <>
                            <button
                              type="button"
                              className="tsi-btn tsi-btn-sm tsi-btn-danger"
                              disabled={killingPid === proc.pid}
                              onClick={() => { void confirmKill(proc.pid) }}
                            >
                              {killingPid === proc.pid ? '终止中…' : '确认终止'}
                            </button>
                            <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => setConfirmKillPid(null)}>
                              取消
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="tsi-btn tsi-btn-sm tsi-btn-danger"
                            onClick={() => setConfirmKillPid(proc.pid)}
                          >
                            Kill
                          </button>
                        )
                      ) : null}
                    </div>
                  </div>
                  <div className="tsi-row-sub">
                    {proc.cwd ? <span className="tsi-mono">cwd={proc.cwd}</span> : null}
                    {proc.tag ? <span>· tag={proc.tag}</span> : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {attachedPid !== null ? (
          <section className="tsi-section">
            <div className="tsi-section-header">
              <span className="tsi-section-title tsi-mono">Attach 实时流 · PID {attachedPid}</span>
              <button type="button" className="tsi-btn tsi-btn-sm" onClick={stopAttach}>断开 Attach</button>
            </div>
            <pre className="tsi-log-area tsi-scroll" data-wrap="true" style={{ maxHeight: 260, border: '1px solid var(--tsi-border)', borderRadius: 'var(--tsi-radius-sm)' }}>
              {attachLines.map((line, i) =>
                line.stream === 'stderr' ? (
                  <span key={i} className="tsi-chunk-stderr" data-severity="error">{line.text}</span>
                ) : (
                  <span key={i}>{line.text}</span>
                ),
              )}
            </pre>
          </section>
        ) : null}

        <section className="tsi-section">
          <div className="tsi-section-header">
            <span className="tsi-section-title">Detached 后台任务 .jobs/*.json（{processes?.backgroundJobs.length ?? 0}）</span>
          </div>
          {!processes?.active || processes.backgroundJobs.length === 0 ? (
            <div className="tsi-empty">当前没有记录在 .jobs/ 中的后台作业</div>
          ) : (
            <div style={{ border: '1px solid var(--tsi-border)', borderRadius: 'var(--tsi-radius-sm)', overflow: 'hidden' }}>
              {processes.backgroundJobs.map((job) => {
                const jobKey = `${job.sid}:${job.jobId}`
                const userMount = lease.mounts?.user
                const stdoutPath = job.stdoutLog
                  ? (job.stdoutLog.startsWith('/') ? job.stdoutLog : userMount ? `${userMount}/sessions/${job.sid}/${job.stdoutLog}` : undefined)
                  : undefined
                const canKillThisJob = canKill && job.status === 'running'
                return (
                  <div key={jobKey} className="tsi-row" style={{ cursor: 'default' }}>
                    <div className="tsi-row-top">
                      <div className="tsi-row-title-wrap">
                        <span className="tsi-row-title tsi-mono">{job.fileName ?? job.jobId}</span>
                        <span className="tsi-tag tsi-mono">{shortId(job.jobId, 10, 0)}</span>
                      </div>
                      <div className="tsi-detail-actions">
                        {stdoutPath ? (
                          <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => onOpenFilePath(stdoutPath)}>
                            <IconFile size={12} />
                            <span>查看日志</span>
                          </button>
                        ) : null}
                        {canKillThisJob ? (
                          confirmKillJobKey === jobKey ? (
                            <>
                              <button
                                type="button"
                                className="tsi-btn tsi-btn-sm tsi-btn-danger"
                                disabled={killingJobKey === jobKey}
                                onClick={() => { void confirmKillJob(job) }}
                              >
                                {killingJobKey === jobKey ? '终止中…' : '确认终止'}
                              </button>
                              <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => setConfirmKillJobKey(null)}>
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="tsi-btn tsi-btn-sm tsi-btn-danger"
                              title="向后台作业进程组发送 SIGTERM（超时后 SIGKILL）"
                              onClick={() => setConfirmKillJobKey(jobKey)}
                            >
                              Kill
                            </button>
                          )
                        ) : null}
                        <span
                          className="tsi-badge"
                          data-tone={job.status === 'running' ? 'info' : job.status === 'succeeded' ? 'ok' : 'err'}
                        >
                          {job.status}
                        </span>
                      </div>
                    </div>
                    <div className="tsi-row-sub tsi-tabular">
                      <span className="tsi-mono">sid={shortId(job.sid, 10, 4)}</span>
                      {job.pid !== undefined ? <><span>·</span><span>pid={job.pid}</span></> : null}
                      {job.pgid !== undefined ? <><span>·</span><span>pgid={job.pgid}</span></> : null}
                      {job.exitCode !== undefined ? <><span>·</span><span>exit={job.exitCode}</span></> : null}
                      {job.startedAt ? <><span>·</span><span>{job.startedAt}</span></> : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        <section className="tsi-section">
          <div className="tsi-section-header">
            <span className="tsi-section-title">阶段检查点 checkpoints/*.json（{biotech?.checkpoints.length ?? 0}）</span>
          </div>
          {!biotech?.active || biotech.checkpoints.length === 0 ? (
            <div className="tsi-empty">当前没有已写入的阶段检查点</div>
          ) : (
            <div style={{ border: '1px solid var(--tsi-border)', borderRadius: 'var(--tsi-radius-sm)', overflow: 'hidden' }}>
              {biotech.checkpoints.map((ckpt) => (
                <div key={ckpt.path} className="tsi-row" style={{ cursor: 'default' }}>
                  <div className="tsi-row-top">
                    <div className="tsi-row-title-wrap">
                      <span className="tsi-row-title tsi-mono">{ckpt.stage ?? ckpt.fileName}</span>
                      {ckpt.next ? <span className="tsi-tag tsi-mono">→ {ckpt.next}</span> : null}
                    </div>
                    <div className="tsi-detail-actions">
                      <span className="tsi-tag tsi-tabular">产物 {ckpt.outputsCount} 项</span>
                      <button type="button" className="tsi-btn tsi-btn-sm" onClick={() => onOpenFilePath(ckpt.path)}>
                        <IconFile size={12} />
                        <span>查看 JSON</span>
                      </button>
                    </div>
                  </div>
                  <div className="tsi-row-sub tsi-tabular">
                    <span className="tsi-mono">sid={shortId(ckpt.sid, 10, 4)}</span>
                    {ckpt.fileName ? <><span>·</span><span className="tsi-mono">{ckpt.fileName}</span></> : null}
                    {ckpt.time ? <><span>·</span><span>{ckpt.time}</span></> : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
