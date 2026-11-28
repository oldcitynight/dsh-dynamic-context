// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { UserGuidanceCoordinator } from '../user-guidance.mjs'
import { createHarness } from '../testing/harness.mjs'
import { unitBackend, unitSeed, unitReport } from '../testing/unit-proposal.mjs'
import { prepareRuleSubmission } from '../rule-audit.mjs'
import { createRolePolicies } from '../role-configuration.mjs'
import { profileDeclaration } from '../workflow/profile.mjs'
import { runtimeRules } from 'dsh-better-task-grapth/rules'
import { FlowRegistry } from 'dsh-better-task-grapth/workflow-sdk'
import * as defaults from '../flows/default.mjs'
const signal = () => new AbortController().signal
const custom = {
  type: 'review',
  context: 'Verify an evidence record and return JSON.',
  information: ['report'],
  tools: { mode: 'whitelist', ids: [] }
}
async function fixture(t, options = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-sdk-')))
  const project = path.join(root, 'work')
  fs.mkdirSync(project)
  const calls = []
  let harness
  const config = {
    storageRoot: root,
    storageFormat: options.format ?? process.env.DSH_FIXTURE_STORAGE_FORMAT ?? 'sqlite',
    transport: 'direct',
    supervision: true,
    supervisionContext: 'reports',
    timeoutMs: null,
    unitFinalReport: false,
    revision: {
      policy: { objective: 'Verify the fixture', requirements: [{ id: 'result', text: 'Check each unit' }] }
    },
    direct: { durable: true },
    ...options.configure?.(project)
  }
  const start = async () => {
    harness = await createHarness({
      projectRoot: project,
      directory: path.join(root, 'state'),
      config,
      respond: unitBackend(
        req => {
          const sys = req.payload.messages[0].content
          calls.push(sys)
          if (sys.includes('FLOW_PROPOSAL_AUDIT_V1'))
            return {
              text: JSON.stringify(
                options.audit?.() ?? { verdict: 'ACCEPT', reason: 'Checked the signed workflow receipt.' }
              )
            }
          if (sys.includes(custom.context)) return { text: JSON.stringify({ verified: true }) }
          return { text: JSON.stringify(unitReport('Checked fixture.')) }
        },
        options.plan ? { plan: options.plan } : {}
      )
    })
    return harness.runner
  }
  t.after(async () => {
    await harness?.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  let runner = await start()
  runner.submit(await prepareRuleSubmission(runner, unitSeed(), undefined, signal()))
  return {
    get ctx() {
      return harness.ctx
    },
    get runner() {
      return runner
    },
    calls,
    config,
    project,
    async restart() {
      await harness.close()
      runner = await start()
      return runner
    },
    root: runner.graph.read().graph.state.plan.nodes[0].id,
    next: () => runner.runNext({ expectedRevision: runner.graph.read().revision })
  }
}
function provide(runner, hook, run, extra = {}) {
  return runner.workflow.registry.register({
    hook,
    pluginId: 'fixture',
    id: hook,
    version: '1',
    enabled: true,
    offer: () => ({ instance: run, binding: { name: hook } }),
    restore: () => run,
    ...extra
  })
}
test('role categories inherit each surface independently and isolate runtime directories', () => {
  const p = createRolePolicies({
    rolePolicy: {
      types: {
        inspector: {
          label: 'Inspector',
          information: ['report'],
          effects: ['read'],
          tools: { mode: 'whitelist', ids: ['read_file'] }
        }
      },
      roles: { new_reader: { type: 'inspector', context: 'Inspect.' } }
    }
  })
  assert.equal(p.directory.resolve('new_reader').enabled, false)
  assert.deepEqual(p.directory.resolve('new_reader').information, ['report'])
  assert.deepEqual(p.tools.select('new_reader', ['read_file', 'shell']).allowed, ['read_file'])
  assert.deepEqual(p.tools.select('executor', []).allowed, [])
  const remove = p.directory.registerRole('empty_reader', {
    type: 'inspector',
    context: 'No tools.',
    tools: { mode: 'whitelist', ids: [] }
  })
  p.directory.setEnabled('empty_reader', true)
  assert.deepEqual(p.tools.select('empty_reader', ['read_file']).allowed, [])
  assert.match(profileDeclaration(Object.keys(p.directory.profile())), /"empty_reader"/)
  assert.doesNotMatch(profileDeclaration(Object.keys(p.directory.profile())), /"new_reader"/)
  remove()
  assert.throws(() => p.directory.resolve('empty_reader'))
  assert.throws(() => createRolePolicies().directory.resolve('new_reader'))
  const changed = createRolePolicies({ rolePolicy: { roles: { executor: { context: 'Updated duty.' } } } })
  assert.equal(changed.directory.resolve('executor').enabled, true)
  assert.deepEqual(changed.directory.resolve('executor').effects, ['read', 'work'])
  assert.throws(
    () => p.directory.registerRole('oversize', { type: 'inspector', context: 'x'.repeat(10241) }),
    /ROLE_PRELOAD_LIMIT/
  )
})
test('dynamic offers share a deadline, ignore invalid candidates and bind by priority and stable ID', async () => {
  const r = new FlowRegistry({ defaults, deadlineMs: 30 }),
    called = []
  const add = (id, priority, offer) =>
    r.register({
      id,
      pluginId: 'test',
      version: '1',
      hook: 'runUnit',
      enabled: true,
      priority,
      offer: async v => {
        called.push(id)
        return offer(v)
      },
      restore: () => () => false
    })
  add('late', 100, () => new Promise(() => {}))
  add('invalid', 99, () => ({ instance: {} }))
  add('abstain', 10, () => null)
  add('b', 8, () => ({ instance: () => true }))
  add('a', 8, () => ({ instance: { run: () => false }, binding: { identity: 'no' } }))
  const match = await r.select('runUnit', { scopeId: 'x' }, signal())
  assert.deepEqual(called.sort(), ['a', 'abstain', 'b', 'invalid', 'late'])
  assert.equal(match.binding.id, 'a')
  assert.equal(await match.instance.run(), false)
  assert.equal((await r.restore(match.binding)).run(), false)
})
const storageFormats = process.env.DSH_FIXTURE_REQUIRE_SQLITE ? ['sqlite'] : ['files', 'sqlite']
for (const format of storageFormats)
  test(format + ' default direct root uses frozen runUnit and betweenUnits', async t => {
    const f = await fixture(t, { format })
    assert.equal(Boolean(f.runner.storage), format === 'sqlite')
    await f.next()
    const state = f.runner.graph.read()
    assert.equal(state.supervision.outcomes[0].result.outcome, 'PASS')
    const events = f.runner.workflow.inspect(f.root).events().rows
    assert.ok(events.some(r => r.kind === 'bound' && r.value.hook === 'runUnit'))
    assert.ok(events.some(r => r.kind === 'done' && r.value.hook === 'betweenUnits'))
  })
test('static unit script can remove router and executor; false is an audited FAILED proposal', async t => {
  const f = await fixture(t, {
    configure: project => {
      fs.writeFileSync(path.join(project, 'failure.mjs'), 'export async function runUnit(){return false}')
      return { workflowFlows: { scripts: { runUnit: 'failure.mjs' } } }
    }
  })
  await f.next()
  assert.equal(f.runner.graph.read().supervision.outcomes[0].result.outcome, 'FAILED')
  assert.equal(f.calls.filter(sys => sys.includes('FLOW_PROPOSAL_AUDIT_V1')).length, 1)
})
test('managed custom role survives process restart, external wake is fenced and idempotent, custom reviewer settles once', async t => {
  const f = await fixture(t, {
    configure: () => ({ rolePolicy: { roles: { evidence_checker: { ...custom, enabled: true } } } })
  })
  const run = async u => {
    assert.equal((await u.role('evidence_checker', { task: 'check' })).verified, true)
    return await u.wait('verified')
  }
  let offers = 0,
    restores = 0,
    reviews = 0
  const install = () => {
    provide(f.runner, 'runUnit', run, {
      offer: () => {
        offers++
        return { instance: run, binding: 'fixed' }
      },
      restore: p => {
        assert.equal(p, 'fixed')
        restores++
        return run
      }
    })
    provide(f.runner, 'betweenUnits', async (l, e) => {
      reviews++
      await l.commit({ proposal: e.proposal, reason: 'Explicitly accepted the proposal.' })
    })
  }
  install()
  assert.equal((await f.next()).status, 'WAITING_USER')
  const old = f.runner.workflow.active('runUnit', f.root)
  await f.restart()
  install()
  const runtime = f.runner.workflow,
    token = runtime.claim(f.root, 'external'),
    own = runtime.claim(f.root, 'external2', { previousGeneration: 1 })
  const msg = {
    eventId: '1',
    version: f.runner.graph.read().checksum,
    action: 'wake',
    args: { invocation: old.id, name: 'verified', value: true }
  }
  assert.throws(() => runtime.submit(token, msg), /FLOW_OWNER_STALE/)
  assert.deepEqual(runtime.submit(own, msg), runtime.submit(own, msg))
  assert.throws(
    () => runtime.submit(own, { ...msg, args: { ...msg.args, value: false } }),
    /FLOW_EVENT_CONFLICT/
  )
  await f.next()
  assert.equal(offers, 1)
  assert.equal(restores, 1)
  assert.equal(reviews, 1)
  assert.equal(f.calls.filter(x => x.includes(custom.context)).length, 1)
  assert.equal(f.runner.graph.read().supervision.outcomes[0].result.outcome, 'PASS')
})
test('scoped full material, Unicode previews and cursor cutoff', async t => {
  const f = await fixture(t, { plan: { keys: ['first', 'last'] } })
  await f.next()
  const state = f.runner.graph.read(),
    [first, last] = ['first', 'last'].map(key => state.graph.state.plan.nodes.find(n => n.key === key).id)
  const rt = f.runner.workflow,
    body = '😀'.repeat(600),
    id = rt.journal.put(first, 'reasoning', 'example', body)
  const a = rt.inspect(first),
    b = rt.inspect(last),
    root = rt.inspect(f.root, { descendants: true })
  const page = a.list({ kinds: ['reasoning'], limit: 1 })
  assert.equal(Array.from(page.rows[0].preview).length, 512)
  rt.journal.put(first, 'reasoning', 'later', 'other')
  assert.deepEqual(a.list({ kinds: ['reasoning'], cursor: page.cursor, through: page.through }).rows, [])
  assert.equal(a.read(id), body)
  assert.equal(root.read(id), body)
  assert.throws(() => b.read(id), /FLOW_MATERIAL_NOT_VISIBLE/)
})

test('blocked layer runs its own handler and accepts authentic user guidance while waiting', async t => {
  const f = await fixture(t, {
    plan: { keys: ['first', 'last'], rules: [{ id: 'after', when: { node: 'first', in: ['PASS'] } }] }
  })
  let blocked = 0,
    routed = 0
  await f.next()
  const graph = f.runner.graph,
    unit = graph.read().graph.state.plan.nodes.find(n => n.key === 'first').id
  provide(f.runner, 'runUnit', async () => false, { scope: { scopeId: unit } })
  provide(f.runner, 'onBlockage', async scope => {
    blocked++
    await scope.wait('decision')
    await scope.requestRebaseline({ reason: 'The terminal path cannot open.' })
  })
  await f.next()
  let state = graph.read()
  const wait = await f.runner.handleBlockage({
    expectedRevision: state.revision,
    baseChecksum: state.checksum
  })
  assert.equal(wait.status, 'WAITING_USER')
  assert.equal(blocked, 1)
  const control = f.ctx.get('dynamicContextWorkflows').forWorkflow(f.runner.workflowId)
  assert.equal(control.inspect(f.root).version, graph.read().checksum)
  const handle = await f.ctx.agents.create({
    sessionId: 'workflow-sdk-owner',
    meta: { cwd: f.project },
    agentOptions: { provider: 'dynamic-context-fake', model: 'fake-llama' }
  })
  try {
    const agent = handle.agent,
      guide = new UserGuidanceCoordinator({
        ctx: f.ctx,
        running: new Set(),
        record: () => ({ afterPlanning: 'auto_start', phase: 'PAUSED' })
      })
    const message = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Update the shared fact to corrected.' }]
    })
    provide(f.runner, 'onUserInput', async (scope, event) => {
      routed++
      assert.equal(event.message.id, message.id)
      const fact = graph.read().contexts.nodes[0]
      await scope.updateFact({ scopeId: f.root, id: fact.id, expectedRevision: 1, content: 'corrected' })
    })
    assert.equal(guide.enqueue(agent, message), true)
    assert.equal(await guide.handle(agent, f.runner, signal()), false)
    assert.equal(guide.enqueue(agent, message), false)
    assert.equal(guide.records(agent).at(-1).phase, 'APPLIED')
    assert.equal(routed, 1)
    state = graph.read()
    assert.equal(state.sharedContextHistory.at(-1).content, 'corrected')
    assert.equal(f.runner.workflow.active('onBlockage', f.root).waitName, 'decision')
    const token = control.claim(f.root, 'owner')
    assert.throws(
      () =>
        control.submit(token, {
          eventId: 'stale',
          version: 'old',
          action: 'requestRebaseline',
          args: { reason: 'old' }
        }),
      /FLOW_STATE_CHANGED/
    )
    control.submit(token, {
      eventId: 'change',
      version: state.checksum,
      action: 'requestRebaseline',
      args: { reason: 'Use corrected baseline' }
    })
    assert.equal(graph.read().supervision.hierarchy.stage, 'BASELINE_WRITE')
  } finally {
    await handle.dispose()
  }
})
test('reconciled external delivery keeps the original operation ID after a lost acknowledgement', async t => {
  const f = await fixture(t),
    stored = new Map(),
    calls = [],
    target = { pluginId: 'external', id: 'notify', version: '1' }
  const install = () => {
    f.runner.workflow.registry.registerExternal({
      ...target,
      send(req) {
        calls.push(req.id)
        stored.set(req.id, true)
        throw Error('lost response')
      },
      reconcile(req) {
        return { state: 'complete', value: stored.get(req.id) }
      }
    })
    provide(f.runner, 'runUnit', async scope => await scope.deliver(target, { operation: 'ready' }))
  }
  install()
  await assert.rejects(f.next(), /lost response/)
  assert.equal(calls.length, 1)
  await f.restart()
  install()
  await f.next()
  assert.equal(calls.length, 1)
  assert.equal(f.runner.graph.read().supervision.outcomes[0].result.outcome, 'PASS')
  const events = f.runner.workflow
    .inspect(f.root)
    .events()
    .rows.map(r => r.kind)
  assert.equal(events.filter(k => k === 'outbox').length, 1)
  assert.equal(events.filter(k => k === 'ack').length, 1)
})
test('static binding detects edits after a wait, role manifest rejects an unknown role before execution', async t => {
  const f = await fixture(t, {
    configure: root => {
      fs.writeFileSync(
        path.join(root, 'unit.mjs'),
        "export async function runUnit(s){return await s.wait('go')}"
      )
      return { workflowFlows: { scripts: { runUnit: 'unit.mjs' } } }
    }
  })
  assert.equal((await f.next()).paused, true)
  const rt = f.runner.workflow,
    old = rt.active('runUnit', f.root),
    token = rt.claim(f.root, 'scheduler')
  rt.submit(token, {
    eventId: 'go',
    action: 'wake',
    version: f.runner.graph.read().checksum,
    args: { invocation: old.id, name: 'go', value: true }
  })
  fs.writeFileSync(path.join(f.project, 'unit.mjs'), 'export async function runUnit(){return true}')
  await assert.rejects(f.next(), /FLOW_BOUND_SCRIPT_CHANGED/)
  const bad = await fixture(t, {
    configure: root => {
      fs.writeFileSync(
        path.join(root, 'bad.mjs'),
        "export const requiredRoles={runUnit:['typo']};export async function runUnit(){return false}"
      )
      return { workflowFlows: { scripts: { runUnit: 'bad.mjs' } } }
    }
  })
  await assert.rejects(bad.next(), /FLOW_PROFILE_ROLE_UNKNOWN/)
})

