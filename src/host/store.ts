/** Bounded in-memory execution ring buffer, lease snapshot state, and SSE event fan-out. */
import type {
  DiagnosticsExportResponse,
  InspectorCapabilities,
  InspectorSseEvent,
  InspectorStateResponse,
  ObservedCallDetail,
  ObservedCallSummary,
  ObservedOutputChunk,
  ObservedPhaseRecord,
  SandboxLeaseSnapshot,
  WorkerRunPhase,
  WorkerTiming,
} from '../shared/protocol.ts'
import type {
  WorkerExecutionObserver,
  WorkerObserverOutputEvent,
  WorkerObserverPhaseEvent,
  WorkerObserverStartEvent,
} from './types.ts'

interface MutableCallRecord {
  readonly callId: string
  readonly backend?: 'ssh' | 'sandbox' | undefined
  readonly kind: 'run' | 'query'
  readonly operation: ObservedCallSummary['operation']
  readonly sid?: string | undefined
  readonly label: string
  readonly displayLabel?: string | undefined
  readonly scriptPreview?: string | undefined
  readonly userScriptPreview?: string | undefined
  readonly ephemeral?: boolean | undefined
  phase: WorkerRunPhase
  readonly startedAtMs: number
  updatedAtMs: number
  finishedAtMs?: number | undefined
  exitCode?: number | undefined
  error?: string | undefined
  timing?: WorkerTiming | undefined
  transferredBytes?: number | undefined
  outputBytes: number
  outputTruncated: boolean
  readonly phases: ObservedPhaseRecord[]
  readonly output: ObservedOutputChunk[]
}

const TERMINAL_PHASES = new Set<WorkerRunPhase>(['succeeded', 'failed', 'cancelled'])

export interface InspectorStoreOptions {
  readonly maxRetainedCalls: number
  readonly maxOutputBytesPerCall: number
  readonly capabilities: InspectorCapabilities
}

/**
 * Implements {@link WorkerExecutionObserver} with bounded memory retention and
 * real-time fan-out to connected browser inspector clients.
 */
export class InspectorStore implements WorkerExecutionObserver {
  private readonly calls = new Map<string, MutableCallRecord>()
  private readonly order: string[] = []
  private readonly subscribers = new Set<(event: InspectorSseEvent) => void>()
  private lease: SandboxLeaseSnapshot = {
    state: 'idle',
    activeUsers: 0,
    backgroundJobIds: [],
    updatedAtMs: Date.now(),
  }
  private pinnedUntilMs?: number | undefined

  constructor(private readonly options: InspectorStoreOptions) {}

  getLease(): SandboxLeaseSnapshot {
    return this.lease
  }

  setPinnedUntil(pinnedUntilMs?: number): void {
    this.pinnedUntilMs = pinnedUntilMs
    this.broadcast({ type: 'pin.change', data: { ...(pinnedUntilMs !== undefined ? { pinnedUntilMs } : {}) } })
  }

