// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { hierarchyContext } from '../hierarchy-context.mjs'
import { unitReport } from '../testing/unit-proposal.mjs'
import {
  scenario,
  install,
  useReview,
  wake,
  rootOutcome,
  state,
  signal
} from '../testing/workflow-regression.mjs'

for (const gate of ['PLAN_REVIEW', 'GROUP_REVIEW'])
  scenario('custom ' + gate + ' settles its exact gate', { plan: ['first', 'last'] }, async (f) => {
    let submitted = 0
    install(f, 'betweenUnits', async (layer, e) => {
      if (e.kind !== 'gate' || e.gate !== gate) {
        await useReview(layer, e)
        return
      }
      const { input } = hierarchyContext(f.r, state(f), f.root, { signal: signal() })
      const decision =
        e.gate === 'GROUP_REVIEW'
          ? {
              action: 'PASS',
              summary: 'Checked both children.',
              limitations: [],
              children: input.reports.map((row) => ({
                nodeId: row.value.taskId,
                conclusion: 'SATISFIED',
                reason: 'Verified child.',
                evidence: [
                  {
                    source: row.source,
                    sha256: row.sha256,
                    path: '/result/summary',
                    quote: row.value.result.summary
                  }
                ]
              }))
            }
          : null
      if (decision) {
        const before = state(f).checksum
        assert.throws(() =>
          f.r.workflow.control(
            'betweenUnits',
            f.root,
            'invalid-group',
            'commitGate',
            { reason: 'Missing children', decision: { ...decision, children: [] } },
            before,
            e
          )
        )
        assert.equal(state(f).checksum, before)
      }
      await layer.commitGate({ reason: 'Evidence reviewed', ...(decision ? { decision } : {}) })
      submitted++
    })
    await f.next()
    await f.next()
    await f.next()
    assert.ok(submitted > 0)
    assert.equal(rootOutcome(f), 'PASS')
    assert.ok(
      state(f).graph.events.some((e) => e.type === 'SCOPE_REVIEWED' && e.data.runId.startsWith('flow_'))
    )
  })

