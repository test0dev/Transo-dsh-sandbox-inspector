import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { InspectorStore } from '../src/host/store.ts'

const CAPS = {
  enableInteractivePty: true,
  enableProcessKill: true,
  maxInteractivePtySessions: 2,
  ptyMaxDurationMs: 60_000,
}

void describe('InspectorStore', () => {
  void it('enforces maxRetainedCalls ring buffer and bounds per-call output bytes', () => {
    const store = new InspectorStore({
      maxRetainedCalls: 2,
      maxOutputBytesPerCall: 10,
      capabilities: CAPS,
    })

    store.onWorkerStart({
      callId: 'c1',
      backend: 'sandbox',
      kind: 'run',
      operation: 'put_and_run',
      sid: 's1',
      label: 'a.py',
      startedAtMs: 1,
    })
    store.onWorkerStart({
      callId: 'c2',
      backend: 'sandbox',
      kind: 'run',
      operation: 'put_and_run',
      sid: 's1',
      label: 'b.py',
      startedAtMs: 2,
    })
    store.onWorkerStart({
      callId: 'c3',
      backend: 'sandbox',
      kind: 'query',
      operation: 'exec',
      label: 'info',
      startedAtMs: 3,
    })

    const state = store.getState()
    assert.deepEqual(state.calls.map(c => c.callId), ['c3', 'c2'])
    assert.equal(store.getCallDetail('c1'), undefined)

    store.onWorkerOutput({ callId: 'c2', stream: 'stdout', chunk: '123456', timestampMs: 10 })
    store.onWorkerOutput({ callId: 'c2', stream: 'stderr', chunk: '789012', timestampMs: 11 })
    const detail = store.getCallDetail('c2')
    assert.ok(detail !== undefined)
    assert.equal(detail.outputTruncated, true)
    assert.ok(detail.outputBytes <= 10)
    assert.equal(detail.output.map(o => o.chunk).join(''), '789012')
  })

  void it('isolates failing SSE subscribers so healthy listeners still receive events', () => {
    const store = new InspectorStore({
      maxRetainedCalls: 10,
      maxOutputBytesPerCall: 1024,
      capabilities: CAPS,
    })
    const seen: string[] = []
    store.subscribe(() => { throw new Error('broken client') })
    const unsub = store.subscribe((ev) => { seen.push(ev.type) })

    store.onLeaseChange({
      state: 'active',
      sandboxId: 'sbx-1',
      activeUsers: 1,
      backgroundJobIds: [],
      updatedAtMs: Date.now(),
    })
    store.onWorkerStart({
      callId: 'c1',
      backend: 'sandbox',
      kind: 'run',
      operation: 'put_and_run',
      label: 'ok.py',
      startedAtMs: 100,
    })
    store.onWorkerPhase({
      callId: 'c1',
      phase: 'succeeded',
      timestampMs: 200,
      exitCode: 0,
    })

    assert.deepEqual(seen, ['lease.change', 'call.start', 'call.phase'])
    unsub()
  })
})