test('an in-flight decision cannot settle a changed fact and scripts cannot submit BLOCK', async t => {
  const f = await fixture(t),
    g = f.runner.graph
  let resume, started
  const ready = new Promise(r => {
      started = r
    }),
    gate = new Promise(r => {
      resume = r
    })
  provide(f.runner, 'runUnit', async () => {
    started()
    await gate
    return true
  })
  const running = f.next()
  await ready
  const old = g.read(),
    message = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'replacement' }]
    })
  g.applyUserFact(
    { scopeId: f.root, id: old.contexts.nodes[0].id, expectedRevision: 1, content: 'replacement' },
    message,
    'guidance_test'
  )
  resume()
  await assert.rejects(running, /FLOW_STATE_CHANGED/)
  assert.equal(g.read().graph.state.active, null)
  const other = await fixture(t)
  provide(other.runner, 'runUnit', async () => 'BLOCK')
  await assert.rejects(other.next(), /FLOW_RETURN_CONTRACT/)
  assert.equal(other.runner.graph.read().supervision.outcomes.length, 0)
})
test('a program can choose planning without a router, wait for the terminal child and finish its parent', async t => {
  const f = await fixture(t, { plan: { keys: ['first', 'last'] } })
  provide(
    f.runner,
    'runUnit',
    async u => {
      await u.plan()
      return u.children()
    },
    { scope: { scopeId: f.root } }
  )
  await f.next()
  await f.next()
  await f.next()
  const state = f.runner.graph.read()
  assert.equal(state.supervision.outcomes.length, 2)
  assert.equal(runtimeRules(state.graph.state).outcome(f.root), 'PASS')
  assert.equal(f.runner.workflow.active('runUnit', f.root), undefined)
})

