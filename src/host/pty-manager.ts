/** Bounded manager for interactive envd PTY sessions with ordered input and deterministic cleanup. */
import { randomUUID } from 'node:crypto'
import type { PtyOpenResponse, PtyStreamEvent } from '../shared/protocol.ts'
import type { EnvdBridge, OpenedEnvdPty } from './envd-bridge.ts'

const MAX_PRE_ATTACH_BUFFER_BYTES = 128 * 1024
const IDLE_DETACH_GRACE_MS = 15_000

interface ManagedPtySession {
  readonly ptyId: string
  readonly opened: OpenedEnvdPty
  readonly controller: AbortController
  readonly preAttachBuffer: Uint8Array[]
  preAttachBytes: number
  subscriber?: (event: PtyStreamEvent) => void
  detachTimer?: NodeJS.Timeout
  inputQueue: Promise<void>
  closed: boolean
  exitEvent?: PtyStreamEvent
}

export interface PtyManagerOptions {
  readonly maxSessions: number
  readonly maxDurationMs: number
  readonly enabled: boolean
}

export class PtyManager {
  private readonly sessions = new Map<string, ManagedPtySession>()
  private disposed = false

  constructor(
    private readonly bridge: EnvdBridge,
    private readonly options: PtyManagerOptions,
  ) {}

  activeCount(): number {
    return this.sessions.size
  }

  async open(params: { cols: number; rows: number; cwd?: string | undefined; signal: AbortSignal }): Promise<PtyOpenResponse> {
    if (this.disposed) throw new Error('Sandbox Inspector 正在卸载')
    if (!this.options.enabled) throw new Error('当前插件配置已禁用交互式 PTY 终端')
    if (this.sessions.size >= this.options.maxSessions) {
      throw new Error(`已达到同时打开的交互式终端上限（${String(this.options.maxSessions)}）`)
    }
    const ptyId = randomUUID()
    const controller = new AbortController()
    const preAttachBuffer: Uint8Array[] = []
    let preAttachBytes = 0
    let session: ManagedPtySession | undefined

    const opened = await this.bridge.openPty({
      holdId: `inspector-pty:${ptyId}`,
      maxDurationMs: this.options.maxDurationMs,
      cols: params.cols,
      rows: params.rows,
      cwd: params.cwd,
      signal: AbortSignal.any([params.signal, controller.signal]),
      onData: (chunk) => {
        if (session?.closed) return
        const event: PtyStreamEvent = { type: 'data', base64: Buffer.from(chunk).toString('base64') }
        if (session?.subscriber) {
          session.subscriber(event)
          return
        }
        preAttachBuffer.push(chunk)
        preAttachBytes += chunk.byteLength
        while (preAttachBytes > MAX_PRE_ATTACH_BUFFER_BYTES && preAttachBuffer.length > 1) {
          const dropped = preAttachBuffer.shift()
          if (dropped) preAttachBytes -= dropped.byteLength
        }
        if (session) session.preAttachBytes = preAttachBytes
      },
    })

    session = {
      ptyId,
      opened,
      controller,
      preAttachBuffer,
      preAttachBytes,
      inputQueue: Promise.resolve(),
      closed: false,
    }
    this.sessions.set(ptyId, session)

    // Auto-close if nobody attaches to the SSE stream shortly after opening.
    session.detachTimer = setTimeout(() => {
      if (session && !session.subscriber) {
        void this.close(ptyId)
      }
    }, IDLE_DETACH_GRACE_MS)
    session.detachTimer.unref()

    void opened.handle.wait().then(
      (result) => {
        this.handlePtyExit(ptyId, {
          type: 'exit',
          exitCode: result.exitCode,
          message: `终端会话已结束（退出码 ${String(result.exitCode)}）`,
        })
      },
      (error: unknown) => {
        const code = typeof error === 'object' && error !== null && 'exitCode' in error && typeof error.exitCode === 'number'
          ? error.exitCode
          : undefined
        this.handlePtyExit(ptyId, {
          type: 'exit',
          ...(code !== undefined ? { exitCode: code } : {}),
          message: code !== undefined
            ? `终端会话已结束（退出码 ${String(code)}）`
            : `终端会话已断开：${error instanceof Error ? error.message : String(error)}`,
        })
      },
    )

    return {
      ptyId,
      pid: opened.handle.pid,
      sandboxId: opened.sandboxId,
      cwd: opened.cwd,
    }
  }

