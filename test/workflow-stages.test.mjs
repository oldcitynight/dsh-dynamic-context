// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readRoleRecord } from '../revision-runtime.mjs'
import { unitReport, enterPlan, reviewRoot } from '../testing/unit-proposal.mjs'
import {
  scenario,
  install,
  stage,
  useReview,
  wake,
  rootOutcome,
  state
} from '../testing/workflow-regression.mjs'

const approve = { verdict: 'APPROVE', reason: 'Verified the scoped candidate.', issues: [] }
const direct = {
  scope_update: false,
  unit_planner: false,
  scope_audit: false,
  unit_plan_audit: false,
  unit_rebaseline: false,
  baseline_audit: false,
  task_reporter: false
}
const finish = async (f, limit = 8) => {
  for (let i = 0; i < limit && !state(f).supervision.finalReport; i++) {
    if (state(f).supervision.phase === 'READY') await f.next()
    else await f.advance()
  }
  assert.ok(state(f).supervision.finalReport)
}
function report(input) {
  return JSON.parse(
    reviewRoot({
      response_format: { type: 'json_object' },
      messages: [{ content: 'DYNAMIC_CONTEXT_TASK_REPORTER_V1' }, { content: JSON.stringify(input) }]
    }).text
  )
}
scenario(
  'all blueprint, baseline and report stages use custom decisions with built-ins disabled',
  { plan: ['first', 'old_end'], config: { unitFinalReport: true, rolePolicy: { activation: direct } } },
  async (f) => {
    const calls = []
    const delegate = (name, fn) =>
      stage(f, name, async (s, e) => {
        calls.push(name)
        await s.submitStage(fn(e.input))
      })
    let baseline
    delegate('UPDATE', (input) => {
      if (!input.approvedUnitBaseline) return enterPlan(input, ['first', 'old_end'])
      const old = input.blueprint.value,
        candidate = enterPlan(input, ['new_end'])
      candidate.nodes.unshift(...old.nodes)
      candidate.contextGraph.bindings.unshift(
        ...old.contextGraph.bindings
          .filter((b) => b.task !== old.scope.key)
          .map((b) =>
            b.task === 'old_end'
              ? { ...b, baseline: { ...b.baseline, objective: 'Inspect the revised fixture.' } }
              : b
          )
      )
      candidate.baseline = baseline
      for (const key of [old.scope.key, 'old_end'])
        candidate.modifications.push({ ...candidate.modifications[0], path: '/contextGraph/bindings/' + key })
      return candidate
    })
    delegate('UPDATE_AUDIT', () => approve)
    delegate('BASELINE_WRITE', (input) => ({
      baseline: { ...input.unitBaseline, objective: 'Review updated evidence.' },
      reason: 'New fixture requirements.'
    }))
    delegate('BASELINE_REVIEW', (input) => {
      baseline = input.baseline.after
      return approve
    })
    delegate('BASELINE_AUDIT', () => approve)
    delegate('FINAL_REPORT', report)
    const rt = f.r.workflow,
      owner = rt.claim(f.root, 'external')
    rt.submit(owner, {
      action: 'requestChange',
      eventId: 'blueprint',
      version: state(f).checksum,
      args: { reason: 'Create the initial children.' }
    })
    await f.advance()
    assert.equal(state(f).graph.state.plan.nodes.length, 3)
    rt.submit(owner, {
      action: 'requestRebaseline',
      eventId: 'baseline',
      version: state(f).checksum,
      args: { reason: 'New evidence.' }
    })
    await f.advance()
    await finish(f)
    assert.equal(rootOutcome(f), 'PASS')
    assert.deepEqual(state(f).contexts.bindings.find((b) => b.taskId === f.root).baseline, baseline)
    for (const name of [
      'UPDATE',
      'UPDATE_AUDIT',
      'BASELINE_WRITE',
      'BASELINE_REVIEW',
      'BASELINE_AUDIT',
      'FINAL_REPORT'
    ])
      assert.ok(calls.includes(name), name)
    const rec = readRoleRecord(f.r, state(f).supervision.finalReport.runId)
    assert.equal(rec.authority, 'workflow-stage')
    assert.equal(rec.binding.pluginId, 'stage-fixture')
    assert.equal(rec.role, null)
    assert.equal(rec.duty, 'task_reporter')
    assert.ok(
      !f.observed.some((r) =>
        [
          'DYNAMIC_CONTEXT_TASK_REPORTER_V1',
          'UNIT_REBASELINE_V2',
          'DYNAMIC_CONTEXT_SCOPE_AUDIT_V1',
          'DYNAMIC_CONTEXT_SCOPE_UPDATE_V1'
        ].includes(r.stage)
      )
    )
  }
)
scenario(
  'static repair stage invokes a registered alternate role and preserves worker trace',
  {
    invalidWorkerReport: true,
    configure: (project) => {
      const script = path.join(project, 'stages.mjs')
      fs.writeFileSync(
        script,
        "export const stages={REPAIR_RESULT:async s=>{await s.runStage('custom_repair')}}"
      )
      return {
        workflowFlows: { scripts: { betweenUnits: script } },
        rolePolicy: {
          activation: { result_repair: false },
          roles: {
            custom_repair: {
              type: 'review',
              enabled: true,
              context: 'CUSTOM_REPAIR_FIXTURE correct the report.'
            }
          }
        }
      }
    },
    response: ({ payload }) =>
      payload.messages[0].content.includes('CUSTOM_REPAIR_FIXTURE')
        ? { text: JSON.stringify(unitReport('Custom repair documented the original work.')) }
        : undefined
  },
  async (f) => {
    install(f, 'betweenUnits', useReview)
    await f.next()
    assert.equal(state(f).supervision.phase, 'REPAIR_RESULT')
    await f.advance()
    assert.equal(rootOutcome(f), 'PASS')
    assert.equal(f.nativeResponses, 1)
    const settled = state(f).supervision.outcomes[0]
    assert.equal(settled.result.summary, 'Custom repair documented the original work.')
    const row = f.r.workflow.journal
      .q("SELECT data FROM flow_invocation WHERE json_extract(data,'$.event.stage')='REPAIR_RESULT'")
      .get()
    const receipt = readRoleRecord(f.r, 'flow_stage_' + JSON.parse(row.data).id)
    assert.equal(receipt.actor.role, 'custom_repair')
    assert.equal(receipt.duty, 'result_repair')
  }
)
scenario(
  'blockage can rebaseline its own layer, wait for an event, and submit through the public stage',
  {
    plan: ['first', 'last'],
    rules: [{ id: 'after', when: { node: 'first', in: ['PASS'] } }],
    config: { rolePolicy: { activation: { unit_rebaseline: false } } }
  },
  async (f) => {
    await f.next()
    const first = state(f).graph.state.plan.nodes.find((n) => n.key === 'first')
    install(f, 'runUnit', () => false, first.id)
    install(
      f,
      'onBlockage',
      async (s) => {
        await s.wait('decision')
        await s.requestRebaseline({ reason: 'Rebuild stalled layer' })
      },
      f.root
    )
    stage(f, 'BASELINE_WRITE', async (s, e) => {
      await s.wait('baseline')
      await s.submitStage({
        baseline: { ...e.input.unitBaseline, objective: 'Inspect the corrected fixture.' },
        reason: 'The route was exhausted.'
      })
    })
    stage(f, 'BASELINE_REVIEW', async (s) => {
      await s.wait('independent-audit')
      await s.submitStage(approve)
    })
    await f.next()
    const s = state(f),
      paused = await f.r.handleBlockage({ expectedRevision: s.revision, baseChecksum: s.checksum })
    assert.equal(paused.reason, 'WORKFLOW_AWAITING_EVENT')
    const rt = f.r.workflow,
      owner = rt.claim(f.root, 'fixture')
    wake(f, rt.active('onBlockage', f.root), 'decision', 'first', owner)
    assert.equal((await f.advance()).name, 'baseline')
    wake(f, rt.active('betweenUnits', f.root), 'baseline', 'second', owner)
    assert.equal((await f.advance()).name, 'independent-audit')
    assert.equal(state(f).supervision.hierarchy.stage, 'BASELINE_REVIEW')
    assert.ok(!f.observed.some((r) => r.stage === 'UNIT_REBASELINE_V2'))
  }
)
for (const defect of ['no decision', 'invalid evidence', 'double submission'])
  scenario('stage refuses ' + defect, { config: { unitFinalReport: true } }, async (f) => {
    stage(f, 'FINAL_REPORT', async (s, e) => {
      if (defect === 'no decision') return
      const doc = report(e.input)
      if (defect === 'invalid evidence') doc.evidence[0].sha256 = '0'.repeat(64)
      await s.submitStage(doc)
      if (defect === 'double submission') await s.submitStage(doc)
    })
    await assert.rejects(f.next, (err) =>
      defect === 'double submission'
        ? err.code === 'FLOW_STAGE_ALREADY_SUBMITTED'
        : defect === 'no decision'
          ? err.code === 'FLOW_CONTROL_REQUIRED'
          : /EVIDENCE/.test(err.code)
    )
    assert.equal(state(f).supervision.finalReport, undefined)
  })

scenario(
  'custom blueprint edits prerequisite rules through the layer editor before candidate audit',
  {
    plan: ['first', 'last'],
    config: { rolePolicy: { activation: { unit_planner: false, unit_plan_audit: false } } }
  },
  async (f) => {
    stage(f, 'UPDATE', async (s, e) => {
      const result = await s.editRules('dynamic_context_set_rule_tree', {
        target: 'last',
        expected_revision: 0,
        rules: [{ id: 'ready', when: { node: 'first', in: ['PASS'] } }]
      })
      assert.ok(!result.error, JSON.stringify(result))
      await s.submitStage(enterPlan(e.input, ['first', 'last']))
    })
    stage(f, 'UPDATE_AUDIT', async (s) => {
      await s.submitStage(approve)
    })
    await f.next()
    const last = state(f).graph.state.plan.nodes.find((n) => n.key === 'last')
    assert.equal(last.rules[0].id, 'ready')
    await f.next()
    await f.next()
    assert.equal(rootOutcome(f), 'PASS')
  }
)
