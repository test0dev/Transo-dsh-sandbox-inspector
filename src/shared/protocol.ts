/** Shared Host/Client wire protocol types and request validators. */
import { z } from 'zod'

/** Base API prefix owned by this inspector plugin on DSH `ctx.connection.fetch`. */
export const API_PREFIX = '/api/transo-sandbox-inspector' as const

export const ROUTES = {
  state: `${API_PREFIX}/state`,
  events: `${API_PREFIX}/events`,
  callDetail: `${API_PREFIX}/calls/detail`,
  exportDiagnostics: `${API_PREFIX}/export`,
  sandboxEnsure: `${API_PREFIX}/sandbox/ensure`,
  leasePin: `${API_PREFIX}/lease/pin`,
  processes: `${API_PREFIX}/processes`,
  processAttach: `${API_PREFIX}/processes/attach`,
  processKill: `${API_PREFIX}/processes/kill`,
  jobKill: `${API_PREFIX}/jobs/kill`,
  biotechState: `${API_PREFIX}/biotech-state`,
  filesList: `${API_PREFIX}/files/list`,
  filesRead: `${API_PREFIX}/files/read`,
  filesRaw: `${API_PREFIX}/files/raw`,
  metrics: `${API_PREFIX}/metrics`,
  ptyOpen: `${API_PREFIX}/pty/open`,
  ptyStream: `${API_PREFIX}/pty/stream`,
  ptyInput: `${API_PREFIX}/pty/input`,
  ptyResize: `${API_PREFIX}/pty/resize`,
  ptyClose: `${API_PREFIX}/pty/close`,
} as const

export type WorkerRunPhase =
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'running'
  | 'probing'
  | 'downloading'
  | 'succeeded'
  | 'failed'
  | 'cancelled'

export type WorkerRunOperation =
  | 'exec'
  | 'put_and_run'
  | 'artifact'
  | 'prepare_input'
  | 'fetch_workspace_artifact'

export type SandboxLeaseState =
  | 'idle'
  | 'provisioning'
  | 'active'
  | 'renewing'
  | 'releasing'
  | 'error'

export interface SandboxLeaseMounts {
  readonly user: string
  readonly shared: string
  readonly lake: string
  readonly skill_data: string
}

export interface SandboxLeaseSnapshot {
  readonly state: SandboxLeaseState
  readonly sandboxId?: string | undefined
  readonly sandboxDomain?: string | undefined
  readonly envdVersion?: string | undefined
  readonly templateId?: string | undefined
  readonly alias?: string | undefined
  readonly mounts?: SandboxLeaseMounts | undefined
  readonly issuedAtMs?: number | undefined
  readonly expiresAtMs?: number | undefined
  readonly idleReleaseAtMs?: number | undefined
  readonly activeUsers: number
  readonly backgroundJobIds: readonly string[]
  readonly created?: boolean | undefined
  readonly error?: string | undefined
  readonly updatedAtMs: number
}

export interface WorkerTiming {
  readonly queueMs: number
  readonly prepareMs: number
  readonly uploadMs: number
  readonly runMs: number
  readonly totalMs: number
}

export interface ObservedPhaseRecord {
  readonly phase: WorkerRunPhase
  readonly timestampMs: number
  readonly exitCode?: number | undefined
  readonly error?: string | undefined
  readonly transferredBytes?: number | undefined
}

export interface ObservedOutputChunk {
  readonly stream: 'stdout' | 'stderr'
  readonly chunk: string
  readonly timestampMs: number
}

export interface ObservedCallSummary {
  readonly callId: string
  readonly backend?: 'ssh' | 'sandbox' | undefined
  readonly kind: 'run' | 'query'
  readonly operation: WorkerRunOperation
  readonly sid?: string | undefined
  readonly label: string
  readonly displayLabel?: string | undefined
  readonly ephemeral?: boolean | undefined
  readonly phase: WorkerRunPhase
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly finishedAtMs?: number | undefined
  readonly exitCode?: number | undefined
  readonly error?: string | undefined
  readonly timing?: WorkerTiming | undefined
  readonly transferredBytes?: number | undefined
  readonly outputBytes: number
  readonly outputTruncated: boolean
  readonly hasScriptPreview: boolean
  readonly hasUserScriptPreview: boolean
}

export interface ObservedCallDetail extends ObservedCallSummary {
  readonly scriptPreview?: string | undefined
  readonly userScriptPreview?: string | undefined
  readonly phases: readonly ObservedPhaseRecord[]
  readonly output: readonly ObservedOutputChunk[]
}

export interface InspectorCapabilities {
  readonly enableInteractivePty: boolean
  readonly enableProcessKill: boolean
  readonly maxInteractivePtySessions: number
  readonly ptyMaxDurationMs: number
}

export interface InspectorStateResponse {
  readonly lease: SandboxLeaseSnapshot
  readonly pinnedUntilMs?: number | undefined
  readonly calls: readonly ObservedCallSummary[]
  readonly capabilities: InspectorCapabilities
  readonly serverTimeMs: number
}

