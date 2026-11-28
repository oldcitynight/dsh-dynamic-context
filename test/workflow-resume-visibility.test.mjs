import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { scenario, install, rootOutcome, wake } from '../testing/workflow-regression.mjs'
import { enterPlan } from '../testing/unit-proposal.mjs'
import { durableConfigHash } from '../index.mjs'
import { projectInput, restricted } from '../workflow/visibility.mjs'
import { RoleDirectory } from '../workflow/roles.mjs'
import { readRoleRecord, roleRecordValue } from '../revision-runtime.mjs'
import { readStored, writeStored } from '../workflow-io.mjs'
import { priorScriptVariants } from '../workflow/script-recovery.mjs'
const all = ['contract', 'shared', 'report', 'tool', 'reasoning', 'role', 'event']
const keep = all.filter((key) => key !== 'reasoning')
const otherRole = { type: 'review', context: 'New disabled role.' }
const policies = {
  roleOnly: {},
  enabledExtension: {
    activation: { custom_r: true },
    modelBackends: { extra: { model: 'fixture-local' } },
    roleModels: { custom_r: 'extra' },
    roleStrategies: { custom_r: 'whitelist' }
  },
  modelBackends: { modelBackends: { not_used: { model: 'fixture-local' } } },
  roleModels: { roleModels: { custom_r: { model: 'fixture-local' } } },
  roleStrategies: { roleStrategies: { custom_r: 'whitelist' } },
  skills: { skills: [{ role: 'custom_r', file: 'new-skill.md' }] },
  roleTools: { roleTools: [{ role: 'custom_r', mode: 'whitelist', tools: ['fixture_read_a'] }] },
  toolErrors: {
    toolErrors: { rules: [{ role: 'custom_r', toolId: 'fixture_read_a', errorCode: 'FAKE_CODE' }] }
  }
}
for (const [name, extra] of Object.entries(policies)) {
  let change = false
  scenario(
    'unused policy / ' + name,
    {
      configure(project) {
        fs.writeFileSync(path.join(project, 'new-skill.md'), 'Read the local fixture.')
        return change ? { rolePolicy: { roles: { custom_r: otherRole }, ...extra } } : {}
      }
    },
    async (f) => {
      const review = async (layer) => {
        await layer.wait('hold')
        await layer.reviewResult()
      }
      install(f, 'betweenUnits', review)
      await f.next()
      const row = f.r.workflow.active('betweenUnits', f.root)
      wake(f, row, 'hold')
      const fingerprint = () => durableConfigHash(f.r.config, null, { fixture: 'unchanged' })
      const previous = fingerprint()
      change = true
      await f.restart()
      install(f, 'betweenUnits', review)
      const before = f.r.graph.read().checksum,
        count = f.observed.length
      let error
      try {
        await f.advance()
      } catch (e) {
        error = e.code ?? e.message
      }
      const changed = previous !== fingerprint(),
        moreRequests = f.observed.length - count
      console.log(
        'POLICY ' +
          JSON.stringify({
            name,
            changed,
            moreRequests,
            error: error ?? null,
            stage: f.r.graph.read().supervision.phase,
            unchanged: before === f.r.graph.read().checksum
          })
      )
      assert.equal(error, undefined)
      assert.equal(rootOutcome(f), 'PASS')
      assert.equal(changed, false)
    }
  )
}

const keys = [
  'capacity',
  'inherited',
  'boundTools',
  'reason',
  'currentSharedFacts',
  'unitRoute',
  'blockageSignal',
  'blockageReason',
  'rebaselineOption',
  'groupRoutes',
  'terminalExecutionUnit',
  'rootOutcome',
  'acceptedRoot',
  'planningRecord',
  'updateHistory',
  'changes',
  'modificationReport',
  'unitPlan',
  'contextUse',
  'unfinishedWork',
  'guidanceEvidence',
  'aliasContracts',
  'priorReview',
  'summary'
]
test('individual fields under only a reasoning restriction', () => {
  const sample = Object.fromEntries(keys.map((key) => [key, 'fixture']))
  const directory = new RoleDirectory({ roles: { unit_router: { information: all } } })
  const full = projectInput(sample, restricted(directory, 'unit_router'))
  const scoped = projectInput(sample, keep)
  const lost = keys.filter((key) => !Object.hasOwn(scoped, key))
  console.log(
    'FIELDS ' + JSON.stringify({ count: keys.length, lost, fullRetained: Object.keys(full).length })
  )
  assert.deepEqual(lost, [])
  assert.deepEqual(Object.keys(full), keys)
})

