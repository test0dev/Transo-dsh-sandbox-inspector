import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { EnvdBridge, type EnvdSdkLike } from '../src/host/envd-bridge.ts'
import { PtyManager } from '../src/host/pty-manager.ts'
import type { SandboxMaterial, SandboxSessionsLike } from '../src/host/types.ts'
import type { PtyStreamEvent } from '../src/shared/protocol.ts'

const MATERIAL: SandboxMaterial = {
  sandbox_id: 'sbx-test',
  sandbox_domain: 'r1.sandbox.aliyuncs.com',
  envd_version: '0.6.1',
  mounts: { user: '/data/user', shared: '/data/shared', lake: '/data/lake', skill_data: '/data/skills' },
  envd_access_token: 'secret-envd-token',
  exp: Math.floor(Date.now() / 1000) + 600,
}

void describe('PtyManager', () => {
  void it('buffers early output, enforces concurrency limit, and releases leases on close/dispose', async () => {
    const releasedHolds: string[] = []
    const killedPids: number[] = []
    const inputs: string[] = []
    let nextPid = 100
    const exitDeferreds: Array<PromiseWithResolvers<{ exitCode: number; stdout: string; stderr: string }>> = []

    const sessions: SandboxSessionsLike = {
      getSnapshot: () => ({
        state: 'active',
        sandboxId: MATERIAL.sandbox_id,
        mounts: MATERIAL.mounts,
        activeUsers: 0,
        backgroundJobIds: [],
        updatedAtMs: Date.now(),
      }),
      subscribeLease: () => () => undefined,
      async acquireInteractiveLease(opts) {
        return {
          signal: opts.signal,
          expiresAt: Date.now() + 600_000,
          material: () => MATERIAL,
          release: () => { releasedHolds.push(opts.holdId) },
        }
      },
    }

    const fakeSdk: EnvdSdkLike = {
      getHost: port => `${port}-${MATERIAL.sandbox_id}.${MATERIAL.sandbox_domain}`,
      commands: {
        list: async () => [],
        run: async () => ({ exitCode: 0, stdout: '{}', stderr: '' }),
        connect: async () => { throw new Error('unused') },
        kill: async () => true,
      },
      pty: {
        async create(opts) {
          const pid = ++nextPid
          const deferred = Promise.withResolvers<{ exitCode: number; stdout: string; stderr: string }>()
          exitDeferreds.push(deferred)
          opts.onData(Buffer.from('welcome> '))
          return {
            pid,
            wait: () => deferred.promise,
            kill: async () => { killedPids.push(pid); return true },
            disconnect: async () => undefined,
          }
        },
        async sendInput(_pid, data) {
          inputs.push(Buffer.from(data).toString('utf8'))
        },
        async resize() {},
        async kill(pid) {
          killedPids.push(pid)
          return true
        },
      },
      files: {
        list: async () => [],
        read: async () => new ReadableStream(),
      },
    }

    const bridge = new EnvdBridge(() => sessions, () => fakeSdk)
    const manager = new PtyManager(bridge, { maxSessions: 1, maxDurationMs: 60_000, enabled: true })

    const opened = await manager.open({ cols: 80, rows: 24, signal: new AbortController().signal })
    assert.equal(opened.sandboxId, 'sbx-test')
    assert.equal(opened.cwd, '/data/user')

    await assert.rejects(
      manager.open({ cols: 80, rows: 24, signal: new AbortController().signal }),
      /上限/,
    )

    const events: PtyStreamEvent[] = []
    const detach = manager.attachStream(opened.ptyId, ev => events.push(ev))
    assert.equal(events[0]?.type, 'ready')
    assert.equal(events[1]?.type, 'data')
    assert.equal(Buffer.from(events[1].type === 'data' ? events[1].base64 : '', 'base64').toString('utf8'), 'welcome> ')

    await manager.sendInput(opened.ptyId, 'ls\n')
    await manager.resize(opened.ptyId, 120, 40)
    assert.deepEqual(inputs, ['ls\n'])

    detach()
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(manager.activeCount(), 0)
    assert.equal(killedPids.length, 1)
    assert.equal(releasedHolds.length, 1)
  })
})