scenario(
  'parent false and terminal PASS remain distinct throughout audit',
  { plan: ['first', 'last'] },
  async (f) => {
    install(
      f,
      'runUnit',
      async (u) => {
        await u.plan()
        await u.children()
        return false
      },
      f.root
    )
    await f.next()
    await f.next()
    await f.next()
    const calls = f.observed.filter((r) => r.stage === 'DYNAMIC_CONTEXT_GROUP_FINAL_V1')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].proposedEnd, 'FAILED')
    assert.equal(calls[0].completionRequest, 'FAILED')
    assert.equal(calls[0].terminalOutcome, 'PASS')
    assert.equal(rootOutcome(f), 'PASS')
  }
)
scenario('matching native outcome retains custom summary and original work report', {}, async (f) => {
  install(f, 'runUnit', async (u) => {
    const result = await u.execute()
    await u.report({ summary: 'Reviewed by unit.' })
    return result
  })
  await f.next()
  const outcome = state(f).supervision.outcomes[0]
  assert.equal(outcome.result.summary, 'Reviewed by unit.')
  assert.deepEqual(
    outcome.result.executionReport.workHistory,
    unitReport('Native worker evidence.').executionReport.workHistory
  )
  assert.equal(f.nativeResponses, 1)
})
scenario('two waits after settlement survive remount with one effect and one approval', {}, async (f) => {
  let tail = 0
  const script = async (l, e) => {
    await l.commit({ proposal: e.proposal, reason: 'Checked' })
    await l.wait('one')
    await l.wait('two')
    tail++
  }
  install(f, 'runUnit', () => true)
  install(f, 'betweenUnits', script)
  assert.equal((await f.next()).reason, 'WORKFLOW_AWAITING_EVENT')
  await f.restart()
  install(f, 'betweenUnits', script)
  const r = f.r.workflow,
    row = r.active('betweenUnits', f.root),
    token = r.claim(f.root, 'fixture')
  assert.throws(() => wake(f, row, 'wrong', 'wrong', token), { code: 'FLOW_WAIT_MISMATCH' })
  const a = wake(f, row, 'one', 'a', token)
  assert.deepEqual(wake(f, row, 'one', 'a', token), a)
  assert.throws(() => wake(f, row, 'one', 'different', token), { code: 'FLOW_WAIT_MISMATCH' })
  assert.equal((await f.advance()).name, 'two')
  assert.equal(tail, 0)
  wake(f, r.active('betweenUnits', f.root), 'two', 'b', token)
  await f.advance()
  assert.equal(tail, 1)
  assert.equal(r.active('betweenUnits', f.root), undefined)
  assert.equal(state(f).supervision.outcomes.length, 1)
})
scenario('formal return, stale approval rejected, corrected attempt accepted', {}, async (f) => {
  install(f, 'runUnit', () => true)
  const issues = [{ path: '/summary', reason: 'Specify the reviewed material.' }]
  let first
  install(f, 'betweenUnits', async (l, e) => {
    if (!first) {
      first = e
      await l.returnProposal({ proposal: e.proposal, reason: 'Evidence required', issues })
    } else await l.commit({ proposal: e.proposal, reason: 'Correction verified' })
  })
  const pause = await f.next(),
    r = f.r.workflow,
    s = state(f)
  assert.equal(pause.reason, 'WORKFLOW_PROPOSAL_RETURNED')
  assert.deepEqual(pause.issues, issues)
  assert.equal(s.supervision.feedback, 'Evidence required')
  assert.equal(s.supervision.outcomes.length, 0)
  assert.throws(
    () =>
      r.control(
        'betweenUnits',
        f.root,
        'old-approval',
        'commit',
        { proposal: first.proposal, reason: 'Old approval' },
        s.checksum,
        first
      ),
    { code: 'FLOW_PROPOSAL_ALREADY_RETURNED' }
  )
  const owner = r.claim(f.root, 'author')
  const correction = r.submit(owner, {
    eventId: 'correction',
    version: s.checksum,
    action: 'propose',
    args: { pass: true, summary: 'Reviewed fixture.' }
  })
  assert.equal(correction.attemptId, s.graph.state.active.attemptId)
  assert.notEqual(correction.proposal, first.proposal)
  await f.advance()
  assert.equal(rootOutcome(f), 'PASS')
  assert.equal(state(f).supervision.outcomes.length, 1)
})
const verified = (summary, directories = []) => {
  const doc = unitReport(summary)
  Object.assign(doc.executionReport, {
    directories,
    verification: [
      {
        requirementId: 'one',
        status: 'LIMITED',
        method: 'STATIC',
        target: 'fixture',
        environment: 'local',
        testIds: [],
        limits: ['Static filesystem inspection.'],
        conclusion: 'Inspected the directory.'
      }
    ]
  })
  return doc
}
scenario('strict directory and file verification with cancellation rollback', { strict: true }, async (f) => {
  fs.mkdirSync(path.join(f.projectRoot, 'empty'))
  const raw = 'confirmed'
  fs.writeFileSync(path.join(f.projectRoot, 'proof.txt'), raw)
  const proof = { kind: 'artifact', ref: 'proof.txt', sha256: createHash('sha256').update(raw).digest('hex') }
  const doc = verified('Directory and file checked', [{ path: 'empty', files: [] }])
  install(f, 'runUnit', async (u) => {
    await u.report({ summary: doc.summary, artifacts: [proof], executionReport: doc.executionReport })
    return true
  })
  install(f, 'betweenUnits', async (l, e) => {
    const base = state(f).checksum,
      sig = AbortSignal.abort(new Error('cancelled verification'))
    assert.throws(
      () =>
        f.r.workflow.control(
          'betweenUnits',
          f.root,
          'cancelled',
          'commit',
          { proposal: e.proposal, reason: 'check' },
          base,
          e,
          sig
        ),
      /cancelled verification/
    )
    assert.equal(state(f).checksum, base)
    const during = new AbortController(),
      listDirectory = fs.readdirSync
    try {
      fs.readdirSync = function (folder, ...args) {
        if (folder === path.join(f.projectRoot, 'empty'))
          during.abort(new Error('cancelled inside directory traversal'))
        return listDirectory.call(this, folder, ...args)
      }
      assert.throws(
        () =>
          f.r.workflow.control(
            'betweenUnits',
            f.root,
            'cancelled-during',
            'commit',
            { proposal: e.proposal, reason: 'check' },
            base,
            e,
            during.signal
          ),
        /cancelled inside directory traversal/
      )
    } finally {
      fs.readdirSync = listDirectory
    }
    assert.equal(state(f).checksum, base)
    assert.equal(state(f).supervision.outcomes.length, 0)
    await l.commit({ proposal: e.proposal, reason: 'Evidence checked' })
  })
  await f.next()
  const r = state(f).supervision.outcomes[0].result
  assert.equal(r.outcome, 'PASS')
  assert.equal(r.artifacts[0].sha256, proof.sha256)
  assert.equal(r.executionReport.directories.length, 1)
})
const observer = 'custom_observer',
  toolId = 'fixture_observation'