for (const restrictedRole of [false, true]) {
  const wire = {}
  scenario(
    'live router and final report, reasoning removed = ' + restrictedRole,
    {
      config: {
        unitFinalReport: true,
        ...(restrictedRole
          ? {
              rolePolicy: {
                roles: { unit_router: { information: keep }, task_reporter: { information: keep } }
              }
            }
          : {})
      },
      response: (req) => {
        const [s, u] = req.payload.messages
        for (const [role, marker] of [
          ['router', 'DYNAMIC_CONTEXT_UNIT_ROUTER_V1'],
          ['reporter', 'DYNAMIC_CONTEXT_TASK_REPORTER_V1']
        ]) {
          if (s.content.includes(marker)) wire[role] = Object.keys(JSON.parse(u.content))
        }
      }
    },
    async (f) => {
      await f.next()
      for (const role of ['router', 'reporter']) assert.ok(Array.isArray(wire[role]), role)
      const presence = Object.fromEntries(
        Object.entries({
          router: ['capacity', 'inherited', 'boundTools'],
          reporter: [
            'acceptedRoot',
            'rootOutcome',
            'terminalExecutionUnit',
            'planningRecord',
            'updateHistory',
            'aliasContracts'
          ]
        }).map(([role, fields]) => [role, fields.filter((k) => wire[role].includes(k))])
      )
      console.log('WIRE ' + JSON.stringify({ restrictedRole, presence }))
      assert.equal(presence.router.length, 3)
      assert.equal(presence.reporter.length, 6)
      assert.equal(rootOutcome(f), 'PASS')
    }
  )
}

for (const omit of ['contract', 'reasoning']) {
  let control,
    approved = false,
    planner = false
  scenario(
    'rebaseline this unit with only ' + omit + ' omitted',
    {
      config: { rolePolicy: { roles: { baseline_audit: { information: all.filter((k) => k !== omit) } } } },
      response: (req) => {
        const [system, user] = req.payload.messages,
          p = JSON.parse(user.content)
        if (system.content.includes('UNIT_REBASELINE_V2'))
          return {
            text: JSON.stringify({
              baseline: { ...p.unitBaseline, objective: 'Check amended criterion.' },
              reason: 'New test criterion.'
            })
          }
        if (system.content.includes('DYNAMIC_CONTEXT_BASELINE_AUDIT_V1')) {
          approved = true
          return {
            text: JSON.stringify({ verdict: 'APPROVE', reason: 'Checked the candidate.', issues: [] })
          }
        }
        if (p.approvedUnitBaseline) {
          planner = true
          control.abort(
            Object.assign(Error('WORKFLOW_PAUSE_REQUESTED'), { code: 'WORKFLOW_PAUSE_REQUESTED' })
          )
          return { text: '{}' }
        }
      }
    },
    async (f) => {
      control = new AbortController()
      const r = f.r,
        s = () => r.graph.read()
      r.workflow.submit(r.workflow.claim(f.root, 'operator'), {
        action: 'requestRebaseline',
        eventId: 'rebase',
        version: s().checksum,
        args: { reason: 'Check revised scope.' }
      })
      let error = null
      try {
        await r.continueSupervision({
          expectedRevision: s().revision,
          checkpointChecksum: s().checksum,
          signal: control.signal
        })
      } catch (e) {
        error = e.code ?? e.message
      }
      const hierarchy = s().supervision.hierarchy
      const rec = readRoleRecord(r, hierarchy.rebaseline.auditRunId)
      assert.equal(approved, true)
      assert.equal(rec.phase, 'COMPLETE')
      assert.equal(hierarchy.stage, 'UPDATE')
      const verdict = roleRecordValue(rec).verdict
      assert.equal(verdict, 'APPROVE')
      const evidence = {
        omit,
        role: rec.role,
        audit: rec.phase,
        verdict,
        phase: hierarchy.stage,
        retainedBaseline: !!JSON.parse(rec.payload.messages[1].content).baseline,
        hostProof: !!rec.baselineApproval,
        reachedPlanner: planner,
        error
      }
      console.log('BASELINE ' + JSON.stringify(evidence))
      assert.equal(evidence.retainedBaseline, omit !== 'contract')
      assert.ok(rec.baselineApproval.afterHash)
      assert.equal(rec.baselineApproval.scopeId, hierarchy.scopeId)
      assert.equal(planner, true)
      assert.equal(error, 'WORKFLOW_PAUSE_REQUESTED')
    }
  )
}

