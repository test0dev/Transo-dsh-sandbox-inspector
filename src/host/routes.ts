/** Exact Fetch + SSE routes registered on DSH `ctx.connection.fetch`. */
import {
  ROUTES,
  jobKillRequestSchema,
  leasePinRequestSchema,
  processKillRequestSchema,
  ptyCloseRequestSchema,
  ptyInputRequestSchema,
  ptyOpenRequestSchema,
  ptyResizeRequestSchema,
  sanitizeSid,
} from '../shared/protocol.ts'
import type { EnvdBridge } from './envd-bridge.ts'
import type { PtyManager } from './pty-manager.ts'
import type { InspectorStore } from './store.ts'
import type { HostConnectionLike, InspectorPluginConfig } from './types.ts'

const SSE_HEARTBEAT_MS = 15_000
const textEncoder = new TextEncoder()

function jsonResponse(payload: unknown, status = 200): Response {
  return Response.json(payload, {
    status,
    headers: { 'cache-control': 'no-store' },
  })
}

function errorResponse(error: unknown, fallbackStatus = 500): Response {
  const message = error instanceof Error ? error.message : String(error)
  return jsonResponse({ error: message }, fallbackStatus)
}

function formatSse(data: unknown): Uint8Array {
  return textEncoder.encode(`data: ${JSON.stringify(data)}\n\n`)
}

function createSseResponse(
  requestSignal: AbortSignal,
  pluginSignal: AbortSignal,
  setup: (send: (payload: unknown) => void, close: () => void) => Promise<(() => void | Promise<void>) | void> | (() => void | Promise<void>) | void,
): Response {
  const combined = AbortSignal.any([requestSignal, pluginSignal])
  let teardown: (() => void | Promise<void>) | undefined
  let heartbeat: NodeJS.Timeout | undefined
  let closed = false

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const close = (): void => {
        if (closed) return
        closed = true
        if (heartbeat) {
          clearInterval(heartbeat)
          heartbeat = undefined
        }
        combined.removeEventListener('abort', onAbort)
        const fn = teardown
        teardown = undefined
        if (fn) void Promise.resolve(fn()).catch(() => undefined)
        try {
          controller.close()
        } catch (_error) {
          /* Stream may already be closed or cancelled. */
        }
      }
      const send = (payload: unknown): void => {
        if (closed) return
        try {
          controller.enqueue(formatSse(payload))
        } catch (_error) {
          close()
        }
      }
      const onAbort = (): void => { close() }
      if (combined.aborted) {
        close()
        return
      }
      combined.addEventListener('abort', onAbort, { once: true })
      heartbeat = setInterval(() => {
        if (closed) return
        try {
          controller.enqueue(textEncoder.encode(': ping\n\n'))
        } catch (_error) {
          close()
        }
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref()
      try {
        const result = await setup(send, close)
        if (typeof result === 'function') {
          if (closed) void Promise.resolve(result()).catch(() => undefined)
          else teardown = result
        }
      } catch (error) {
        send({ type: 'error', message: error instanceof Error ? error.message : String(error) })
        close()
      }
    },
    cancel() {
      if (closed) return
      closed = true
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = undefined
      }
      const fn = teardown
      teardown = undefined
      if (fn) void Promise.resolve(fn()).catch(() => undefined)
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  })
}

async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch (_error) {
    throw new Error('请求体不是有效的 JSON')
  }
}

