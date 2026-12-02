/**
 * Host Cordis plugin providing `ctx.transoWorker` execution observation and
 * authenticated `/api/transo-sandbox-inspector/*` envd inspection endpoints.
 */
import { z } from 'zod'
import { EnvdBridge } from './envd-bridge.ts'
import { PtyManager } from './pty-manager.ts'
import { registerInspectorRoutes } from './routes.ts'
import { InspectorStore } from './store.ts'
import type {
  HostConnectionLike,
  HostContextLike,
  InspectorPluginConfig,
  WorkerBudgetLike,
} from './types.ts'

export const name = 'transo-sandbox-inspector'

const configSchema = z.object({
  maxRetainedCalls: z.number().int().min(10).max(2000).default(200),
  maxOutputBytesPerCall: z.number().int().min(4096).max(4 * 1024 * 1024).default(262_144),
  maxInteractivePtySessions: z.number().int().min(1).max(8).default(2),
  ptyMaxDurationMs: z.number().int().min(60_000).max(4 * 60 * 60_000).default(30 * 60_000),
  enableInteractivePty: z.boolean().default(true),
  enableProcessKill: z.boolean().default(true),
})

export type Config = z.input<typeof configSchema>

function resolveBudget(ctx: HostContextLike): WorkerBudgetLike | undefined {
  const candidate = ctx.get('transoWorkerBudget')
  if (typeof candidate === 'object' && candidate !== null && 'sandbox' in candidate) {
    return candidate as WorkerBudgetLike
  }
  return undefined
}

function resolveConnection(ctx: HostContextLike): HostConnectionLike | undefined {
  const candidate = ctx.get('connection')
  if (typeof candidate === 'object' && candidate !== null && 'fetch' in candidate) {
    return candidate as HostConnectionLike
  }
  return undefined
}

/**
 * Mount the internal Sandbox inspector service (`ctx.transoWorker`) and its Host routes.
 * @param ctx - Host Cordis context.
 * @param rawConfig - Plugin configuration from `cordis.patch.yml`.
 */
export function apply(ctx: HostContextLike, rawConfig: Config = {}): void {
  const config: InspectorPluginConfig = configSchema.parse(rawConfig ?? {})
  const logger = ctx.logger('transo-sandbox-inspector')
  const lifetime = new AbortController()

  const store = new InspectorStore({
    maxRetainedCalls: config.maxRetainedCalls,
    maxOutputBytesPerCall: config.maxOutputBytesPerCall,
    capabilities: {
      enableInteractivePty: config.enableInteractivePty,
      enableProcessKill: config.enableProcessKill,
      maxInteractivePtySessions: config.maxInteractivePtySessions,
      ptyMaxDurationMs: config.ptyMaxDurationMs,
    },
  })

  const bridge = new EnvdBridge(
    () => resolveBudget(ctx)?.sandbox,
    undefined,
    fetch,
    (pinnedUntilMs) => { store.setPinnedUntil(pinnedUntilMs) },
  )
  const ptyManager = new PtyManager(bridge, {
    maxSessions: config.maxInteractivePtySessions,
    maxDurationMs: config.ptyMaxDurationMs,
    enabled: config.enableInteractivePty,
  })

  // Provide `ctx.transoWorker` so `@transo/transo-ssh-worker` dynamically pushes execution and lease events here.
  ctx.provide('transoWorker', store)

  // Hydrate initial lease snapshot whenever `transoWorkerBudget` is mounted.
  ctx.inject(['transoWorkerBudget'], (budgetCtx) => {
    const budget = resolveBudget(budgetCtx)
    if (!budget) return
    store.onLeaseChange(budget.sandbox.getSnapshot())
    budgetCtx.effect(
      () => budget.sandbox.subscribeLease((snapshot) => { store.onLeaseChange(snapshot) }),
      'transo-sandbox-inspector: subscribe lease',
    )
  })

  // Mount authenticated exact Fetch + SSE routes when `connection` is present (Web and Desktop Electron).
  ctx.inject(['connection'], (connCtx) => {
    const connection = resolveConnection(connCtx)
    if (!connection) return
    connCtx.effect(
      () => registerInspectorRoutes(connection, store, bridge, ptyManager, config, lifetime.signal),
      'transo-sandbox-inspector: connection routes',
    )
  })

  ctx.effect(() => async () => {
    lifetime.abort()
    bridge.dispose()
    await ptyManager.disposeAll()
    logger.info('transo-sandbox-inspector disposed')
  }, 'transo-sandbox-inspector: dispose')

  logger.info(
    'transo-sandbox-inspector mounted (maxCalls=%d pty=%s kill=%s)',
    config.maxRetainedCalls,
    String(config.enableInteractivePty),
    String(config.enableProcessKill),
  )
}