test('old raw configurations accept the distributed default while preserving explicit scripts and timeouts', () => {
  const raw = { model: 'test' }
  const variants = (workflowFlows) => priorScriptVariants({ ...raw, workflowFlows })
  assert.deepEqual(variants({ scripts: {}, deadlineMs: 1000 }).at(-1), raw)
  assert.equal(variants({ scripts: { runUnit: 'local.mjs' }, deadlineMs: 1000 }).length, 1)
  assert.equal(variants({ scripts: {}, deadlineMs: 71 }).length, 1)
})

test('role visibility applies to field owners, nested receipts, and raw graph change values', () => {
  const sample = {
    capacity: { allowedActions: ['EXECUTE'] },
    arbitrary: 'unknown',
    inherited: [{ summary: 'report', thinking: 'hidden' }],
    boundTools: ['read'],
    priorReview: 'role feedback',
    currentSharedFacts: ['shared'],
    aliasContracts: [{ acceptance: 'scope' }],
    terminalExecutionUnit: { acceptance: 'private' },
    changes: [
      { path: '/contextGraph/nodes/private', before: 'private-old', after: 'private-new' },
      { path: '/taskGraph/terminal', before: 'a', after: 'b' },
      { path: '/contextGraph/bindings/child/tools', before: ['read'], after: [] }
    ],
    testReceipts: [{ summary: 'tool result', reasoning_content: 'hidden' }]
  }
  assert.deepEqual(projectInput(sample, ['report']), { inherited: [{ summary: 'report' }] })
  assert.deepEqual(projectInput(sample, ['event']), { capacity: sample.capacity, changes: [] })
  assert.deepEqual(projectInput(sample, ['role']), { priorReview: 'role feedback' })
  assert.deepEqual(projectInput(sample, ['shared']), { currentSharedFacts: ['shared'] })
  assert.deepEqual(projectInput(sample, ['tool']), {
    boundTools: ['read'],
    testReceipts: [{ summary: 'tool result' }]
  })
  assert.deepEqual(projectInput(sample, ['contract']), {
    aliasContracts: sample.aliasContracts,
    terminalExecutionUnit: sample.terminalExecutionUnit
  })
  for (const [kind, index] of [
    ['shared', 0],
    ['contract', 1],
    ['tool', 2]
  ]) {
    assert.deepEqual(projectInput(sample, ['event', kind]).changes, [sample.changes[index]])
  }
  assert.equal(Object.hasOwn(projectInput(sample, keep), 'arbitrary'), false)
})

for (const [name, policy] of Object.entries({
  executor: { roleStrategies: { executor: 'blacklist' } },
  usedBackend: { modelBackends: { used: { model: 'changed-model' } }, roleModels: { executor: 'used' } },
  globalToolError: { toolErrors: { rules: ['fixture_read_a'] } }
})) {
  let change = false
  scenario(
    'a real host policy change at CHECK_RESULT is rejected before another request / ' + name,
    { configure: () => (change ? { rolePolicy: policy } : {}) },
    async (f) => {
      const review = async (layer) => {
        await layer.wait('hold')
        await layer.reviewResult()
      }
      install(f, 'betweenUnits', review)
      await f.next()
      wake(f, f.r.workflow.active('betweenUnits', f.root), 'hold')
      change = true
      await f.restart()
      install(f, 'betweenUnits', review)
      const head = f.r.graph.read().checksum,
        requests = f.observed.length
      await assert.rejects(f.advance(), { code: 'SUPERVISION_AUTHORITY_CHANGED' })
      assert.equal(f.r.graph.read().checksum, head)
      assert.equal(f.observed.length, requests)
      change = false
      await f.restart()
      install(f, 'betweenUnits', review)
      await f.advance()
      assert.equal(rootOutcome(f), 'PASS')
    }
  )
}