export function registerInspectorRoutes(
  connection: HostConnectionLike,
  store: InspectorStore,
  bridge: EnvdBridge,
  ptyManager: PtyManager,
  config: InspectorPluginConfig,
  pluginSignal: AbortSignal,
): () => Promise<void> {
  const disposers: Array<() => Promise<void>> = []

  const mount = (
    path: string,
    methods: readonly ('GET' | 'POST')[],
    handler: (request: Request, signal: AbortSignal) => Promise<Response>,
  ): void => {
    disposers.push(connection.fetch.register({
      path,
      methods,
      requestBody: 'buffered',
      fetch: async (request) => {
        const signal = AbortSignal.any([request.signal, pluginSignal])
        try {
          return await handler(request, signal)
        } catch (error) {
          return errorResponse(error, 500)
        }
      },
    }))
  }

  mount(ROUTES.state, ['GET'], async () => jsonResponse(store.getState()))

  mount(ROUTES.events, ['GET'], async (request) => createSseResponse(request.signal, pluginSignal, (send) => {
    send({ type: 'snapshot', data: store.getState() })
    return store.subscribe((event) => { send(event) })
  }))

  mount(ROUTES.callDetail, ['GET'], async (request) => {
    const url = new URL(request.url, 'http://localhost')
    const id = url.searchParams.get('id')?.trim()
    if (!id) return jsonResponse({ error: '缺少 id 参数' }, 400)
    const detail = store.getCallDetail(id)
    if (!detail) return jsonResponse({ error: '调用记录不存在或已被淘汰' }, 404)
    return jsonResponse(detail)
  })

  mount(ROUTES.exportDiagnostics, ['GET'], async () => {
    const payload = store.exportDiagnostics()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    return new Response(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="sandbox-diagnostics-${stamp}.json"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  })

  mount(ROUTES.sandboxEnsure, ['POST'], async (_request, signal) => {
    const res = await bridge.ensureSandbox(signal)
    return jsonResponse({ ...res, lease: store.getLease() })
  })

  mount(ROUTES.leasePin, ['POST'], async (request, signal) => {
    const parsed = leasePinRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的保活参数' }, 400)
    const res = await bridge.setLeasePin(parsed.data.pinned, parsed.data.durationMs, signal)
    return jsonResponse(res)
  })

  mount(ROUTES.processes, ['GET'], async (request, signal) => {
    const url = new URL(request.url, 'http://localhost')
    const rawSid = url.searchParams.get('sid')
    const sid = rawSid ? sanitizeSid(rawSid) : undefined
    return jsonResponse(await bridge.listProcesses(signal, sid))
  })

  mount(ROUTES.biotechState, ['GET'], async (request, signal) => {
    const url = new URL(request.url, 'http://localhost')
    const rawSid = url.searchParams.get('sid')
    const sid = rawSid ? sanitizeSid(rawSid) : undefined
    return jsonResponse(await bridge.readBiotechState(signal, sid))
  })

  mount(ROUTES.processAttach, ['GET'], async (request) => {
    const url = new URL(request.url, 'http://localhost')
    const pid = Number(url.searchParams.get('pid'))
    if (!Number.isInteger(pid) || pid <= 0) {
      return jsonResponse({ error: '缺少有效的 pid 参数' }, 400)
    }
    return createSseResponse(request.signal, pluginSignal, async (send, close) => {
      const detach = await bridge.attachCommand(
        pid,
        AbortSignal.any([request.signal, pluginSignal]),
        (stream, chunk) => { send({ type: 'output', stream, chunk, timestampMs: Date.now() }) },
        (exitCode, error) => {
          send({ type: 'end', ...(exitCode !== undefined ? { exitCode } : {}), ...(error ? { error } : {}) })
          close()
        },
      )
      send({ type: 'ready', pid })
      return detach
    })
  })

  mount(ROUTES.processKill, ['POST'], async (request, signal) => {
    if (!config.enableProcessKill) {
      return jsonResponse({ error: '当前配置已禁用进程终止功能' }, 403)
    }
    const parsed = processKillRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的 pid 参数' }, 400)
    const killed = await bridge.killProcess(parsed.data.pid, signal)
    return jsonResponse({ pid: parsed.data.pid, killed })
  })

  mount(ROUTES.jobKill, ['POST'], async (request, signal) => {
    if (!config.enableProcessKill) {
      return jsonResponse({ error: '当前配置已禁用进程终止功能' }, 403)
    }
    const parsed = jobKillRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的后台任务参数' }, 400)
    try {
      const result = await bridge.killBackgroundJob(parsed.data, signal)
      return jsonResponse({ jobId: parsed.data.jobId, ...result })
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.filesList, ['GET'], async (request, signal) => {
    const url = new URL(request.url, 'http://localhost')
    const path = url.searchParams.get('path') ?? undefined
    try {
      return jsonResponse(await bridge.listFiles(path, signal))
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.filesRead, ['GET'], async (request, signal) => {
    const url = new URL(request.url, 'http://localhost')
    const path = url.searchParams.get('path')?.trim()
    if (!path) return jsonResponse({ error: '缺少 path 参数' }, 400)
    const rawTail = Number(url.searchParams.get('tailBytes') ?? 65_536)
    const tailBytes = Number.isFinite(rawTail) ? rawTail : 65_536
    try {
      return jsonResponse(await bridge.readFileTail(path, tailBytes, signal))
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.filesRaw, ['GET'], async (request, signal) => {
    const url = new URL(request.url, 'http://localhost')
    const path = url.searchParams.get('path')?.trim()
    if (!path) return jsonResponse({ error: '缺少 path 参数' }, 400)
    const download = url.searchParams.get('download') === '1'
    try {
      const file = await bridge.readFileRaw(path, signal)
      const safeName = file.fileName.replace(/["\\\r\n]/g, '_')
      const headers = new Headers({
        'content-type': file.contentType,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      })
      if (download) {
        headers.set('content-disposition', `attachment; filename="${safeName}"`)
      }
      const body = new Uint8Array(file.bytes)
      return new Response(body, { status: 200, headers })
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.metrics, ['GET'], async (_request, signal) => jsonResponse(await bridge.readMetrics(signal)))

  mount(ROUTES.ptyOpen, ['POST'], async (request, signal) => {
    const parsed = ptyOpenRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的 PTY 参数' }, 400)
    try {
      const opened = await ptyManager.open({
        cols: parsed.data.cols,
        rows: parsed.data.rows,
        cwd: parsed.data.cwd,
        signal,
      })
      return jsonResponse(opened)
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.ptyStream, ['GET'], async (request) => {
    const url = new URL(request.url, 'http://localhost')
    const ptyId = url.searchParams.get('id')?.trim()
    if (!ptyId) return jsonResponse({ error: '缺少 id 参数' }, 400)
    return createSseResponse(request.signal, pluginSignal, (send, close) => {
      const detach = ptyManager.attachStream(ptyId, (event) => {
        send(event)
        if (event.type === 'exit' || event.type === 'error') close()
      })
      return detach
    })
  })

  mount(ROUTES.ptyInput, ['POST'], async (request) => {
    const parsed = ptyInputRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的 PTY 输入参数' }, 400)
    try {
      await ptyManager.sendInput(parsed.data.ptyId, parsed.data.data)
      return jsonResponse({ ok: true })
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.ptyResize, ['POST'], async (request) => {
    const parsed = ptyResizeRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的 PTY 尺寸参数' }, 400)
    try {
      await ptyManager.resize(parsed.data.ptyId, parsed.data.cols, parsed.data.rows)
      return jsonResponse({ ok: true })
    } catch (error) {
      return errorResponse(error, 400)
    }
  })

  mount(ROUTES.ptyClose, ['POST'], async (request) => {
    const parsed = ptyCloseRequestSchema.safeParse(await readJson(request))
    if (!parsed.success) return jsonResponse({ error: '无效的 PTY 关闭参数' }, 400)
    await ptyManager.close(parsed.data.ptyId)
    return jsonResponse({ ok: true })
  })

  return async () => {
    await Promise.all(disposers.map(dispose => dispose()))
  }
}
