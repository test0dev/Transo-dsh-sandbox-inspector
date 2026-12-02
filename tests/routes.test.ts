import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EnvdBridge, type EnvdSdkLike } from '../src/host/envd-bridge.ts'
import { PtyManager } from '../src/host/pty-manager.ts'
import { registerInspectorRoutes } from '../src/host/routes.ts'
import { InspectorStore } from '../src/host/store.ts'
import type { ConnectionFetchRoute, HostConnectionLike, SandboxMaterial, SandboxSessionsLike } from '../src/host/types.ts'
import { ROUTES } from '../src/shared/protocol.ts'

const MATERIAL: SandboxMaterial = {
  sandbox_id: 'sbx-routes',
  sandbox_domain: 'r1.sandbox.aliyuncs.com',
  envd_version: '0.6.1',
  mounts: { user: '/data/user', shared: '/data/shared', lake: '/data/lake', skill_data: '/data/skills' },
  envd_access_token: 'super-secret-envd-token',
  exp: Math.floor(Date.now() / 1000) + 600,
}

void describe('registerInspectorRoutes', () => {
  void it('serves state, processes, files, metrics fallback, and respects kill disabled flag', async () => {
    const routes = new Map<string, ConnectionFetchRoute>()
    const connection: HostConnectionLike = {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        },
      },
    }

    const sessions: SandboxSessionsLike = {
      getSnapshot: () => ({
        state: 'active',
        sandboxId: MATERIAL.sandbox_id,
        mounts: MATERIAL.mounts,
        activeUsers: 1,
        backgroundJobIds: [],
        updatedAtMs: Date.now(),
      }),
      subscribeLease: () => () => undefined,
      async acquireInteractiveLease(opts) {
        return {
          signal: opts.signal,
          expiresAt: Date.now() + 600_000,
          material: () => MATERIAL,
          release: () => undefined,
        }
      },
    }

    const fakeSdk: EnvdSdkLike = {
      getHost: port => `${port}-${MATERIAL.sandbox_id}.${MATERIAL.sandbox_domain}`,
      commands: {
        list: async () => [{ pid: 42, cmd: 'python3', args: ['run.py'], cwd: '/data/user/sessions/s1' }],
        run: async (cmd) => {
          if (cmd.includes('.transo-worker-runs')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([{ name: '0.lock', locked: true }, { name: '1.lock', locked: false }]),
              stderr: '',
            }
          }
          if (cmd.includes('os.killpg')) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ killed: true, target: 4242 }),
              stderr: '',
            }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ cpu_count: 4, mem_used: 1024, mem_total: 4096, disk_used: 500, disk_total: 2000 }),
            stderr: '',
          }
        },
        connect: async () => { throw new Error('unused') },
        kill: async () => true,
      },
      pty: {
        create: async () => { throw new Error('unused') },
        sendInput: async () => undefined,
        resize: async () => undefined,
        kill: async () => true,
      },
      files: {
        list: async (path) => {
          if (path.endsWith('/sessions')) {
            return [{ name: 's1', path: `${path}/s1`, type: 'dir' }]
          }
          if (path.endsWith('/sessions/s1/checkpoints')) {
            return [{ name: 'step1.json', path: `${path}/step1.json`, type: 'file', size: 120 }]
          }
          if (path.endsWith('/sessions/s1/.jobs')) {
            return []
          }
          return [{ name: 'out.log', path: `${path}/out.log`, type: 'file', size: 12 }]
        },
        read: async (path) => new ReadableStream({
          start(controller) {
            if (path.endsWith('/step1.json')) {
              controller.enqueue(Buffer.from(JSON.stringify({
                stage: 'docking',
                next: 'scoring',
                time: '2026-12-02T01:00:00Z',
                outputs: ['a.csv', 'b.png', 'c.json'],
              })))
            } else {
              controller.enqueue(Buffer.from('hello world\n'))
            }
            controller.close()
          },
        }),
      },
    }

    const config = {
      maxRetainedCalls: 50,
      maxOutputBytesPerCall: 65_536,
      maxInteractivePtySessions: 2,
      ptyMaxDurationMs: 60_000,
      enableInteractivePty: true,
      enableProcessKill: false,
    }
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
    store.onLeaseChange(sessions.getSnapshot())

    // Simulate envd /metrics returning 404 so bridge falls back to cgroup probe.
    const bridge = new EnvdBridge(() => sessions, () => fakeSdk, async () => new Response(null, { status: 404 }))
    const ptyManager = new PtyManager(bridge, { maxSessions: 2, maxDurationMs: 60_000, enabled: true })
    const pluginAbort = new AbortController()
    const disposeRoutes = registerInspectorRoutes(connection, store, bridge, ptyManager, config, pluginAbort.signal)

    const stateRes = await routes.get(ROUTES.state)!.fetch(new Request(`http://localhost${ROUTES.state}`))
    const stateText = await stateRes.text()
    assert.equal(stateRes.status, 200)
    assert.ok(!stateText.includes('super-secret-envd-token'))

    const procRes = await routes.get(ROUTES.processes)!.fetch(new Request(`http://localhost${ROUTES.processes}`))
    const procJson = await procRes.json() as { active: boolean; envdProcesses: Array<{ pid: number }> }
    assert.equal(procJson.active, true)
    assert.equal(procJson.envdProcesses[0]?.pid, 42)

    const killRes = await routes.get(ROUTES.processKill)!.fetch(new Request(`http://localhost${ROUTES.processKill}`, {
      method: 'POST',
      body: JSON.stringify({ pid: 42 }),
    }))
    assert.equal(killRes.status, 403)

    const filesRes = await routes.get(ROUTES.filesList)!.fetch(new Request(`http://localhost${ROUTES.filesList}?path=/data/user`))
    const filesJson = await filesRes.json() as { entries: Array<{ name: string }> }
    assert.equal(filesJson.entries[0]?.name, 'out.log')

    const escapeRes = await routes.get(ROUTES.filesRead)!.fetch(new Request(`http://localhost${ROUTES.filesRead}?path=/etc/passwd`))
    assert.equal(escapeRes.status, 400)

    const readRes = await routes.get(ROUTES.filesRead)!.fetch(new Request(`http://localhost${ROUTES.filesRead}?path=/data/user/out.log`))
    const readJson = await readRes.json() as { content: string }
    assert.equal(readJson.content, 'hello world\n')

    const metricsRes = await routes.get(ROUTES.metrics)!.fetch(new Request(`http://localhost${ROUTES.metrics}`))
    const metricsJson = await metricsRes.json() as { source: string; cpuCount: number }
    assert.equal(metricsJson.source, 'cgroup')
    assert.equal(metricsJson.cpuCount, 4)

    const rawImgRes = await routes.get(ROUTES.filesRaw)!.fetch(new Request(`http://localhost${ROUTES.filesRaw}?path=/data/user/plot.png`))
    assert.equal(rawImgRes.status, 200)
    assert.equal(rawImgRes.headers.get('content-type'), 'image/png')
    assert.equal(rawImgRes.headers.get('x-content-type-options'), 'nosniff')
    assert.ok((rawImgRes.headers.get('content-security-policy') ?? '').includes('sandbox'))

    const rawDownloadRes = await routes.get(ROUTES.filesRaw)!.fetch(new Request(`http://localhost${ROUTES.filesRaw}?path=/data/user/plot.png&download=1`))
    assert.equal(rawDownloadRes.status, 200)
    assert.ok((rawDownloadRes.headers.get('content-disposition') ?? '').includes('attachment'))

    const rawEscapeRes = await routes.get(ROUTES.filesRaw)!.fetch(new Request(`http://localhost${ROUTES.filesRaw}?path=/etc/shadow`))
    assert.equal(rawEscapeRes.status, 400)

    const biotechRes = await routes.get(ROUTES.biotechState)!.fetch(new Request(`http://localhost${ROUTES.biotechState}`))
    const biotechJson = await biotechRes.json() as {
      active: boolean
      slots: Array<{ name: string; locked: boolean }>
      checkpoints: Array<{ stage?: string; outputsCount: number }>
    }
    assert.equal(biotechJson.active, true)
    assert.equal(biotechJson.slots.length, 2)
    assert.equal(biotechJson.slots[0]?.locked, true)
    assert.equal(biotechJson.checkpoints[0]?.stage, 'docking')
    assert.equal(biotechJson.checkpoints[0]?.outputsCount, 3)

    // Job kill respects enableProcessKill=false.
    const jobKillForbidden = await routes.get(ROUTES.jobKill)!.fetch(new Request(`http://localhost${ROUTES.jobKill}`, {
      method: 'POST',
      body: JSON.stringify({ sid: 's1', jobId: 'job-1', pid: 4242 }),
    }))
    assert.equal(jobKillForbidden.status, 403)

    // Lease pin acquires and releases keepalive hold cleanly.
    const pinOnRes = await routes.get(ROUTES.leasePin)!.fetch(new Request(`http://localhost${ROUTES.leasePin}`, {
      method: 'POST',
      body: JSON.stringify({ pinned: true, durationMs: 120_000 }),
    }))
    const pinOnJson = await pinOnRes.json() as { pinned: boolean; pinnedUntilMs?: number }
    assert.equal(pinOnRes.status, 200)
    assert.equal(pinOnJson.pinned, true)
    assert.ok(typeof pinOnJson.pinnedUntilMs === 'number')

    const pinOffRes = await routes.get(ROUTES.leasePin)!.fetch(new Request(`http://localhost${ROUTES.leasePin}`, {
      method: 'POST',
      body: JSON.stringify({ pinned: false }),
    }))
    const pinOffJson = await pinOffRes.json() as { pinned: boolean }
    assert.equal(pinOffRes.status, 200)
    assert.equal(pinOffJson.pinned, false)

    // Diagnostics export never leaks tokens.
    const exportRes = await routes.get(ROUTES.exportDiagnostics)!.fetch(new Request(`http://localhost${ROUTES.exportDiagnostics}`))
    const exportText = await exportRes.text()
    assert.equal(exportRes.status, 200)
    assert.ok((exportRes.headers.get('content-disposition') ?? '').includes('attachment'))
    assert.ok(!exportText.includes('super-secret-envd-token'))

    bridge.dispose()
    await disposeRoutes()
    assert.equal(routes.size, 0)
  })
})