for (const variant of ['actual', 'invented', 'failed', 'another invocation'])
  scenario(
    'managed receipt rejects or accepts ' + variant,
    {
      strict: true,
      config: {
        rolePolicy: {
          roles: {
            [observer]: {
              type: 'review',
              enabled: true,
              context: 'CHECK_FIXTURE_RECEIPT',
              tools: { mode: 'whitelist', ids: [toolId] }
            }
          }
        }
      },
      response: ({ payload }) => {
        if (!payload.messages[0].content.includes('CHECK_FIXTURE_RECEIPT')) return
        const result = payload.messages.findLast((m) => m.role === 'tool')
        return result
          ? { text: JSON.stringify({ callId: result.tool_call_id }) }
          : { tools: [{ name: toolId, arguments: {} }] }
      }
    },
    async (f) => {
      let calls = 0
      f.r.roleTools.registerTool({
        pluginId: 'fixture',
        registrationId: toolId,
        toolId,
        roles: [observer],
        effect: 'read',
        schema: {
          type: 'function',
          function: {
            name: toolId,
            description: 'Read the fixture',
            parameters: { type: 'object', properties: {} }
          }
        },
        authorize: () => true,
        execute: () => {
          calls++
          return variant === 'failed'
            ? { error: 'CHECK_FAILED', result: 'observation' }
            : { result: 'observation' }
        }
      })
      let foreign
      if (variant === 'another invocation') {
        const side = async (u) => {
          foreign = (await u.role(observer, {})).callId
          return true
        }
        install(f, 'runUnit', side)
        await f.r.workflow.invoke(
          'runUnit',
          f.root,
          'separate-invocation',
          { kind: 'unit', unitId: f.root },
          {},
          signal()
        )
      }
      const handler = async (u) => {
        const callId = foreign ?? (await u.role(observer, {})).callId
        const doc = verified('Checked receipt')
        doc.executionReport.tests = [
          {
            id: 'checked',
            criterion: 'Check fixture',
            status: 'PASS',
            expected: 'observation',
            observed: 'observation',
            callId: variant === 'invented' ? 'invented-id' : callId,
            quote: 'observation'
          }
        ]
        doc.executionReport.results[0].testIds = ['checked']
        await u.report({ summary: doc.summary, executionReport: doc.executionReport })
        return true
      }
      if (foreign)
        f.r.workflow.registry.register({
          pluginId: 'fixture',
          id: 'actual',
          hook: 'runUnit',
          version: '1',
          enabled: true,
          priority: 10,
          offer: () => ({ instance: handler }),
          restore: () => handler
        })
      else install(f, 'runUnit', handler)
      if (variant === 'actual') {
        await f.next()
        assert.equal(rootOutcome(f), 'PASS')
      } else {
        await assert.rejects(f.next, {
          code: variant === 'failed' ? 'SUPERVISION_TEST_RECEIPT_FAILED' : 'SUPERVISION_TEST_RECEIPT_REQUIRED'
        })
        assert.equal(rootOutcome(f), null)
      }
      assert.equal(calls, 1)
    }
  )

scenario('reused wait name requires the published step identity', {}, async (f) => {
  install(f, 'runUnit', async (u) => {
    await u.wait('approve')
    await u.wait('approve')
    return true
  })
  const rt = f.r.workflow
  await f.next()
  const row = rt.active('runUnit', f.root),
    owner = rt.claim(f.root, 'fixture')
  wake(f, row, 'approve', 'first', owner)
  await f.next()
  const again = rt.active('runUnit', f.root)
  assert.notEqual(again.waitStep, row.waitStep)
  const events = rt
    .inspect(f.root)
    .events()
    .rows.filter((r) => r.kind === 'wait')
    .map((r) => r.value.step)
  assert.deepEqual(events, [row.waitStep, again.waitStep])
  const submit = (step) =>
    rt.submit(owner, {
      eventId: 'second',
      action: 'wake',
      version: state(f).checksum,
      args: { invocation: row.id, name: 'approve', value: true, ...(step ? { step } : {}) }
    })
  assert.throws(() => submit(), { code: 'FLOW_WAIT_MISMATCH' })
  assert.throws(() => submit(row.waitStep), { code: 'FLOW_WAIT_MISMATCH' })
  submit(again.waitStep)
  await f.next()
  assert.equal(rootOutcome(f), 'PASS')
})
scenario(
  'a parent awaiting children resumes after a child review takes external ownership of the layer',
  { plan: ['first', 'last'] },
  async (f) => {
    let waited = false
    install(f, 'betweenUnits', async (l, e) => {
      if (
        e.kind === 'proposal' &&
        e.unitId === state(f).graph.state.plan.nodes.find((n) => n.key === 'first')?.id
      ) {
        await l.wait('child-review')
        waited = true
      }
      await useReview(l, e)
    })
    await f.next()
    const paused = await f.next()
    assert.equal(paused.name, 'child-review')
    wake(f, f.r.workflow.active('betweenUnits', f.root), 'child-review')
    await f.advance()
    await f.next()
    assert.equal(waited, true)
    assert.equal(rootOutcome(f), 'PASS')
    assert.equal(f.r.workflow.active('runUnit', f.root), undefined)
  }
)