test('fake backend sees the configured executor information surface on the actual wire', async t => {
  const f = await fixture(t, {
    configure: () => ({ rolePolicy: { roles: { executor: { information: ['contract'] } } } })
  })
  await f.next()
  const graph = f.runner.graph.read()
  const evidence = graph.supervision.outcomes[0].evidence[0]
  const { readStored } = await import('../workflow-io.mjs')
  const trace = JSON.parse(readStored(evidence.ref, 'utf8'))
  const body = JSON.stringify(trace.requests[0].payload.messages)
  assert.match(body, /Inspect the input/)
  assert.doesNotMatch(body, /initial value/)
  assert.equal(trace.assembly.contexts[0].content, 'initial value')
})
test('custom PASS receives independent default review and formal root report', async t => {
  const f = await fixture(t, { configure: () => ({ unitFinalReport: true }) })
  provide(f.runner, 'runUnit', async u => {
    await u.report({ summary: 'Checked the custom unit.' })
    return true
  })
  await f.next()
  const state = f.runner.graph.read()
  assert.equal(state.supervision.outcomes[0].result.summary, 'Checked the custom unit.')
  assert.ok(state.supervision.finalReport?.report)
})

test('a returned program proposal retains its attempt and admits a corrected external proposal exactly once', async t => {
  let rounds = 0
  const f = await fixture(t, {
    audit: () => ++rounds === 1
      ? { verdict: 'RETURN', reason: 'Review the scoped evidence.',
          issues: [{ path: '/report/text', item: 'Outcome', reason: 'The report does not justify PASS.' }] }
      : { verdict: 'ACCEPT', reason: 'The corrected report explains the failure.', issues: [] }
  })
  provide(f.runner, 'runUnit', async () => true)
  const returned = await f.next()
  assert.equal(returned.reason, 'WORKFLOW_PROPOSAL_RETURNED')
  assert.equal(returned.issues[0].path, '/report/text')
  const rt = f.runner.workflow,
    first = f.runner.graph.read(),
    owner = rt.claim(f.root, 'external')
  assert.equal(first.supervision.outcomes.length, 0)
  const msg = {
    eventId: 'correction',
    version: first.checksum,
    action: 'propose',
    args: { pass: false, summary: 'The available evidence does not meet the contract.' }
  }
  const receipt = rt.submit(owner, msg)
  assert.deepEqual(rt.submit(owner, msg), receipt)
  const state = f.runner.graph.read()
  assert.equal(receipt.attemptId, first.graph.state.active.attemptId)
  await f.runner.continueSupervision({ expectedRevision: state.revision, checkpointChecksum: state.checksum })
  assert.equal(rounds, 2)
  assert.equal(f.runner.graph.read().supervision.outcomes[0].result.outcome, 'FAILED')
})
