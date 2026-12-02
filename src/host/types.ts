/** Minimal structural Host interfaces decoupling this internal plugin from private DSH workspace packages. */
import type {
  SandboxLeaseMounts,
  SandboxLeaseSnapshot,
  WorkerRunOperation,
  WorkerRunPhase,
  WorkerTiming,
} from '../shared/protocol.ts'

export interface WorkerObserverStartEvent {
  readonly callId: string
  readonly backend?: 'ssh' | 'sandbox' | undefined
  readonly kind: 'run' | 'query'
  readonly operation: WorkerRunOperation
  readonly sid?: string | undefined
  readonly label: string
  readonly displayLabel?: string | undefined
  readonly scriptPreview?: string | undefined
  readonly userScriptPreview?: string | undefined
  readonly ephemeral?: boolean | undefined
  readonly startedAtMs: number
}

export interface WorkerObserverPhaseEvent {
  readonly callId: string
  readonly phase: WorkerRunPhase
  readonly timestampMs: number
  readonly exitCode?: number | undefined
  readonly error?: string | undefined
  readonly timing?: WorkerTiming | undefined
  readonly transferredBytes?: number | undefined
}

export interface WorkerObserverOutputEvent {
  readonly callId: string
  readonly stream: 'stdout' | 'stderr'
  readonly chunk: string
  readonly timestampMs: number
}

export interface WorkerExecutionObserver {
  onWorkerStart?(event: WorkerObserverStartEvent): void
  onWorkerPhase?(event: WorkerObserverPhaseEvent): void
  onWorkerOutput?(event: WorkerObserverOutputEvent): void
  onLeaseChange?(snapshot: SandboxLeaseSnapshot): void
}

export interface SandboxMaterial {
  readonly sandbox_id: string
  readonly sandbox_domain: string
  readonly envd_version: string
  readonly mounts: SandboxLeaseMounts
  readonly alias?: string | undefined
  readonly template_id?: string | undefined
  readonly envd_access_token: string
  readonly traffic_access_token?: string | undefined
  readonly exp: number
}

export interface InteractiveLeaseOptions {
  readonly holdId: string
  readonly maxDurationMs: number
  readonly signal: AbortSignal
  readonly accounts?: readonly string[] | undefined
  readonly gatewayOrigin?: string | undefined
  readonly createIfAbsent?: boolean | undefined
}

export interface InteractiveSandboxLease {
  readonly signal: AbortSignal
  readonly expiresAt: number
  material(): SandboxMaterial
  release(): void
}

export interface SandboxSessionsLike {
  getSnapshot(): SandboxLeaseSnapshot
  subscribeLease(listener: (snapshot: SandboxLeaseSnapshot) => void): () => void
  acquireInteractiveLease(options: InteractiveLeaseOptions): Promise<InteractiveSandboxLease | undefined>
}

export interface WorkerBudgetLike {
  readonly sandbox: SandboxSessionsLike
}

export interface ConnectionFetchRoute {
  readonly path: string
  readonly methods: readonly ('GET' | 'HEAD' | 'POST')[]
  readonly requestBody: 'buffered' | 'streaming'
  readonly fetch: (request: Request) => Promise<Response>
}

export interface HostConnectionLike {
  readonly fetch: {
    register(route: ConnectionFetchRoute): () => Promise<void>
  }
}

export interface HostLoggerLike {
  info(format: string, ...args: unknown[]): void
  warn(format: string, ...args: unknown[]): void
}

export interface HostContextLike {
  get(key: string): unknown
  provide(name: string, value: unknown): () => void
  effect(fn: () => void | (() => void | Promise<void>), label?: string): () => void
  inject(deps: readonly string[], callback: (ctx: HostContextLike) => void): void
  logger(name: string): HostLoggerLike
}

export interface InspectorPluginConfig {
  readonly maxRetainedCalls: number
  readonly maxOutputBytesPerCall: number
  readonly maxInteractivePtySessions: number
  readonly ptyMaxDurationMs: number
  readonly enableInteractivePty: boolean
  readonly enableProcessKill: boolean
}