  getState(): InspectorStateResponse {
    const summaries: ObservedCallSummary[] = []
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i]
      if (!id) continue
      const record = this.calls.get(id)
      if (record) summaries.push(toSummary(record))
    }
    const activePin = this.pinnedUntilMs !== undefined && this.pinnedUntilMs > Date.now()
      ? this.pinnedUntilMs
      : undefined
    return {
      lease: this.lease,
      ...(activePin !== undefined ? { pinnedUntilMs: activePin } : {}),
      calls: summaries,
      capabilities: this.options.capabilities,
      serverTimeMs: Date.now(),
    }
  }

  exportDiagnostics(): DiagnosticsExportResponse {
    const details: ObservedCallDetail[] = []
    for (let i = this.order.length - 1; i >= 0; i--) {
      const id = this.order[i]
      if (!id) continue
      const detail = this.getCallDetail(id)
      if (detail) details.push(detail)
    }
    const activePin = this.pinnedUntilMs !== undefined && this.pinnedUntilMs > Date.now()
      ? this.pinnedUntilMs
      : undefined
    return {
      exportedAt: new Date().toISOString(),
      lease: this.lease,
      ...(activePin !== undefined ? { pinnedUntilMs: activePin } : {}),
      calls: details,
    }
  }

  getCallDetail(callId: string): ObservedCallDetail | undefined {
    const record = this.calls.get(callId)
    if (!record) return undefined
    return {
      ...toSummary(record),
      ...(record.scriptPreview !== undefined ? { scriptPreview: record.scriptPreview } : {}),
      ...(record.userScriptPreview !== undefined ? { userScriptPreview: record.userScriptPreview } : {}),
      phases: [...record.phases],
      output: [...record.output],
    }
  }

  subscribe(listener: (event: InspectorSseEvent) => void): () => void {
    this.subscribers.add(listener)
    return () => {
      this.subscribers.delete(listener)
    }
  }

  onLeaseChange(snapshot: SandboxLeaseSnapshot): void {
    this.lease = {
      state: snapshot.state,
      ...(snapshot.sandboxId !== undefined ? { sandboxId: snapshot.sandboxId } : {}),
      ...(snapshot.sandboxDomain !== undefined ? { sandboxDomain: snapshot.sandboxDomain } : {}),
      ...(snapshot.envdVersion !== undefined ? { envdVersion: snapshot.envdVersion } : {}),
      ...(snapshot.templateId !== undefined ? { templateId: snapshot.templateId } : {}),
      ...(snapshot.alias !== undefined ? { alias: snapshot.alias } : {}),
      ...(snapshot.mounts !== undefined ? { mounts: { ...snapshot.mounts } } : {}),
      ...(snapshot.issuedAtMs !== undefined ? { issuedAtMs: snapshot.issuedAtMs } : {}),
      ...(snapshot.expiresAtMs !== undefined ? { expiresAtMs: snapshot.expiresAtMs } : {}),
      ...(snapshot.idleReleaseAtMs !== undefined ? { idleReleaseAtMs: snapshot.idleReleaseAtMs } : {}),
      activeUsers: snapshot.activeUsers,
      backgroundJobIds: [...snapshot.backgroundJobIds],
      ...(snapshot.created !== undefined ? { created: snapshot.created } : {}),
      ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
      updatedAtMs: snapshot.updatedAtMs,
    }
    this.broadcast({ type: 'lease.change', data: this.lease })
  }

  onWorkerStart(event: WorkerObserverStartEvent): void {
    const record: MutableCallRecord = {
      callId: event.callId,
      backend: event.backend,
      kind: event.kind,
      operation: event.operation,
      sid: event.sid,
      label: event.label,
      displayLabel: event.displayLabel,
      scriptPreview: event.scriptPreview,
      userScriptPreview: event.userScriptPreview,
      ephemeral: event.ephemeral,
      phase: 'queued',
      startedAtMs: event.startedAtMs,
      updatedAtMs: event.startedAtMs,
      outputBytes: 0,
      outputTruncated: false,
      phases: [{ phase: 'queued', timestampMs: event.startedAtMs }],
      output: [],
    }
    if (!this.calls.has(event.callId)) {
      this.order.push(event.callId)
    }
    this.calls.set(event.callId, record)
    while (this.order.length > this.options.maxRetainedCalls) {
      const oldest = this.order.shift()
      if (oldest) this.calls.delete(oldest)
    }
    this.broadcast({ type: 'call.start', data: toSummary(record) })
  }

  onWorkerPhase(event: WorkerObserverPhaseEvent): void {
    const record = this.calls.get(event.callId)
    if (!record) return
    record.phase = event.phase
    record.updatedAtMs = event.timestampMs
    if (event.exitCode !== undefined) record.exitCode = event.exitCode
    if (event.error !== undefined) record.error = event.error
    if (event.timing !== undefined) record.timing = event.timing
    if (event.transferredBytes !== undefined) record.transferredBytes = event.transferredBytes
    if (TERMINAL_PHASES.has(event.phase)) {
      record.finishedAtMs = event.timestampMs
    }
    record.phases.push({
      phase: event.phase,
      timestampMs: event.timestampMs,
      ...(event.exitCode !== undefined ? { exitCode: event.exitCode } : {}),
      ...(event.error !== undefined ? { error: event.error } : {}),
      ...(event.transferredBytes !== undefined ? { transferredBytes: event.transferredBytes } : {}),
    })
    this.broadcast({ type: 'call.phase', data: toSummary(record) })
  }

  onWorkerOutput(event: WorkerObserverOutputEvent): void {
    const record = this.calls.get(event.callId)
    if (!record) return
    const chunkBytes = Buffer.byteLength(event.chunk, 'utf8')
    const limit = this.options.maxOutputBytesPerCall
    record.updatedAtMs = event.timestampMs
    if (chunkBytes >= limit) {
      const tail = sliceTailUtf8(event.chunk, limit)
      record.output.length = 0
      record.output.push({ stream: event.stream, chunk: tail, timestampMs: event.timestampMs })
      record.outputBytes = Buffer.byteLength(tail, 'utf8')
      record.outputTruncated = true
    } else {
      record.output.push({ stream: event.stream, chunk: event.chunk, timestampMs: event.timestampMs })
      record.outputBytes += chunkBytes
      while (record.outputBytes > limit && record.output.length > 1) {
        const dropped = record.output.shift()
        if (dropped) {
          record.outputBytes -= Buffer.byteLength(dropped.chunk, 'utf8')
          record.outputTruncated = true
        }
      }
    }
    this.broadcast({
      type: 'call.output',
      data: {
        callId: event.callId,
        stream: event.stream,
        chunk: event.chunk,
        timestampMs: event.timestampMs,
        outputBytes: record.outputBytes,
        outputTruncated: record.outputTruncated,
      },
    })
  }

  private broadcast(event: InspectorSseEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event)
      } catch (_error) {
        /* Subscriber failures must never affect other clients or Worker execution. */
      }
    }
  }
}

function toSummary(record: MutableCallRecord): ObservedCallSummary {
  return {
    callId: record.callId,
    ...(record.backend !== undefined ? { backend: record.backend } : {}),
    kind: record.kind,
    operation: record.operation,
    ...(record.sid !== undefined ? { sid: record.sid } : {}),
    label: record.label,
    ...(record.displayLabel !== undefined ? { displayLabel: record.displayLabel } : {}),
    ...(record.ephemeral !== undefined ? { ephemeral: record.ephemeral } : {}),
    phase: record.phase,
    startedAtMs: record.startedAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(record.finishedAtMs !== undefined ? { finishedAtMs: record.finishedAtMs } : {}),
    ...(record.exitCode !== undefined ? { exitCode: record.exitCode } : {}),
    ...(record.error !== undefined ? { error: record.error } : {}),
    ...(record.timing !== undefined ? { timing: record.timing } : {}),
    ...(record.transferredBytes !== undefined ? { transferredBytes: record.transferredBytes } : {}),
    outputBytes: record.outputBytes,
    outputTruncated: record.outputTruncated,
    hasScriptPreview: record.scriptPreview !== undefined,
    hasUserScriptPreview: record.userScriptPreview !== undefined,
  }
}

function sliceTailUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.byteLength <= maxBytes) return text
  return buf.subarray(buf.byteLength - maxBytes).toString('utf8')
}