export type InspectorSseEvent =
  | { readonly type: 'snapshot'; readonly data: InspectorStateResponse }
  | { readonly type: 'call.start'; readonly data: ObservedCallSummary }
  | { readonly type: 'call.phase'; readonly data: ObservedCallSummary }
  | {
    readonly type: 'call.output'
    readonly data: {
      readonly callId: string
      readonly stream: 'stdout' | 'stderr'
      readonly chunk: string
      readonly timestampMs: number
      readonly outputBytes: number
      readonly outputTruncated: boolean
    }
  }
  | { readonly type: 'lease.change'; readonly data: SandboxLeaseSnapshot }
  | { readonly type: 'pin.change'; readonly data: { readonly pinnedUntilMs?: number | undefined } }

export interface EnvdProcessEntry {
  readonly pid: number
  readonly tag?: string | undefined
  readonly cmd: string
  readonly args: readonly string[]
  readonly cwd?: string | undefined
}

export interface RemoteBackgroundJobEntry {
  readonly jobId: string
  readonly sid: string
  readonly status: string
  readonly fileName?: string | undefined
  readonly pid?: number | undefined
  readonly pgid?: number | undefined
  readonly startedAt?: string | undefined
  readonly finishedAt?: string | undefined
  readonly exitCode?: number | undefined
  readonly stdoutLog?: string | undefined
  readonly stderrLog?: string | undefined
}

export interface ProcessesResponse {
  readonly active: boolean
  readonly sandboxId?: string | undefined
  readonly envdProcesses: readonly EnvdProcessEntry[]
  readonly backgroundJobs: readonly RemoteBackgroundJobEntry[]
  readonly fetchedAtMs: number
}

export interface FileEntry {
  readonly name: string
  readonly path: string
  readonly type: 'file' | 'dir' | 'unknown'
  readonly size?: number | undefined
  readonly modifiedTime?: string | undefined
}

export interface FilesListResponse {
  readonly active: boolean
  readonly sandboxId?: string | undefined
  readonly path: string
  readonly mounts?: SandboxLeaseMounts | undefined
  readonly entries: readonly FileEntry[]
}

export interface FileReadResponse {
  readonly path: string
  readonly content: string
  readonly bytesRead: number
  readonly truncated: boolean
}

export interface SandboxMetricsResponse {
  readonly active: boolean
  readonly sandboxId?: string | undefined
  readonly source: 'envd' | 'cgroup' | 'none'
  readonly cpuCount?: number | undefined
  readonly cpuUsedPct?: number | undefined
  readonly memUsedBytes?: number | undefined
  readonly memTotalBytes?: number | undefined
  readonly memCacheBytes?: number | undefined
  readonly diskUsedBytes?: number | undefined
  readonly diskTotalBytes?: number | undefined
  readonly fetchedAtMs: number
}

export interface PtyOpenResponse {
  readonly ptyId: string
  readonly pid: number
  readonly sandboxId: string
  readonly cwd: string
}

export type PtyStreamEvent =
  | { readonly type: 'ready'; readonly ptyId: string; readonly pid: number; readonly sandboxId: string }
  | { readonly type: 'data'; readonly base64: string }
  | { readonly type: 'exit'; readonly exitCode?: number | undefined; readonly message: string }
  | { readonly type: 'error'; readonly message: string }

export interface RemoteSlotEntry {
  readonly name: string
  readonly locked: boolean
}

export interface CheckpointSummaryEntry {
  readonly sid: string
  readonly fileName: string
  readonly path: string
  readonly stage?: string | undefined
  readonly next?: string | undefined
  readonly time?: string | undefined
  readonly inputSha256?: string | undefined
  readonly outputsCount: number
}

export interface BiotechStateResponse {
  readonly active: boolean
  readonly sandboxId?: string | undefined
  readonly slotsDirectory?: string | undefined
  readonly slots: readonly RemoteSlotEntry[]
  readonly checkpoints: readonly CheckpointSummaryEntry[]
  readonly fetchedAtMs: number
}

export interface DiagnosticsExportResponse {
  readonly exportedAt: string
  readonly lease: SandboxLeaseSnapshot
  readonly pinnedUntilMs?: number | undefined
  readonly calls: readonly ObservedCallDetail[]
}

export const ptyOpenRequestSchema = z.object({
  cols: z.number().int().min(20).max(500).default(100),
  rows: z.number().int().min(5).max(200).default(28),
  cwd: z.string().min(1).max(1024).optional(),
})

export const ptyInputRequestSchema = z.object({
  ptyId: z.string().min(1).max(128),
  data: z.string().max(65_536),
})

export const ptyResizeRequestSchema = z.object({
  ptyId: z.string().min(1).max(128),
  cols: z.number().int().min(20).max(500),
  rows: z.number().int().min(5).max(200),
})

export const ptyCloseRequestSchema = z.object({
  ptyId: z.string().min(1).max(128),
})

export const processKillRequestSchema = z.object({
  pid: z.number().int().positive(),
})

export const leasePinRequestSchema = z.object({
  pinned: z.boolean(),
  durationMs: z.number().int().min(60_000).max(2 * 60 * 60_000).optional(),
})

export const jobKillRequestSchema = z.object({
  sid: z.string().min(1).max(80),
  jobId: z.string().min(1).max(128),
  pid: z.number().int().positive().optional(),
  pgid: z.number().int().positive().optional(),
})

/**
 * Sanitize a session id to the Worker `sessions/<sid>` directory segment,
 * matching `@transo/transo-ssh-worker`'s `sanitizeSid`.
 */
export function sanitizeSid(sid: string): string | undefined {
  const trimmed = sid.trim()
  if (!trimmed) return undefined
  const safe = trimmed.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(safe) ? safe : undefined
}
