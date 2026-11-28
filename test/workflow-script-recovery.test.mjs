// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createWorkflowScriptArchive } from 'dsh-better-task-grapth/workflow-sdk'
import { digest } from 'dsh-better-task-grapth/core'
import { scenario, state, rootOutcome, wake } from '../testing/workflow-regression.mjs'
import { flowSettings } from '../workflow/runtime.mjs'

test('the settings reject duplicate recoveries for an invocation and allow independent workflow IDs', () => {
  const row = {
    workflowId: 'alpha',
    invocationId: 'a'.repeat(64),
    sha256: 'b'.repeat(64),
    archive: 'receipt.json',
    provenance: 'release-copy',
    sourceRef: 'fixture-release-1'
  }
  assert.equal(flowSettings.safeParse({ legacyScriptRecovery: [row, row] }).success, false)
  assert.equal(
    flowSettings.safeParse({ legacyScriptRecovery: [row, { ...row, workflowId: 'beta' }] }).success,
    true
  )
  for (const change of [{ provenance: 'automatic' }, { provenance: 'operator-selected' }, { sourceRef: ' ' }])
    assert.equal(flowSettings.safeParse({ legacyScriptRecovery: [{ ...row, ...change }] }).success, false)
  assert.equal(
    flowSettings.safeParse({ legacyScriptRecovery: [{ ...row, provenance: 'original-environment' }] }).success,
    true
  )
})

let directive
scenario(
  'a pinned legacy invocation resumes after its source and configuration are removed',
  {
    configure(projectRoot) {
      const file = path.join(projectRoot, 'unit.mjs')
      if (!directive) {
        fs.writeFileSync(
          file,
          "import {end} from './result.mjs'; export async function runUnit(u){await u.wait('first');await u.wait('second');return end}"
        )
        fs.writeFileSync(path.join(projectRoot, 'result.mjs'), 'export const end=true')
      }
      return {
        workflowFlows: {
          scripts: { runUnit: file },
          ...(directive?.length ? { legacyScriptRecovery: directive } : {})
        }
      }
    }
  },
  async (f) => {
    try {
      const initial = await f.next()
      assert.equal(initial.reason, 'WORKFLOW_AWAITING_EVENT')
      let row = f.r.workflow.active('runUnit', f.root)
      const { dependencies, ...legacy } = row.binding
      assert.equal(Object.keys(dependencies).length, 1)
      const invocation = row.id
      f.r.workflow.journal.save({ ...row, binding: legacy })
      const p = path.join(f.projectRoot, 'approved.json')
      const archive = await createWorkflowScriptArchive({ sourceRoot: f.projectRoot, entry: 'unit.mjs' })
      fs.writeFileSync(p, archive.bytes)
      directive = [
        {
          workflowId: f.r.workflowId,
          invocationId: row.id,
          archive: p,
          sha256: archive.sha256,
          provenance: 'original-environment',
          sourceRef: 'original deployment snapshot'
        }
      ]
      fs.unlinkSync(legacy.file)
      fs.unlinkSync(path.join(f.projectRoot, 'result.mjs'))
      await f.restart()
      row = f.r.workflow.active('runUnit', f.root)
      const control = f.r.workflow.registry.forWorkflow(f.r.workflowId)
      const owner = control.claim(f.root, 'worker', { previousGeneration: f.r.workflow.generation(f.root) })
      wake(f, row, 'first', 'wake-first', owner)
      assert.equal((await f.next()).name, 'second')
      const old = (db) => db.scriptRecovery(invocation)
      assert.equal(old(f.r.workflow.journal).bindingHash, digest(legacy))
      assert.equal(createHash('sha256').update(old(f.r.workflow.journal).body).digest('hex'), archive.sha256)
      fs.unlinkSync(p)
      directive = []
      await f.restart()
      row = f.r.workflow.active('runUnit', f.root)
      wake(f, row, 'second', 'wake-second', owner)
      await f.next()
      assert.equal(rootOutcome(f), 'PASS')
      assert.equal(f.r.workflow.inspect(f.root).events({ kinds: ['legacy-script-recovered'] }).rows.length, 1)
      assert.equal(state(f).supervision.outcomes.length, 1)
    } finally {
      directive = undefined
    }
  }
)