  /** Attach one SSE consumer to an open PTY; detaching schedules automatic cleanup. */
  attachStream(ptyId: string, onEvent: (event: PtyStreamEvent) => void): () => void {
    const session = this.sessions.get(ptyId)
    if (!session) {
      throw new Error('终端会话不存在或已关闭')
    }
    if (session.detachTimer) {
      clearTimeout(session.detachTimer)
      delete session.detachTimer
    }
    session.subscriber = onEvent
    onEvent({
      type: 'ready',
      ptyId: session.ptyId,
      pid: session.opened.handle.pid,
      sandboxId: session.opened.sandboxId,
    })
    for (const chunk of session.preAttachBuffer) {
      onEvent({ type: 'data', base64: Buffer.from(chunk).toString('base64') })
    }
    session.preAttachBuffer.length = 0
    session.preAttachBytes = 0
    if (session.exitEvent) {
      onEvent(session.exitEvent)
    }
    return () => {
      if (session.subscriber === onEvent) {
        delete session.subscriber
        if (!session.closed) {
          void this.close(ptyId)
        }
      }
    }
  }

  async sendInput(ptyId: string, data: string): Promise<void> {
    const session = this.sessions.get(ptyId)
    if (!session || session.closed) throw new Error('终端会话不存在或已关闭')
    const bytes = Buffer.from(data, 'utf8')
    const next = session.inputQueue.then(async () => {
      if (session.closed) return
      await session.opened.sdk.pty.sendInput(session.opened.handle.pid, bytes, {
        signal: session.opened.lease.signal,
      })
    })
    session.inputQueue = next.catch(() => undefined)
    await next
  }

  async resize(ptyId: string, cols: number, rows: number): Promise<void> {
    const session = this.sessions.get(ptyId)
    if (!session || session.closed) throw new Error('终端会话不存在或已关闭')
    await session.opened.sdk.pty.resize(session.opened.handle.pid, { cols, rows }, {
      signal: session.opened.lease.signal,
    })
  }

  async close(ptyId: string): Promise<void> {
    const session = this.sessions.get(ptyId)
    if (!session) return
    this.sessions.delete(ptyId)
    if (session.closed) return
    session.closed = true
    if (session.detachTimer) {
      clearTimeout(session.detachTimer)
      delete session.detachTimer
    }
    session.controller.abort()
    try {
      await session.opened.sdk.pty.kill(session.opened.handle.pid, {
        signal: AbortSignal.timeout(3_000),
      })
    } catch (_error) {
      /* PTY process may already have exited. */
    }
    try {
      await session.opened.handle.disconnect()
    } catch (_error) {
      /* Disconnecting an already closed handle is safe to ignore. */
    }
    session.opened.lease.release()
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    const ids = Array.from(this.sessions.keys())
    await Promise.all(ids.map(id => this.close(id)))
  }

  private handlePtyExit(ptyId: string, event: PtyStreamEvent): void {
    const session = this.sessions.get(ptyId)
    if (!session) return
    session.exitEvent = event
    if (session.subscriber) {
      try {
        session.subscriber(event)
      } catch (_error) {
        /* Subscriber write failure during shutdown is safe to ignore. */
      }
    }
    if (!session.closed) {
      session.closed = true
      if (session.detachTimer) {
        clearTimeout(session.detachTimer)
        delete session.detachTimer
      }
      session.opened.lease.release()
      this.sessions.delete(ptyId)
    }
  }
}
