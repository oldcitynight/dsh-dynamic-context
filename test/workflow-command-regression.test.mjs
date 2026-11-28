// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EXECUTION_OPTIONS } from '../orchestration.mjs'
import { MODE_OPTIONS } from '../interaction.mjs'
import UserQuestions from '@deepseek-ai/dsh-user-questions'
import Commands from '@deepseek-ai/dsh-commands'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createRuntimeHarness } from '../testing/runtime-harness.mjs'
import { unitBackend, rootTask, reviewRoot } from '../testing/unit-proposal.mjs'
import { runtimeRules } from 'dsh-better-task-grapth/rules'

import test from 'node:test'
import assert from 'node:assert/strict'
const format = process.env.DSH_FIXTURE_STORAGE_FORMAT ?? 'files'
const user = (text) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
const signal = () => new AbortController().signal
const deferred = () => {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { resolve, promise }
}
const err = (e) => e?.code ?? e?.message
const brief = (record) => ({ phase: record?.phase, reason: record?.reason })
function bounded(p, label) {
  let timer
  return Promise.race([
    p,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Timed out: ' + label)), 10000)
    })
  ]).finally(() => clearTimeout(timer))
}
function exercise(id, options, run) {
  test(id, async () => {
    let h, handle
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-command-audit-')))
    const project = path.join(base, 'project')
    fs.mkdirSync(project)
    const entered = deferred(),
      release = deferred()
    try {
      h = await createRuntimeHarness({
        projectRoot: project,
        directory: path.join(base, 'state'),
        config: {
          ...options.config,
          storageRoot: base,
          storageFormat: format,
          interaction: { mode: 'interactive' },
          exposeControlTools: true,
          preplanningAcceptance: !!options.strict,
          unitFinalReport: !!options.strict
        },
        setup: async (ctx) => {
          await ctx.plugin(UserQuestions)
          await ctx.plugin(Commands)
          await ctx.plugin(Persistence, { root: path.join(base, 'sessions') })
          ctx.on('user-questions/request', (request) => {
            const id = request.questions[0].id
            const choice =
              id === 'dynamic-context-execution'
                ? EXECUTION_OPTIONS.find((row) => row.mode === 'auto_start').label
                : MODE_OPTIONS.find((row) => row.mode === 'full').label
            return { answers: [{ id, selected: [choice] }] }
          })
        },
        respond: unitBackend(
          async ({ payload }) => {
            if (payload.messages[0].content.includes('DYNAMIC_CONTEXT_PREPLANNER_V1')) {
              if (options.pausePlanner) {
                entered.resolve()
                await release.promise
              }
              const proposal = rootTask()
              if (options.strict)
                proposal.planningReport.verification = {
                  version: 1,
                  requirements: [
                    {
                      id: 'inspect',
                      origin: 'USER',
                      statement: 'Inspect the submitted evidence.',
                      source: 'Original user request',
                      verification: 'Check the fixture source',
                      required: true
                    }
                  ],
                  deliveryRequired: false
                }
              return { tools: [{ name: 'dynamic_context_submit', arguments: { proposal } }] }
            }
            if (payload.messages[0].content.includes('FLOW_PROPOSAL_AUDIT_V1'))
              return { text: '{"verdict":"ACCEPT","reason":"Source checked","issues":[]}' }
            return { text: 'Native observer acknowledges the fixture.' }
          },
          options.plan ? { plan: { keys: ['first', 'last'] } } : {}
        )
      })
      const ctx = h.ctx
      handle = await ctx.agents.create({
        sessionId: 'audit-' + id,
        meta: { cwd: project },
        agentOptions: { provider: 'dynamic-context-fake', model: 'fake-llama' }
      })
      const agent = handle.agent,
        orch = h.runner.interaction.orchestrator
      const registry = ctx.get('dynamicContextWorkflows')
      const install = (hook, func, pick = () => true) =>
        registry.register({
          pluginId: 'command-audit',
          id: hook,
          hook,
          enabled: true,
          version: '1',
          offer: (view) => (pick(view) ? { instance: func, binding: {} } : null),
          restore: () => func
        })
      const r = () => h.runner.interaction.entries.get(agent)?.runner
      const idle = () => bounded(agent.whenIdle(), 'agent.whenIdle')
      const start = () =>
        ctx.commands.execute(agent, '/task-graph Inspect the submitted evidence.', [], signal())
      const control = () => registry.forWorkflow(r().workflowId)
      const whenSchedulerWakes = async (submit) => {
        // Observe completion of the real scheduler callback without altering its return value or the lifecycle.
        const original = orch.resumeWorkflowEvent.bind(orch),
          fired = deferred()
        orch.resumeWorkflowEvent = async (...args) => {
          try {
            return await original(...args)
          } finally {
            fired.resolve(args[1])
          }
        }
        try {
          submit()
          const reason = await bounded(fired.promise, 'external event scheduler')
          await idle()
          return reason
        } finally {
          orch.resumeWorkflowEvent = original
        }
      }
      const state = () => r().graph.read()
      const root = () => state()?.graph.state.plan.nodes.find((n) => n.parent === null)?.id
      const [ok, evidence] = await run({
        registry,
        install,
        r,
        orch,
        control,
        agent,
        idle,
        start,
        entered,
        release,
        root,
        state,
        whenSchedulerWakes
      })
      assert.ok(ok, JSON.stringify(evidence))
      assert.deepEqual(h.backend.errors, [])
    } finally {
      release.resolve()
      await handle?.dispose()
      await h?.close()
      fs.rmSync(base, { recursive: true, force: true })
    }
  })
}
for (const firstReply of [false, true]) {
  await exercise(firstReply ? 'guidance-reply-before-wait' : 'guidance-wake-reason', {}, async (f) => {
    let tail = 0
    f.install('runUnit', async (u) => {
      await u.wait('leave-root-open')
      return true
    })
    f.install('onUserInput', async (s) => {
      if (firstReply) await s.reply('Recorded your instruction.')
      await s.wait('research')
      tail++
      if (!firstReply) await s.reply('Research completed.')
    })
    await f.start()
    await f.idle()
    const before = brief(f.orch.record(f.agent))
    f.agent.followup(user('Please collect more detail before replying.'))
    await f.idle()
    const saved = brief(f.orch.record(f.agent)),
      row = f.r().workflow.active('onUserInput', f.root())
    const ctrl = f.control(),
      token = ctrl.claim(f.root(), 'external-review')
    const schedulerReason = await f.whenSchedulerWakes(() =>
      ctrl.submit(token, {
        eventId: 'answer',
        version: f.state().checksum,
        action: 'wake',
        args: { invocation: row.id, name: 'research', value: true }
      })
    )
    const after = brief(f.orch.record(f.agent)),
      outstanding = f.r().workflow.active('onUserInput', f.root())
    const guidance = f.orch.guidance.records(f.agent).at(-1)
    const evidence = {
      before,
      saved,
      after,
      schedulerReason,
      tail,
      guidancePhase: guidance.phase,
      awaiting: outstanding?.status ?? null,
      wakeStored: !!outstanding?.wake
    }
    return [
      saved.reason === 'WORKFLOW_AWAITING_EVENT' &&
        after.reason === before.reason &&
        schedulerReason === 'WORKFLOW_AWAITING_EVENT' &&
        tail === 1 &&
        !outstanding &&
        guidance.phase === 'APPLIED' &&
        f.r().workflow.active('runUnit', f.root())?.waitName === 'leave-root-open',
      evidence
    ]
  })
}
await exercise('guidance-before-root', { pausePlanner: true }, async (f) => {
  let scope
  f.install('onUserInput', async (s) => {
    scope = s.scopeId
    await s.wait('addressed-input')
  })
  await f.start()
  await bounded(f.entered.promise, 'planner started')
  f.agent.steer(user('Pause planning and wait for clarification.'))
  f.release.resolve()
  await f.idle()
  const snapshot = brief(f.orch.record(f.agent)),
    row = f.r().workflow.active('onUserInput', 'session'),
    created = !!f.state()
  const ctrl = f.control(),
    owner = ctrl.claim('session', 'external')
  const view = ctrl.inspect('session')
  assert.equal(view.version, null)
  assert.ok(view.events().rows.length > 0)
  assert.throws(
    () =>
      ctrl.submit(owner, {
        eventId: 'premature',
        action: 'requestChange',
        version: null,
        args: { reason: 'pending' }
      }),
    { code: 'FLOW_SCOPE_UNKNOWN' }
  )
  await f.whenSchedulerWakes(() =>
    ctrl.submit(owner, {
      eventId: 'answered',
      action: 'wake',
      version: null,
      args: { invocation: row.id, name: 'addressed-input', value: true }
    })
  )
  return [
    scope === 'session' &&
      !created &&
      !f.r().workflow.active('onUserInput', 'session') &&
      f.orch.guidance.records(f.agent).at(-1).phase === 'APPLIED',
    { snapshot, scope, created, after: brief(f.orch.record(f.agent)) }
  ]
})
await exercise('parent-wait-from-command', { plan: true }, async (f) => {
  let rootId,
    tail = 0
  f.install(
    'runUnit',
    async (u) => {
      await u.plan()
      await u.children()
      await u.wait('parent-approval')
      tail++
      return true
    },
    (view) => {
      if (!rootId) rootId = view.scopeId
      return view.scopeId === rootId
    }
  )
  await f.start()
  await f.idle()
  const done = brief(f.orch.record(f.agent)),
    root = runtimeRules(f.state().graph.state).outcome(rootId)
  const hook = f.r().workflow.active('runUnit', rootId)
  assert.equal(done.reason, 'WORKFLOW_AWAITING_EVENT')
  assert.equal(root, null)
  assert.equal(tail, 0)
  const ctrl = f.control(),
    owner = ctrl.claim(rootId, 'external')
  await f.whenSchedulerWakes(() =>
    ctrl.submit(owner, {
      eventId: 'parent',
      version: f.state().checksum,
      action: 'wake',
      args: { invocation: hook.id, name: 'parent-approval', value: true }
    })
  )
  return [
    tail === 1 &&
      !f.r().workflow.active('runUnit', rootId) &&
      f.orch.record(f.agent).phase === 'COMPLETE' &&
      runtimeRules(f.state().graph.state).outcome(rootId) === 'PASS',
    { done, final: brief(f.orch.record(f.agent)), tail }
  ]
})
await exercise('settled-review-wait-from-command', { strict: true }, async (f) => {
  let tail = 0
  f.install('runUnit', async (u) => {
    await u.report({
      summary: 'Checked the fixture.',
      executionReport: {
        workHistory: ['Inspected the source.'],
        results: [
          { criterion: 'Inspect the evidence', result: 'Source reviewed.', artifactRefs: [], testIds: [] }
        ],
        tests: [],
        directories: [],
        limitations: ['Static inspection.'],
        verification: [
          {
            requirementId: 'inspect',
            status: 'LIMITED',
            method: 'STATIC',
            target: 'fixture',
            environment: 'test',
            testIds: [],
            limits: ['Source evidence only.'],
            conclusion: 'Source inspected.'
          }
        ]
      }
    })
    return true
  })
  f.install('betweenUnits', async (l, e) => {
    await l.commit({ proposal: e.proposal, reason: 'Accepted the documented scope of evidence.' })
    await l.wait('publish')
    tail++
  })
  await f.start()
  await f.idle()
  const before = brief(f.orch.record(f.agent)),
    rt = f.r().workflow,
    row = rt.active('betweenUnits', f.root())
  assert.equal(f.state().supervision.finalReport, undefined)
  const ctrl = f.control(),
    owner = ctrl.claim(f.root(), 'outside')
  await f.whenSchedulerWakes(() =>
    ctrl.submit(owner, {
      eventId: 'ready-to-publish',
      version: f.state().checksum,
      action: 'wake',
      args: { invocation: row.id, name: row.waitName, value: true }
    })
  )
  const end = brief(f.orch.record(f.agent)),
    hook = rt.active('betweenUnits', f.root()),
    actual = f.state()
  return [
    before.reason === 'WORKFLOW_AWAITING_EVENT' &&
      end.phase === 'COMPLETE' &&
      tail === 1 &&
      !hook &&
      !!actual.supervision.finalReport &&
      actual.supervision.outcomes.length === 1,
    {
      before,
      end,
      tail,
      hook: hook?.status ?? null,
      wakeStored: !!hook?.wake,
      finalReport: !!actual.supervision.finalReport,
      verification: actual.planningRecord.report.verification.version
    }
  ]
})
exercise(
  'command proposal return, external correction and custom verified final report',
  {
    strict: true,
    config: {
      rolePolicy: {
        activation: { unit_router: false, executor: false, result_check: false, task_reporter: false }
      }
    }
  },
  async (f) => {
    let reviewed = 0,
      reported = 0
    f.install('runUnit', async (u) => {
      await u.report({
        summary: 'Fixture inspected',
        executionReport: {
          workHistory: ['Read the fixture.'],
          directories: [],
          tests: [],
          results: [
            {
              criterion: 'Inspect the source.',
              result: 'Static review completed.',
              artifactRefs: [],
              testIds: []
            }
          ],
          limitations: ['Static inspection only.'],
          verification: [
            {
              requirementId: 'inspect',
              status: 'LIMITED',
              method: 'STATIC',
              target: 'fixture',
              environment: 'local',
              testIds: [],
              limits: ['No external service.'],
              conclusion: 'Source inspected.'
            }
          ]
        }
      })
      return true
    })
    f.install('betweenUnits', async (l, e) => {
      if (++reviewed === 1)
        await l.returnProposal({
          proposal: e.proposal,
          reason: 'Name the fixture.',
          issues: [{ path: '/summary', reason: 'Identify the source.' }]
        })
      else await l.commit({ proposal: e.proposal, reason: 'Correction and original verification checked.' })
    })
    const final = async (s, e) => {
      const doc = JSON.parse(
        reviewRoot({
          response_format: {},
          messages: [{ content: 'DYNAMIC_CONTEXT_TASK_REPORTER_V1' }, { content: JSON.stringify(e.input) }]
        }).text
      )
      await s.submitStage(doc)
      reported++
    }
    f.registry.register({
      id: 'final',
      pluginId: 'integration',
      version: '1',
      enabled: true,
      stage: 'FINAL_REPORT',
      hook: 'betweenUnits',
      offer: () => ({ instance: final }),
      restore: () => final
    })
    await f.start()
    await f.idle()
    const before = f.orch.record(f.agent),
      s = f.state(),
      attempt = s.graph.state.active.attemptId,
      control = f.control(),
      owner = control.claim(f.root(), 'author')
    assert.equal(before.reason, 'WORKFLOW_PROPOSAL_RETURNED')
    assert.equal(s.supervision.finalReport, undefined)
    await f.whenSchedulerWakes(() =>
      control.submit(owner, {
        eventId: 'fixed',
        action: 'propose',
        version: s.checksum,
        args: { pass: true, summary: 'Verified the supplied fixture source.' }
      })
    )
    const end = f.state(),
      lifecycle = f.orch.record(f.agent)
    return [
      lifecycle.phase === 'COMPLETE' &&
        reviewed === 2 &&
        reported === 1 &&
        end.supervision.outcomes.length === 1 &&
        end.supervision.outcomes[0].attemptId === attempt &&
        end.supervision.outcomes[0].result.executionReport.verification.length === 1 &&
        end.supervision.finalReport.report.summary === 'Verified the supplied fixture source.',
      { lifecycle: brief(lifecycle), reviewed, reported }
    ]
  }
)
exercise(
  'wake delivered to an interrupted unit while guidance waits is consumed after its reply',
  {},
  async (f) => {
    let unitTail = 0,
      inputTail = 0
    f.install('runUnit', async (u) => {
      await u.wait('unit')
      unitTail++
      return true
    })
    f.install('onUserInput', async (s) => {
      await s.wait('guidance')
      await s.reply('Details confirmed.')
      inputTail++
    })
    await f.start()
    await f.idle()
    const rt = f.r().workflow,
      unit = rt.active('runUnit', f.root())
    f.agent.followup(user('Review the additional detail.'))
    await f.idle()
    const input = rt.active('onUserInput', f.root()),
      ctrl = f.control(),
      owner = ctrl.claim(f.root(), 'external')
    const send = (row, name) =>
      ctrl.submit(owner, {
        eventId: name,
        action: 'wake',
        version: f.state().checksum,
        args: { invocation: row.id, name, value: true }
      })
    await f.whenSchedulerWakes(() => send(unit, 'unit'))
    assert.equal(unitTail, 0)
    assert.equal(inputTail, 0)
    await f.whenSchedulerWakes(() => send(input, 'guidance'))
    const until = Date.now() + 10000
    while (Date.now() < until && f.orch.record(f.agent).phase !== 'COMPLETE')
      await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(f.orch.record(f.agent).phase, 'COMPLETE')
    return [
      unitTail === 1 && inputTail === 1 && f.state().supervision.outcomes.length === 1,
      { unitTail, inputTail }
    ]
  }
)