let extension
scenario(
  'an operator can add a previously unbound computed module and keep the original archived bytes and completed waits',
  {
    configure(projectRoot) {
      const entry = path.join(projectRoot, 'entry.mjs')
      if (!extension) {
        fs.writeFileSync(
          entry,
          "import {suffix} from './receipt.mjs'; export async function runUnit(u){await u.wait('one');await u.wait('two');return (await import('./'+suffix+'.mjs')).pass}"
        )
        fs.writeFileSync(path.join(projectRoot, 'receipt.mjs'), "export const suffix='choice'")
        fs.writeFileSync(path.join(projectRoot, 'choice.mjs'), 'export const pass=true')
      }
      return {
        workflowFlows: {
          scripts: { runUnit: entry },
          ...(extension?.length ? { legacyScriptRecovery: extension } : {})
        }
      }
    }
  },
  async (f) => {
    try {
      await f.next()
      const row = f.r.workflow.active('runUnit', f.root)
      const { dependencies, ...legacy } = row.binding
      f.r.workflow.journal.save({ ...row, binding: legacy })
      const options = { sourceRoot: f.projectRoot, entry: 'entry.mjs' }
      const partial = await createWorkflowScriptArchive(options),
        complete = await createWorkflowScriptArchive({ ...options, include: ['choice.mjs'] })
      fs.writeFileSync(path.join(f.projectRoot, 'receipt.mjs'), "export const suffix='other'")
      const changed = await createWorkflowScriptArchive({ ...options, include: ['choice.mjs'] })
      const file = path.join(f.projectRoot, 'approved.json')
      const configure = (item, prior) => {
        fs.writeFileSync(file, item.bytes)
        extension = [
          {
            workflowId: f.r.workflowId,
            invocationId: row.id,
            archive: file,
            sha256: item.sha256,
            provenance: 'release-copy',
            sourceRef: 'fixture-release-1',
            ...(prior ? { extends: prior } : {})
          }
        ]
      }
      configure(partial)
      await f.restart()
      const owner = f.r.workflow.claim(f.root, 'maintainer')
      wake(f, row, 'one', 'wake-one', owner)
      assert.equal((await f.next()).name, 'two')
      wake(f, f.r.workflow.active('runUnit', f.root), 'two', 'wake-two', owner)
      await assert.rejects(f.next(), { code: 'FLOW_SCRIPT_DEPENDENCY_UNBOUND' })
      configure(changed, partial.sha256)
      await f.restart()
      await assert.rejects(f.next(), { code: 'FLOW_SCRIPT_ARCHIVE_NOT_EXTENSION' })
      assert.equal(f.r.workflow.journal.scriptRecovery(row.id).sha256, partial.sha256)
      configure(complete, partial.sha256)
      extension[0].sourceRef = 'unrelated-release'
      await f.restart()
      await assert.rejects(f.next(), { code: 'FLOW_SCRIPT_RECOVERY_CONFLICT' })
      assert.equal(f.r.workflow.journal.scriptRecovery(row.id).sourceRef, 'fixture-release-1')
      configure(complete, partial.sha256)
      await f.restart()
      await f.next()
      assert.equal(rootOutcome(f), 'PASS')
      assert.equal(f.r.workflow.journal.scriptRecovery(row.id).sha256, complete.sha256)
      const rows = f.r.workflow
        .inspect(f.root)
        .events({ kinds: ['legacy-script-recovered', 'legacy-script-extended'] }).rows
      assert.deepEqual(
        rows.map((r) => r.kind),
        ['legacy-script-recovered', 'legacy-script-extended']
      )
      assert.equal(rows[1].value.extends, partial.sha256)
    } finally {
      extension = undefined
    }
  }
)
