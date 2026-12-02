/** Interactive xterm.js terminal bridged to envd PTY through authenticated DSH Host routes. */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import type { SandboxLeaseSnapshot } from '../shared/protocol.ts'
import { inspectorApi } from './api.ts'
import { shortId } from './format.ts'

export interface TerminalViewProps {
  readonly lease: SandboxLeaseSnapshot
  readonly availableSids: readonly string[]
  readonly requestedSid?: string | undefined
  readonly enabled: boolean
}

type TermStatus = 'idle' | 'connecting' | 'connected' | 'closed' | 'error'

const STATUS_LABEL: Record<TermStatus, string> = {
  idle: '未连接',
  connecting: '连接中…',
  connected: '已连接',
  closed: '已断开',
  error: '连接失败',
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function TerminalView({ lease, availableSids, requestedSid, enabled }: TerminalViewProps): ReactNode {
  const cwdSelectId = useId()
  const screenRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const ptyIdRef = useRef<string | null>(null)
  const streamAbortRef = useRef<AbortController | null>(null)
  const [status, setStatus] = useState<TermStatus>('idle')
  const [error, setError] = useState<string | undefined>()
  const [activeMeta, setActiveMeta] = useState<{ pid: number; sandboxId: string; cwd: string } | undefined>()
  const [selectedTarget, setSelectedTarget] = useState<string>('user')

  useEffect(() => {
    if (requestedSid) {
      setSelectedTarget(`sid:${requestedSid}`)
    }
  }, [requestedSid])

  useEffect(() => {
    const container = screenRef.current
    if (!container) return
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: "'SF Mono', 'JetBrains Mono', Consolas, Menlo, monospace",
      fontSize: 12,
      lineHeight: 1.35,
      theme: {
        background: '#14161b',
        foreground: '#e6edf3',
        cursor: '#7aaaff',
        selectionBackground: 'rgba(86, 134, 254, 0.35)',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(container)
    try { fit.fit() } catch (_error) { /* Hidden tab initial fit ignored. */ }
    termRef.current = term
    fitRef.current = fit

    const onData = term.onData((data) => {
      const ptyId = ptyIdRef.current
      if (!ptyId) return
      void inspectorApi.sendPtyInput(ptyId, data).catch(() => undefined)
    })
    const onResize = term.onResize(({ cols, rows }) => {
      const ptyId = ptyIdRef.current
      if (!ptyId) return
      void inspectorApi.resizePty(ptyId, cols, rows).catch(() => undefined)
    })
    const resizeObserver = new ResizeObserver(() => {
      try { fit.fit() } catch (_error) { /* Ignore hidden container resize measurements. */ }
    })
    resizeObserver.observe(container)

    return () => {
      onData.dispose()
      onResize.dispose()
      resizeObserver.disconnect()
      const currentPty = ptyIdRef.current
      ptyIdRef.current = null
      streamAbortRef.current?.abort()
      streamAbortRef.current = null
      if (currentPty) void inspectorApi.closePty(currentPty).catch(() => undefined)
      term.dispose()
      termRef.current = null
      fitRef.current = null
    }
  }, [])

  function resolveCwd(): string | undefined {
    const userMount = lease.mounts?.user
    if (!userMount) return undefined
    if (selectedTarget.startsWith('sid:')) {
      const sid = selectedTarget.slice(4)
      return sid ? `${userMount}/sessions/${sid}` : userMount
    }
    return userMount
  }

  async function connect(): Promise<void> {
    if (!enabled || status === 'connecting' || status === 'connected') return
    const term = termRef.current
    if (!term) return
    setError(undefined)
    setStatus('connecting')
    term.reset()
    term.writeln('正在通过 Host 租约连接阿里云 Sandbox PTY…')
    try { fitRef.current?.fit() } catch (_error) { /* Ignore initial fit failure. */ }
    const cols = Math.max(20, term.cols || 100)
    const rows = Math.max(5, term.rows || 28)
    const targetCwd = resolveCwd()

    const abort = new AbortController()
    streamAbortRef.current = abort
    try {
      const opened = await inspectorApi.openPty(
        { cols, rows, ...(targetCwd ? { cwd: targetCwd } : {}) },
        abort.signal,
      )
      ptyIdRef.current = opened.ptyId
      setActiveMeta({ pid: opened.pid, sandboxId: opened.sandboxId, cwd: opened.cwd })
      setStatus('connected')
      term.focus()

      void inspectorApi.streamPty(opened.ptyId, abort.signal, (event) => {
        if (event.type === 'data') {
          term.write(decodeBase64Bytes(event.base64))
          return
        }
        if (event.type === 'exit') {
          ptyIdRef.current = null
          setStatus('closed')
          term.writeln(`\r\n[PTY] ${event.message}`)
          return
        }
        if (event.type === 'error') {
          ptyIdRef.current = null
          setStatus('error')
          setError(event.message)
          term.writeln(`\r\n[PTY 错误] ${event.message}`)
        }
      }).catch((cause: unknown) => {
        if (abort.signal.aborted) return
        ptyIdRef.current = null
        const msg = cause instanceof Error ? cause.message : String(cause)
        setStatus('error')
        setError(msg)
        term.writeln(`\r\n[连接中断] ${msg}`)
      })
    } catch (cause) {
      if (abort.signal.aborted) return
      const msg = cause instanceof Error ? cause.message : String(cause)
      setStatus('error')
      setError(msg)
      term.writeln(`[打开失败] ${msg}`)
    }
  }

  function disconnect(): void {
    const ptyId = ptyIdRef.current
    ptyIdRef.current = null
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    if (ptyId) {
      void inspectorApi.closePty(ptyId).catch(() => undefined)
    }
    setStatus('closed')
    termRef.current?.writeln('\r\n[已主动断开终端并释放保活锁]')
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="tsi-toolbar">
        <div className="tsi-header-left">
          <span
            className="tsi-status-pill"
            data-tone={status === 'connected' ? 'ok' : status === 'connecting' ? 'info' : status === 'error' ? 'err' : undefined}
          >
            <span
              className="tsi-dot"
              data-tone={status === 'connected' ? 'ok' : status === 'connecting' ? 'info' : status === 'error' ? 'err' : undefined}
              data-pulse={status === 'connecting' ? 'true' : undefined}
            />
            {STATUS_LABEL[status]}
          </span>
          {activeMeta ? (
            <span className="tsi-meta-item tsi-mono">
              pid={activeMeta.pid} · {activeMeta.cwd}
            </span>
          ) : (
            <span className="tsi-meta-item">非占槽连接，期间自动续期保活</span>
          )}
        </div>
        <div className="tsi-header-right">
          <label htmlFor={cwdSelectId} className="tsi-sr-only">终端工作目录</label>
          <select
            id={cwdSelectId}
            className="tsi-select tsi-mono"
            style={{ maxWidth: 210 }}
            value={selectedTarget}
            onChange={e => setSelectedTarget(e.target.value)}
            disabled={status === 'connected' || status === 'connecting'}
          >
            <option value="user">用户根目录 (mounts.user)</option>
            {availableSids.map(sid => (
              <option key={sid} value={`sid:${sid}`}>
                sessions/{shortId(sid, 12, 4)}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="tsi-btn tsi-btn-sm tsi-btn-primary"
            disabled={!enabled || status === 'connecting' || status === 'connected'}
            onClick={() => { void connect() }}
          >
            连接终端
          </button>
          <button
            type="button"
            className="tsi-btn tsi-btn-sm"
            disabled={status !== 'connected' && status !== 'connecting'}
            onClick={disconnect}
          >
            断开
          </button>
          <button
            type="button"
            className="tsi-btn tsi-btn-sm tsi-btn-ghost"
            onClick={() => termRef.current?.clear()}
          >
            清屏
          </button>
        </div>
      </div>
      {error ? (
        <div style={{ padding: '8px 12px 0' }}>
          <div className="tsi-notice" role="alert">{error}</div>
        </div>
      ) : null}
      <div className="tsi-terminal-wrap">
        <div ref={screenRef} className="tsi-terminal-screen" />
      </div>
    </div>
  )
}
