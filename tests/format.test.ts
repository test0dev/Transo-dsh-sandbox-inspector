import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  delimitedSeparator,
  extractUserScript,
  isImageFile,
  isJsonFile,
  parseCallLabel,
  parseDelimitedTable,
} from '../src/client/format.ts'
import type { ObservedCallSummary } from '../src/shared/protocol.ts'

function stubCall(overrides: Partial<ObservedCallSummary>): ObservedCallSummary {
  return {
    callId: 'sbx1-r1',
    backend: 'sandbox',
    kind: 'run',
    operation: 'put_and_run',
    label: 'analyze.py',
    phase: 'succeeded',
    startedAtMs: 1,
    updatedAtMs: 2,
    outputBytes: 0,
    outputTruncated: false,
    hasScriptPreview: true,
    hasUserScriptPreview: false,
    ...overrides,
  }
}

void describe('parseCallLabel', () => {
  void it('prefers host displayLabel and classifies bounded, probe, and artifact calls', () => {
    const withDisplay = parseCallLabel(stubCall({
      label: 'llps_verify_a.py.bounded-0c7e1bc7-ac40-404a-9b89-7dafa7dd0168.py',
      displayLabel: 'llps_verify_a.py',
    }))
    assert.deepEqual(withDisplay, {
      displayName: 'llps_verify_a.py',
      tag: 'bounded',
      category: 'script',
    })

    const bounded = parseCallLabel(stubCall({
      label: 'llps_verify_a.py.bounded-0c7e1bc7-ac40-404a-9b89-7dafa7dd0168.py',
    }))
    assert.deepEqual(bounded, {
      displayName: 'llps_verify_a.py',
      tag: 'bounded',
      category: 'script',
    })

    const probe = parseCallLabel(stubCall({
      label: 'worker-job-status-e427d1e4-2e3b-443b-95c9-0b746ac8a204.py',
      ephemeral: true,
    }))
    assert.deepEqual(probe, {
      displayName: 'worker-job-status',
      tag: 'probe',
      category: 'probe',
    })

    const artifact = parseCallLabel(stubCall({
      operation: 'fetch_workspace_artifact',
      label: 'egfr_tki_profile.png',
    }))
    assert.deepEqual(artifact, {
      displayName: 'egfr_tki_profile.png',
      tag: 'artifact',
      category: 'transfer',
    })
  })
})

void describe('extractUserScript', () => {
  void it('uses host-provided userScriptPreview when present', () => {
    const res = extractUserScript({
      userScriptPreview: 'import pandas as pd\nprint(1)\n',
      scriptPreview: 'def acquire_run_slot():\n    pass\n',
    })
    assert.equal(res.userScript, 'import pandas as pd\nprint(1)\n')
    assert.equal(res.hasWrapper, true)
  })

  void it('falls back to unpacking boundedWorkerScript source.write_text payload', () => {
    const userCode = 'print("hello, world")\n'
    const wrapped = [
      'def acquire_run_slot():',
      '    pass',
      `source.write_text(${JSON.stringify(userCode)}, encoding='utf-8')`,
    ].join('\n')
    const res = extractUserScript({ scriptPreview: wrapped })
    assert.equal(res.userScript, userCode)
    assert.equal(res.wrapperScript, wrapped)
    assert.equal(res.hasWrapper, true)
  })
})

void describe('file type helpers & parseDelimitedTable', () => {
  void it('detects image, json, and delimited file extensions', () => {
    assert.equal(isImageFile('/data/user/plot.PNG'), true)
    assert.equal(isImageFile('/data/user/plot.svg'), true)
    assert.equal(isImageFile('/data/user/plot.csv'), false)
    assert.equal(isJsonFile('/data/user/stats.json'), true)
    assert.equal(delimitedSeparator('/data/user/table.csv'), ',')
    assert.equal(delimitedSeparator('/data/user/table.tsv'), '\t')
    assert.equal(delimitedSeparator('/data/user/notes.txt'), undefined)
  })

  void it('parses RFC-4180 quoted CSV rows and enforces maxRows', () => {
    const csv = 'gene,"desc, note",score\nTP53,"tumor ""p53"", key",0.99\nEGFR,receptor,0.85\nMYC,oncogene,0.77\n'
    const parsed = parseDelimitedTable(csv, ',', 2)
    assert.deepEqual(parsed.headers, ['gene', 'desc, note', 'score'])
    assert.deepEqual(parsed.rows, [
      ['TP53', 'tumor "p53", key', '0.99'],
      ['EGFR', 'receptor', '0.85'],
    ])
    assert.equal(parsed.truncatedRows, true)
  })
})
