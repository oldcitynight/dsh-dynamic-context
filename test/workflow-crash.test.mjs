// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import test from 'node:test'
import { startFakeLlama } from '../testing/fake-llama.mjs'
import { unitBackend, unitReport } from '../testing/unit-proposal.mjs'
const format = process.env.DSH_FIXTURE_STORAGE_FORMAT ?? 'files'
for (const mode of [
  'before',
  'after',
  'legacy',
  'foreign',
  'settlement',
  'settlement-graph',
  'proposal',
  'native-review'
])
  test(format + ' process death and remount ' + mode, async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-crash-')))
    fs.mkdirSync(path.join(root, 'work'))
    let workers = 0
    const endpoint = await startFakeLlama({
      respond: unitBackend(() => {
        workers++
        return { text: JSON.stringify(unitReport('Checked once.')) }
      })
    })
    try {
      async function run(phase) {
        const child = fork(
          new URL('../testing/workflow-crash-child.mjs', import.meta.url),
          [mode, format, root, endpoint.origin, phase],
          { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }
        )
        let stderr = ''
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', (data) => {
          stderr += data
        })
        const end = once(child, 'exit')
        t.after(async () => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          await end
        })
        const result = await end
        assert.deepEqual(result, phase === 'stop' ? [null, 'SIGKILL'] : [0, null], stderr)
      }
      await run('stop')
      await run('restore')
      assert.equal(workers, ['before', 'after', 'legacy', 'native-review'].includes(mode) ? 1 : 0)
      assert.deepEqual(endpoint.errors, [])
    } finally {
      await endpoint.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
