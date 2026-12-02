/** Host-only e2b envd data-plane bridge over the shared SandboxSessions lease. */
import { randomUUID } from 'node:crypto'
import { Sandbox, type CommandHandle } from 'e2b'
import { validateAllowedMountPath } from '../shared/paths.ts'
import {
  sanitizeSid,
  type BiotechStateResponse,
  type CheckpointSummaryEntry,
  type EnvdProcessEntry,
  type FileEntry,
  type FileReadResponse,
  type FilesListResponse,
  type ProcessesResponse,
  type RemoteBackgroundJobEntry,
  type RemoteSlotEntry,
  type SandboxMetricsResponse,
} from '../shared/protocol.ts'
import type { InteractiveSandboxLease, SandboxMaterial, SandboxSessionsLike } from './types.ts'

const MAX_FILE_READ_BYTES = 512 * 1024
const MAX_RAW_FILE_BYTES = 20 * 1024 * 1024
const DEFAULT_PIN_DURATION_MS = 30 * 60_000
const METRICS_CACHE_TTL_MS = 3_000
const PROBE_HOLD_TTL_MS = 30_000
const ATTACH_HOLD_TTL_MS = 10 * 60_000

const SLOT_PROBE_SCRIPT = `import fcntl, json, os, sys
directory = sys.argv[1]
slots = []
if os.path.isdir(directory):
    for name in sorted(os.listdir(directory)):
        if not name.endswith('.lock'):
            continue
        path = os.path.join(directory, name)
        if not os.path.isfile(path):
            continue
        locked = False
        fd = None
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(fd, fcntl.LOCK_UN)
                locked = False
            except BlockingIOError:
                locked = True
        except OSError:
            locked = False
        finally:
            if fd is not None:
                os.close(fd)
        slots.append({'name': name, 'locked': locked})
print(json.dumps(slots))
`

const KILL_JOB_SCRIPT = `import json, os, signal, sys, time
job_path, fallback_pgid, fallback_pid = sys.argv[1:4]
pgid = int(fallback_pgid) if fallback_pgid.isdigit() else 0
pid = int(fallback_pid) if fallback_pid.isdigit() else 0
if os.path.isfile(job_path):
    try:
        data = json.load(open(job_path, 'r', encoding='utf-8'))
        if isinstance(data, dict):
            if isinstance(data.get('pgid'), int) and data['pgid'] > 1:
                pgid = data['pgid']
            if isinstance(data.get('pid'), int) and data['pid'] > 1:
                pid = data['pid']
    except Exception:
        pass
target = pgid if pgid > 1 else pid
if target <= 1:
    print(json.dumps({'killed': False, 'reason': 'no_valid_pid'}))
    sys.exit(0)
sent = False
try:
    if pgid > 1:
        os.killpg(pgid, signal.SIGTERM)
    else:
        os.kill(pid, signal.SIGTERM)
    sent = True
except ProcessLookupError:
    print(json.dumps({'killed': False, 'reason': 'not_running'}))
    sys.exit(0)
time.sleep(0.4)
try:
    if pgid > 1:
        os.killpg(pgid, signal.SIGKILL)
    else:
        os.kill(pid, signal.SIGKILL)
except ProcessLookupError:
    pass
print(json.dumps({'killed': sent, 'target': target}))
`

function inferMimeType(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  if (lower.endsWith('.svg')) return 'image/svg+xml; charset=utf-8'
  if (lower.endsWith('.json') || lower.endsWith('.jsonl')) return 'application/json; charset=utf-8'
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8'
  if (lower.endsWith('.tsv')) return 'text/tab-separated-values; charset=utf-8'
  if (lower.endsWith('.md') || lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.py') || lower.endsWith('.r') || lower.endsWith('.sh')) {
    return 'text/plain; charset=utf-8'
  }
  if (lower.endsWith('.pdf')) return 'application/pdf'
  return 'application/octet-stream'
}