for (const mode of ['fresh', 'oldMissingProof', 'partialOldContract', 'wrongScope', 'wrongFingerprint']) {
  let auditCount = 0,
    planCount = 0,
    stop
  const omit = mode === 'partialOldContract' ? 'shared' : 'contract'
  scenario(
    'restricted baseline approval survives restart and binds the same candidate / ' + mode,
    {
      plan: ['finish'],
      config: { rolePolicy: { roles: { baseline_audit: { information: all.filter((k) => k !== omit) } } } },
      response: (req) => {
        if (!req.payload.response_format) return
        const [system, user] = req.payload.messages,
          input = JSON.parse(user.content)
        if (system.content.includes('UNIT_REBASELINE_V2'))
          return {
            text: JSON.stringify({
              baseline: { ...input.unitBaseline, objective: 'Verify the amended objective' },
              reason: 'Acceptance criterion changed.'
            })
          }
        if (system.content.includes('DYNAMIC_CONTEXT_BASELINE_AUDIT_V1')) {
          auditCount++
          assert.equal(!!input.baseline, omit !== 'contract')
          if (input.baseline) assert.equal(input.baseline.after.facts, undefined)
          return { text: JSON.stringify({ verdict: 'APPROVE', reason: 'Approved candidate.', issues: [] }) }
        }
        if (system.content.includes('DYNAMIC_CONTEXT_SCOPE_UPDATE_V1') && input.approvedUnitBaseline) {
          planCount++
          if (planCount === 1) {
            stop.abort(Object.assign(Error('WORKFLOW_PAUSE_REQUESTED'), { code: 'WORKFLOW_PAUSE_REQUESTED' }))
            return { text: '{}' }
          }
          const candidate = enterPlan(input, ['finish'])
          candidate.baseline = input.approvedUnitBaseline.baseline
          candidate.modifications.push({ ...candidate.modifications[0], path: '/contextGraph/bindings/root' })
          return { text: JSON.stringify(candidate) }
        }
      }
    },
    async (f) => {
      const r = f.r
      stop = new AbortController()
      r.workflow.submit(r.workflow.claim(f.root, 'fixture'), {
        action: 'requestRebaseline',
        eventId: 'root-baseline',
        version: r.graph.read().checksum,
        args: { reason: 'Amend the criterion.' }
      })
      const state = r.graph.read()
      await assert.rejects(
        r.continueSupervision({
          expectedRevision: state.revision,
          checkpointChecksum: state.checksum,
          signal: stop.signal
        }),
        { code: 'WORKFLOW_PAUSE_REQUESTED' }
      )
      const { auditRunId, baseline } = r.graph.read().supervision.hierarchy.rebaseline
      const file = path.join(r.config.directory, 'revisions', auditRunId, 'role.json')
      const record = JSON.parse(readStored(file))
      if (mode === 'wrongScope') record.baselineApproval.scopeId = 'other-scope'
      if (mode === 'wrongFingerprint') record.baselineApproval.afterHash = '0'.repeat(64)
      const incomplete = ['oldMissingProof', 'partialOldContract'].includes(mode)
      if (incomplete) delete record.baselineApproval
      if (mode !== 'fresh' && !writeStored(file, JSON.stringify(record)))
        fs.writeFileSync(file, JSON.stringify(record))
      await f.restart()
      if (['wrongScope', 'wrongFingerprint'].includes(mode)) {
        await assert.rejects(f.advance(), { code: 'UNIT_BASELINE_APPROVAL_REQUIRED' })
        assert.equal(planCount, 1)
        assert.equal(auditCount, 1)
        return
      }
      await f.advance()
      if (!rootOutcome(f)) await f.next()
      assert.equal(rootOutcome(f), 'PASS')
      assert.deepEqual(f.r.graph.read().contexts.bindings.find((b) => b.taskId === f.root).baseline, baseline)
      assert.equal(auditCount, incomplete ? 2 : 1)
      assert.equal(planCount, 2)
    }
  )
}