function quoteShell(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

const CGROUP_METRICS_PROBE = `import json, os, shutil
def read_int(path):
    try:
        raw = open(path, 'r', encoding='utf-8').read().strip()
        return None if raw == 'max' else int(raw)
    except Exception:
        return None
mem_used = read_int('/sys/fs/cgroup/memory.current')
mem_total = read_int('/sys/fs/cgroup/memory.max')
if mem_total is None or mem_used is None:
    info = {}
    try:
        for line in open('/proc/meminfo', 'r', encoding='utf-8'):
            parts = line.split()
            if len(parts) >= 2:
                info[parts[0].rstrip(':')] = int(parts[1]) * 1024
    except Exception:
        pass
    mem_total = mem_total or info.get('MemTotal')
    if mem_used is None and info.get('MemTotal') is not None:
        avail = info.get('MemAvailable', info.get('MemFree', 0))
        mem_used = max(0, info['MemTotal'] - avail)
cpu_count = os.cpu_count()
disk = shutil.disk_usage('/')
print(json.dumps({
    'cpu_count': cpu_count,
    'mem_used': mem_used,
    'mem_total': mem_total,
    'disk_used': disk.used,
    'disk_total': disk.total,
}))
`

/** Minimal SDK handle used by {@link EnvdBridge} and replaceable in unit tests. */
export interface EnvdSdkLike {
  getHost(port: number): string
  readonly commands: {
    list(opts?: { signal?: AbortSignal }): Promise<Array<{
      pid: number
      tag?: string
      cmd: string
      args: string[]
      cwd?: string
    }>>
    run(cmd: string, opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<{
      exitCode: number
      stdout: string
      stderr: string
    }>
    connect(pid: number, opts?: {
      onStdout?: (data: string) => void
      onStderr?: (data: string) => void
      retainOutput?: boolean
      timeoutMs?: number
      signal?: AbortSignal
    }): Promise<Pick<CommandHandle<undefined>, 'pid' | 'wait' | 'disconnect'>>
    kill(pid: number, opts?: { signal?: AbortSignal }): Promise<boolean>
  }
  readonly pty: {
    create(opts: {
      cols: number
      rows: number
      cwd?: string
      timeoutMs?: number
      onData: (data: Uint8Array) => void
      signal?: AbortSignal
    }): Promise<Pick<CommandHandle<string>, 'pid' | 'wait' | 'kill' | 'disconnect'>>
    sendInput(pid: number, data: Uint8Array, opts?: { signal?: AbortSignal }): Promise<void>
    resize(pid: number, size: { cols: number; rows: number }, opts?: { signal?: AbortSignal }): Promise<void>
    kill(pid: number, opts?: { signal?: AbortSignal }): Promise<boolean>
  }
  readonly files: {
    list(path: string, opts?: { signal?: AbortSignal }): Promise<Array<{
      name: string
      path: string
      type?: string
      size?: number
      modifiedTime?: Date
    }>>
    read(path: string, opts?: { format: 'stream'; signal?: AbortSignal }): Promise<ReadableStream<Uint8Array>>
  }
}

export function createEnvdSdk(material: SandboxMaterial): EnvdSdkLike {
  return new Sandbox({
    sandboxId: material.sandbox_id,
    sandboxDomain: material.sandbox_domain,
    domain: material.sandbox_domain,
    envdVersion: material.envd_version,
    envdAccessToken: material.envd_access_token,
    ...(material.traffic_access_token ? { trafficAccessToken: material.traffic_access_token } : {}),
    debug: false,
    retries: 0,
  }) as unknown as EnvdSdkLike
}

export interface OpenedEnvdPty {
  readonly lease: InteractiveSandboxLease
  readonly sdk: EnvdSdkLike
  readonly sandboxId: string
  readonly cwd: string
  readonly handle: Pick<CommandHandle<string>, 'pid' | 'wait' | 'kill' | 'disconnect'>
}

export class EnvdBridge {
  private metricsCache?: { readonly sandboxId: string; readonly expiresAtMs: number; readonly value: SandboxMetricsResponse }
  private manualPin?: {
    readonly lease: InteractiveSandboxLease
    readonly expiresAtMs: number
    readonly timer: NodeJS.Timeout
    readonly abortController: AbortController
  }

  constructor(
    private readonly getSessions: () => SandboxSessionsLike | undefined,
    private readonly sdkFactory: (material: SandboxMaterial) => EnvdSdkLike = createEnvdSdk,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly onPinChange?: (pinnedUntilMs?: number) => void,
  ) {}

  dispose(): void {
    this.clearManualPin()
  }

  private clearManualPin(): void {
    const existing = this.manualPin
    if (!existing) return
    this.manualPin = undefined
    clearTimeout(existing.timer)
    existing.abortController.abort()
    existing.lease.release()
    this.onPinChange?.(undefined)
  }

  /** Pin or unpin the active Sandbox lease to pause the 90s idle auto-release without occupying scheduler slots. */
  async setLeasePin(
    pinned: boolean,
    durationMs = DEFAULT_PIN_DURATION_MS,
    signal?: AbortSignal,
  ): Promise<{ pinned: boolean; pinnedUntilMs?: number }> {
    if (!pinned) {
      this.clearManualPin()
      return { pinned: false }
    }
    const sessions = this.requireSessions()
    this.clearManualPin()
    const abortController = new AbortController()
    const combined = signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal
    const lease = await sessions.acquireInteractiveLease({
      holdId: 'inspector-pin:manual',
      maxDurationMs: durationMs,
      signal: combined,
      createIfAbsent: true,
    })
    if (!lease) throw new Error('未能获取 Sandbox 保活租约')
    const expiresAtMs = Date.now() + durationMs
    const timer = setTimeout(() => {
      if (this.manualPin?.lease === lease) this.clearManualPin()
    }, durationMs)
    timer.unref()
    lease.signal.addEventListener('abort', () => {
      if (this.manualPin?.lease === lease) this.clearManualPin()
    }, { once: true })
    this.manualPin = { lease, expiresAtMs, timer, abortController }
    this.onPinChange?.(expiresAtMs)
    return { pinned: true, pinnedUntilMs: expiresAtMs }
  }

  private requireSessions(): SandboxSessionsLike {
    const sessions = this.getSessions()
    if (!sessions) {
      throw new Error('当前 Host 未挂载 transoWorkerBudget（Sandbox 租约服务不可用）')
    }
    return sessions
  }

  /** Explicitly ensure/wake a Sandbox instance when the developer clicks Connect/Wake. */
  async ensureSandbox(signal: AbortSignal): Promise<{ sandboxId: string }> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-ensure:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: true,
    })
    if (!lease) throw new Error('未能获取 Sandbox 实例租约')
    try {
      return { sandboxId: lease.material().sandbox_id }
    } finally {
      lease.release()
    }
  }

  /** List running envd commands/PTYs and detached `.jobs/*.json` metadata without spinning up idle Sandboxes. */
  async listProcesses(signal: AbortSignal, sid?: string): Promise<ProcessesResponse> {
    const sessions = this.getSessions()
    if (!sessions) {
      return { active: false, envdProcesses: [], backgroundJobs: [], fetchedAtMs: Date.now() }
    }
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-procs:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) {
      return { active: false, envdProcesses: [], backgroundJobs: [], fetchedAtMs: Date.now() }
    }
    try {
      const material = lease.material()
      const sdk = this.sdkFactory(material)
      const [rawProcesses, backgroundJobs] = await Promise.all([
        sdk.commands.list({ signal: lease.signal }),
        this.readBackgroundJobs(sdk, material.mounts.user, lease.signal, sid),
      ])
      const envdProcesses: EnvdProcessEntry[] = rawProcesses.map(proc => ({
        pid: proc.pid,
        ...(proc.tag ? { tag: proc.tag } : {}),
        cmd: proc.cmd,
        args: [...proc.args],
        ...(proc.cwd ? { cwd: proc.cwd } : {}),
      }))
      return {
        active: true,
        sandboxId: material.sandbox_id,
        envdProcesses,
        backgroundJobs,
        fetchedAtMs: Date.now(),
      }
    } finally {
      lease.release()
    }
  }

  /** Attach to a running envd command's live stdout/stderr stream. Disconnecting never kills the remote process. */
  async attachCommand(
    pid: number,
    signal: AbortSignal,
    onChunk: (stream: 'stdout' | 'stderr', chunk: string) => void,
    onEnd: (exitCode?: number, error?: string) => void,
  ): Promise<() => Promise<void>> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-attach:${pid}:${randomUUID()}`,
      maxDurationMs: ATTACH_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) throw new Error('当前没有活跃的 Sandbox 实例')
    const sdk = this.sdkFactory(lease.material())
    let closed = false
    const cleanup = async (handle?: Pick<CommandHandle<undefined>, 'disconnect'>): Promise<void> => {
      if (closed) return
      closed = true
      try {
        await handle?.disconnect()
      } catch (_error) {
        /* Detaching an already finished command is safe to ignore. */
      }
      lease.release()
    }
    try {
      const handle = await sdk.commands.connect(pid, {
        retainOutput: false,
        timeoutMs: 0,
        signal: lease.signal,
        onStdout: (data) => { if (!closed) onChunk('stdout', data) },
        onStderr: (data) => { if (!closed) onChunk('stderr', data) },
      })
      void handle.wait().then(
        (result) => {
          if (!closed) onEnd(result.exitCode)
          void cleanup(handle)
        },
        (error: unknown) => {
          const code = typeof error === 'object' && error !== null && 'exitCode' in error && typeof error.exitCode === 'number'
            ? error.exitCode
            : undefined
          const msg = error instanceof Error ? error.message : String(error)
          if (!closed) onEnd(code, code !== undefined ? undefined : msg)
          void cleanup(handle)
        },
      )
      return () => cleanup(handle)
    } catch (error) {
      lease.release()
      throw error
    }
  }

  /** Terminate one running envd process by PID. */
  async killProcess(pid: number, signal: AbortSignal): Promise<boolean> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-kill:${pid}:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) throw new Error('当前没有活跃的 Sandbox 实例')
    try {
      const sdk = this.sdkFactory(lease.material())
      return await sdk.commands.kill(pid, { signal: lease.signal })
    } finally {
      lease.release()
    }
  }

  /** List entries inside an allowed Sandbox mount directory. */
  async listFiles(rawPath: string | undefined, signal: AbortSignal): Promise<FilesListResponse> {
    const sessions = this.getSessions()
    if (!sessions) {
      return { active: false, path: rawPath ?? '', entries: [] }
    }
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-ls:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) {
      return { active: false, path: rawPath ?? '', entries: [] }
    }
    try {
      const material = lease.material()
      const target = rawPath && rawPath.trim()
        ? validateAllowedMountPath(rawPath, material.mounts)
        : material.mounts.user
      const sdk = this.sdkFactory(material)
      const rawEntries = await sdk.files.list(target, { signal: lease.signal })
      const entries: FileEntry[] = rawEntries
        .map((entry): FileEntry => ({
          name: entry.name,
          path: entry.path,
          type: entry.type === 'dir' ? 'dir' : entry.type === 'file' ? 'file' : 'unknown',
          ...(typeof entry.size === 'number' ? { size: entry.size } : {}),
          ...(entry.modifiedTime ? { modifiedTime: entry.modifiedTime.toISOString() } : {}),
        }))
        .sort((a, b) => {
          if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
          return a.name.localeCompare(b.name)
        })
      return {
        active: true,
        sandboxId: material.sandbox_id,
        path: target,
        mounts: material.mounts,
        entries,
      }
    } finally {
      lease.release()
    }
  }

  /** Stream a bounded tail of one allowed Sandbox file (default 64 KiB, max 512 KiB). */
  async readFileTail(rawPath: string, requestedTailBytes: number, signal: AbortSignal): Promise<FileReadResponse> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-read:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) throw new Error('当前没有活跃的 Sandbox 实例')
    try {
      const material = lease.material()
      const target = validateAllowedMountPath(rawPath, material.mounts)
      const tailBytes = Math.min(MAX_FILE_READ_BYTES, Math.max(1024, Math.floor(requestedTailBytes)))
      const sdk = this.sdkFactory(material)
      const stream = await sdk.files.read(target, { format: 'stream', signal: lease.signal })
      const reader = stream.getReader()
      const chunks: Buffer[] = []
      let buffered = 0
      let totalBytes = 0
      let truncated = false
      const hardCap = MAX_FILE_READ_BYTES * 8 // 4 MiB scan ceiling to avoid draining multi-GB files
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          lease.signal.throwIfAborted()
          const buf = Buffer.from(value)
          totalBytes += buf.byteLength
          chunks.push(buf)
          buffered += buf.byteLength
          while (buffered > tailBytes && chunks.length > 1) {
            const first = chunks.shift()
            if (first) buffered -= first.byteLength
            truncated = true
          }
          if (totalBytes >= hardCap) {
            truncated = true
            break
          }
        }
      } finally {
        await reader.cancel()
        reader.releaseLock()
      }
      const merged = Buffer.concat(chunks)
      const slice = merged.byteLength > tailBytes
        ? merged.subarray(merged.byteLength - tailBytes)
        : merged
      if (merged.byteLength > tailBytes) truncated = true
      return {
        path: target,
        content: slice.toString('utf8'),
        bytesRead: slice.byteLength,
        truncated,
      }
    } finally {
      lease.release()
    }
  }

  /** Stream raw bytes of one allowed Sandbox file for inline image preview or download (capped at 20 MiB). */
  async readFileRaw(rawPath: string, signal: AbortSignal): Promise<{
    readonly path: string
    readonly fileName: string
    readonly contentType: string
    readonly bytes: Uint8Array
  }> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-raw:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) throw new Error('当前没有活跃的 Sandbox 实例')
    try {
      const material = lease.material()
      const target = validateAllowedMountPath(rawPath, material.mounts)
      const sdk = this.sdkFactory(material)
      const stream = await sdk.files.read(target, { format: 'stream', signal: lease.signal })
      const reader = stream.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          lease.signal.throwIfAborted()
          const buf = Buffer.from(value)
          total += buf.byteLength
          if (total > MAX_RAW_FILE_BYTES) {
            throw new Error(`文件超过内联预览/下载上限（${String(MAX_RAW_FILE_BYTES / (1024 * 1024))} MiB）`)
          }
          chunks.push(buf)
        }
      } finally {
        await reader.cancel()
        reader.releaseLock()
      }
      const fileName = target.split('/').at(-1) || 'download.bin'
      return {
        path: target,
        fileName,
        contentType: inferMimeType(target),
        bytes: Buffer.concat(chunks),
      }
    } finally {
      lease.release()
    }
  }

  /** Terminate a detached `worker_submit` background job process group (`SIGTERM` -> `SIGKILL`). */
  async killBackgroundJob(
    params: { readonly sid: string; readonly jobId: string; readonly pid?: number; readonly pgid?: number },
    signal: AbortSignal,
  ): Promise<{ readonly killed: boolean; readonly target?: number; readonly reason?: string }> {
    const safeSid = sanitizeSid(params.sid)
    if (!safeSid) throw new Error('无效的 sid')
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(params.jobId)) throw new Error('无效的 jobId')
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-job-kill:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) throw new Error('当前没有活跃的 Sandbox 实例')
    try {
      const material = lease.material()
      const sdk = this.sdkFactory(material)
      const jobPath = validateAllowedMountPath(
        `${material.mounts.user}/sessions/${safeSid}/.jobs/${params.jobId}.json`,
        material.mounts,
      )
      const cmd = `python3 -c ${quoteShell(KILL_JOB_SCRIPT)} ${quoteShell(jobPath)} ${quoteShell(String(params.pgid ?? 0))} ${quoteShell(String(params.pid ?? 0))}`
      const res = await sdk.commands.run(cmd, {
        cwd: '/',
        timeoutMs: 10_000,
        signal: lease.signal,
      })
      if (res.exitCode !== 0) {
        throw new Error(res.stderr.trim() || `终止后台任务失败（exit ${String(res.exitCode)}）`)
      }
      const parsed = JSON.parse(res.stdout) as { killed?: boolean; target?: number; reason?: string }
      return {
        killed: parsed.killed === true,
        ...(typeof parsed.target === 'number' ? { target: parsed.target } : {}),
        ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      }
    } finally {
      lease.release()
    }
  }

  /** Inspect remote `.transo-worker-runs/*.lock` slots and `sessions/<sid>/checkpoints/*.json` stages. */
  async readBiotechState(signal: AbortSignal, filterSid?: string): Promise<BiotechStateResponse> {
    const sessions = this.getSessions()
    if (!sessions) {
      return { active: false, slots: [], checkpoints: [], fetchedAtMs: Date.now() }
    }
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-biotech:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) {
      return { active: false, slots: [], checkpoints: [], fetchedAtMs: Date.now() }
    }
    try {
      const material = lease.material()
      const sdk = this.sdkFactory(material)
      const slotsDirectory = `${material.mounts.user}/.transo-worker-runs`
      const [slots, checkpoints] = await Promise.all([
        this.probeRemoteSlots(sdk, slotsDirectory, lease.signal),
        this.readCheckpoints(sdk, material.mounts.user, lease.signal, filterSid),
      ])
      return {
        active: true,
        sandboxId: material.sandbox_id,
        slotsDirectory,
        slots,
        checkpoints,
        fetchedAtMs: Date.now(),
      }
    } finally {
      lease.release()
    }
  }

  private async probeRemoteSlots(
    sdk: EnvdSdkLike,
    slotsDirectory: string,
    signal: AbortSignal,
  ): Promise<RemoteSlotEntry[]> {
    try {
      const cmd = `python3 -c ${quoteShell(SLOT_PROBE_SCRIPT)} ${quoteShell(slotsDirectory)}`
      const res = await sdk.commands.run(cmd, {
        cwd: '/',
        timeoutMs: 5_000,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      if (res.exitCode !== 0) return []
      const parsed = JSON.parse(res.stdout) as unknown
      if (!Array.isArray(parsed)) return []
      return parsed
        .filter((item): item is { name: string; locked: boolean } =>
          typeof item === 'object' && item !== null && typeof item.name === 'string' && typeof item.locked === 'boolean')
        .map(item => ({ name: item.name, locked: item.locked }))
    } catch (_error) {
      return []
    }
  }

  private async readCheckpoints(
    sdk: EnvdSdkLike,
    userMount: string,
    signal: AbortSignal,
    filterSid?: string,
  ): Promise<CheckpointSummaryEntry[]> {
    const sessionsRoot = `${userMount}/sessions`
    let sids: string[] = []
    if (filterSid) {
      sids = [filterSid]
    } else {
      try {
        const dirs = await sdk.files.list(sessionsRoot, { signal })
        sids = dirs.filter(d => d.type === 'dir').map(d => d.name).slice(0, 20)
      } catch (_error) {
        return []
      }
    }
    const items: CheckpointSummaryEntry[] = []
    for (const sid of sids) {
      const ckptDir = `${sessionsRoot}/${sid}/checkpoints`
      let entries: Array<{ name: string; path: string; type?: string }>
      try {
        entries = await sdk.files.list(ckptDir, { signal })
      } catch (_error) {
        continue
      }
      for (const entry of entries) {
        if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue
        try {
          const stream = await sdk.files.read(entry.path, { format: 'stream', signal })
          const text = await readStreamText(stream, 64 * 1024, signal)
          const parsed = JSON.parse(text) as Record<string, unknown>
          items.push({
            sid,
            fileName: entry.name,
            path: entry.path,
            ...(typeof parsed.stage === 'string' ? { stage: parsed.stage } : {}),
            ...(typeof parsed.next === 'string' ? { next: parsed.next } : {}),
            ...(typeof parsed.time === 'string' ? { time: parsed.time } : {}),
            ...(typeof parsed.input_sha256 === 'string' ? { inputSha256: parsed.input_sha256 } : {}),
            outputsCount: Array.isArray(parsed.outputs) ? parsed.outputs.length : 0,
          })
        } catch (_error) {
          /* Ignore unreadable checkpoint JSON files. */
        }
      }
    }
    return items.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''))
  }

  /** Read Sandbox CPU/memory/disk metrics via envd `/metrics` with cgroup fallback. */
  async readMetrics(signal: AbortSignal): Promise<SandboxMetricsResponse> {
    const sessions = this.getSessions()
    if (!sessions) {
      return { active: false, source: 'none', fetchedAtMs: Date.now() }
    }
    const snap = sessions.getSnapshot()
    if (
      this.metricsCache
      && snap.sandboxId
      && this.metricsCache.sandboxId === snap.sandboxId
      && this.metricsCache.expiresAtMs > Date.now()
    ) {
      return this.metricsCache.value
    }
    const lease = await sessions.acquireInteractiveLease({
      holdId: `inspector-metrics:${randomUUID()}`,
      maxDurationMs: PROBE_HOLD_TTL_MS,
      signal,
      createIfAbsent: false,
    })
    if (!lease) {
      return { active: false, source: 'none', fetchedAtMs: Date.now() }
    }
    try {
      const material = lease.material()
      const sdk = this.sdkFactory(material)
      const fromEnvd = await this.tryEnvdMetrics(sdk, material, lease.signal)
      const result = fromEnvd ?? await this.tryCgroupMetrics(sdk, material.sandbox_id, lease.signal)
      this.metricsCache = {
        sandboxId: material.sandbox_id,
        expiresAtMs: Date.now() + METRICS_CACHE_TTL_MS,
        value: result,
      }
      return result
    } finally {
      lease.release()
    }
  }

  /** Open an interactive PTY backed by a dedicated non-slot keepalive lease. */
  async openPty(options: {
    readonly holdId: string
    readonly maxDurationMs: number
    readonly cols: number
    readonly rows: number
    readonly cwd?: string | undefined
    readonly onData: (data: Uint8Array) => void
    readonly signal: AbortSignal
  }): Promise<OpenedEnvdPty> {
    const sessions = this.requireSessions()
    const lease = await sessions.acquireInteractiveLease({
      holdId: options.holdId,
      maxDurationMs: options.maxDurationMs,
      signal: options.signal,
      createIfAbsent: true,
    })
    if (!lease) throw new Error('未能获取 Sandbox 交互终端租约')
    try {
      const material = lease.material()
      const cwd = options.cwd
        ? validateAllowedMountPath(options.cwd, material.mounts)
        : material.mounts.user
      const sdk = this.sdkFactory(material)
      const handle = await sdk.pty.create({
        cols: options.cols,
        rows: options.rows,
        cwd,
        timeoutMs: 0,
        onData: options.onData,
        signal: lease.signal,
      })
      return {
        lease,
        sdk,
        sandboxId: material.sandbox_id,
        cwd,
        handle,
      }
    } catch (error) {
      lease.release()
      throw error
    }
  }

  private async tryEnvdMetrics(
    sdk: EnvdSdkLike,
    material: SandboxMaterial,
    signal: AbortSignal,
  ): Promise<SandboxMetricsResponse | undefined> {
    try {
      const host = sdk.getHost(49983)
      const headers = new Headers({ 'X-Access-Token': material.envd_access_token })
      if (material.traffic_access_token) {
        headers.set('e2b-traffic-access-token', material.traffic_access_token)
      }
      const res = await this.fetchImpl(`https://${host}/metrics`, {
        method: 'GET',
        headers,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      if (!res.ok) return undefined
      const body = await res.json() as Record<string, unknown>
      return {
        active: true,
        sandboxId: material.sandbox_id,
        source: 'envd',
        ...(typeof body.cpu_count === 'number' ? { cpuCount: body.cpu_count } : {}),
        ...(typeof body.cpu_used_pct === 'number' ? { cpuUsedPct: body.cpu_used_pct } : {}),
        ...(typeof body.mem_used === 'number' ? { memUsedBytes: body.mem_used } : {}),
        ...(typeof body.mem_total === 'number' ? { memTotalBytes: body.mem_total } : {}),
        ...(typeof body.mem_cache === 'number' ? { memCacheBytes: body.mem_cache } : {}),
        ...(typeof body.disk_used === 'number' ? { diskUsedBytes: body.disk_used } : {}),
        ...(typeof body.disk_total === 'number' ? { diskTotalBytes: body.disk_total } : {}),
        fetchedAtMs: Date.now(),
      }
    } catch (_error) {
      return undefined
    }
  }

  private async tryCgroupMetrics(
    sdk: EnvdSdkLike,
    sandboxId: string,
    signal: AbortSignal,
  ): Promise<SandboxMetricsResponse> {
    try {
      const cmd = `python3 -c '${CGROUP_METRICS_PROBE.replaceAll("'", "'\\''")}'`
      const probe = await sdk.commands.run(cmd, {
        cwd: '/',
        timeoutMs: 5_000,
        signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
      })
      if (probe.exitCode === 0) {
        const data = JSON.parse(probe.stdout) as Record<string, unknown>
        return {
          active: true,
          sandboxId,
          source: 'cgroup',
          ...(typeof data.cpu_count === 'number' ? { cpuCount: data.cpu_count } : {}),
          ...(typeof data.mem_used === 'number' ? { memUsedBytes: data.mem_used } : {}),
          ...(typeof data.mem_total === 'number' ? { memTotalBytes: data.mem_total } : {}),
          ...(typeof data.disk_used === 'number' ? { diskUsedBytes: data.disk_used } : {}),
          ...(typeof data.disk_total === 'number' ? { diskTotalBytes: data.disk_total } : {}),
          fetchedAtMs: Date.now(),
        }
      }
    } catch (_error) {
      /* Fallback probe errors return an empty metrics response without failing the panel. */
    }
    return { active: true, sandboxId, source: 'none', fetchedAtMs: Date.now() }
  }

  private async readBackgroundJobs(
    sdk: EnvdSdkLike,
    userMount: string,
    signal: AbortSignal,
    filterSid?: string,
  ): Promise<RemoteBackgroundJobEntry[]> {
    const jobs: RemoteBackgroundJobEntry[] = []
    const sessionsRoot = `${userMount}/sessions`
    let sids: string[] = []
    if (filterSid) {
      sids = [filterSid]
    } else {
      try {
        const dirs = await sdk.files.list(sessionsRoot, { signal })
        sids = dirs.filter(d => d.type === 'dir').map(d => d.name).slice(0, 30)
      } catch (_error) {
        return []
      }
    }
    for (const sid of sids) {
      const jobsDir = `${sessionsRoot}/${sid}/.jobs`
      let entries: Array<{ name: string; path: string; type?: string }>
      try {
        entries = await sdk.files.list(jobsDir, { signal })
      } catch (_error) {
        continue
      }
      for (const entry of entries) {
        if (!entry.name.endsWith('.json') || entry.name.startsWith('.')) continue
        try {
          const stream = await sdk.files.read(entry.path, { format: 'stream', signal })
          const text = await readStreamText(stream, 64 * 1024, signal)
          const parsed = JSON.parse(text) as Record<string, unknown>
          if (typeof parsed.job_id !== 'string') continue
          jobs.push({
            jobId: parsed.job_id,
            sid: typeof parsed.sid === 'string' ? parsed.sid : sid,
            status: typeof parsed.status === 'string' ? parsed.status : 'unknown',
            ...(typeof parsed.file_name === 'string' ? { fileName: parsed.file_name } : {}),
            ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
            ...(typeof parsed.pgid === 'number' ? { pgid: parsed.pgid } : {}),
            ...(typeof parsed.started_at === 'string' ? { startedAt: parsed.started_at } : {}),
            ...(typeof parsed.finished_at === 'string' ? { finishedAt: parsed.finished_at } : {}),
            ...(typeof parsed.exit_code === 'number' ? { exitCode: parsed.exit_code } : {}),
            ...(typeof parsed.stdout_log === 'string' ? { stdoutLog: parsed.stdout_log } : {}),
            ...(typeof parsed.stderr_log === 'string' ? { stderrLog: parsed.stderr_log } : {}),
          })
        } catch (_error) {
          /* Ignore unreadable or half-written job records. */
        }
      }
    }
    return jobs
  }
}

async function readStreamText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const reader = stream.getReader()
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      signal.throwIfAborted()
      const buf = Buffer.from(value)
      bytes += buf.byteLength
      if (bytes > maxBytes) break
      chunks.push(buf)
    }
  } finally {
    await reader.cancel()
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}
