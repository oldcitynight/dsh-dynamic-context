import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { scenario, install, wake, state, rootOutcome } from '../testing/workflow-regression.mjs'
import { hostExecutionConfig } from '../role-configuration.mjs'
import { DynamicContextRuntime, durableConfigHash } from '../index.mjs'
import { restoreWorkflow } from '../workflow-backup.mjs'
import { FlowRegistry } from 'dsh-better-task-grapth/workflow-sdk'

const format = process.env.DSH_FIXTURE_STORAGE_FORMAT ?? 'files'
const deferred = () => Promise.withResolvers()
const capture = async (fn) => {
  try {
    return { value: await fn() }
  } catch (e) {
    return { error: e.code ?? e.message }
  }
}

scenario('N1 | recoverable fault between the proposal document and graph commit', {}, async (f) => {
  const rt = f.r.workflow,
    graph = f.r.graph,
    ctrl = rt.registry.forWorkflow(f.r.workflowId)
  const token = ctrl.claim(f.root, 'fixture-author')
  const request = {
    eventId: 'propose-once',
    version: state(f).checksum,
    action: 'propose',
    args: { pass: true, summary: 'Checked the fixture.' }
  }
  const original = graph.flowCommand
  // Inject one ordinary failure exactly after domain mutation on the CAS draft, before publication.
  // This leaves the real store, document writer, journal and contractual retry path in use.
  graph.flowCommand = function (id, hash, base, apply) {
    return original.call(this, id, hash, base, (local) => {
      const value = apply(local)
      if (value.proposal) throw Error('fixture: transient graph commit failure')
      return value
    })
  }
  let first
  try {
    first = await capture(() => ctrl.submit(token, request))
  } finally {
    graph.flowCommand = original
  }
  assert.equal(first.error, 'fixture: transient graph commit failure')
  assert.equal(state(f).checksum, request.version)
  const folder = path.join(f.r.config.directory, 'flow-proposals')
  const loose = fs.existsSync(folder) ? fs.readdirSync(folder) : []
  // Older file-backed builds generated a random identity before publishing the graph.
  let historicAttempt
  if (format === 'files') {
    assert.equal(loose.length, 1)
    const file = path.join(folder, loose[0])
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'))
    historicAttempt = envelope.attemptId = 'attempt_' + randomUUID()
    fs.writeFileSync(file, JSON.stringify(envelope))
  }
  const retry = await capture(() => ctrl.submit(token, request))
  assert.equal(loose.length, format === 'files' ? 1 : 0)
  assert.equal(retry.value?.outcome, 'PASS', retry.error)
  if (historicAttempt) assert.equal(retry.value.attemptId, historicAttempt)
  assert.deepEqual(ctrl.submit(token, request), retry.value)
})

scenario(
  'N2 | correcting an already returned proposal before its reviewer finishes waiting',
  {},
  async (f) => {
    let rejected,
      tail = 0
    install(f, 'runUnit', async () => false)
    install(f, 'betweenUnits', async (l, e) => {
      if (e.outcome === 'FAILED') {
        rejected = e.proposal
        await l.returnProposal({ proposal: e.proposal, reason: 'Clarify the summary' })
        await l.wait('reviewer-finished')
        tail++
      } else await l.commit({ proposal: e.proposal, reason: 'Corrected summary accepted' })
    })
    const first = await f.next()
    assert.equal(first.reason, 'WORKFLOW_AWAITING_EVENT')
    const row = f.r.workflow.active('betweenUnits', f.root),
      ctrl = f.r.workflow.registry.forWorkflow(f.r.workflowId)
    const owner = ctrl.claim(f.root, 'fixture-author')
    const fixed = ctrl.submit(owner, {
      eventId: 'corrected',
      version: state(f).checksum,
      action: 'propose',
      args: { pass: true, summary: 'Corrected summary' }
    })
    assert.notEqual(fixed.proposal, rejected)
    wake(f, row, 'reviewer-finished', 'resume', owner)
    const resumed = await f.advance()
    assert.notEqual(resumed.reason, 'WORKFLOW_PROPOSAL_RETURNED')
    assert.equal(f.r.workflow.journal.get(row.id).status, 'done')
    assert.equal(tail, 1)
    assert.equal(rootOutcome(f), 'PASS')
  }
)

scenario('N3 | external settlement retires the original waiting unit', {}, async (f) => {
  let tail = 0
  install(f, 'runUnit', async (u) => {
    await u.wait('estimation-ready')
    tail++
    return false
  })
  const first = await f.next()
  assert.equal(first.reason, 'WORKFLOW_AWAITING_EVENT')
  const rt = f.r.workflow,
    ctrl = rt.registry.forWorkflow(f.r.workflowId),
    row = rt.active('runUnit', f.root)
  const owner = ctrl.claim(f.root, 'fixture-author')
  const proposal = ctrl.submit(owner, {
    eventId: 'own-result',
    version: state(f).checksum,
    action: 'propose',
    args: { pass: true, summary: 'Completed externally.' }
  })
  assert.equal(proposal.outcome, 'PASS')
  await f.advance()
  assert.equal(rootOutcome(f), 'PASS')
  const old = rt.active('runUnit', f.root)
  assert.ok(!old)
  assert.throws(() => wake(f, row, 'estimation-ready', 'late', owner), { code: 'FLOW_WAIT_MISMATCH' })
  assert.equal(rt.journal.get(row.id).status, 'superseded')
  assert.equal(tail, 0)
})

scenario('N4 | cancelled runner while an asynchronous provider restore is outstanding', {}, async (f) => {
  const entered = deferred(),
    resume = deferred()
  const program = async (unit) => {
    await unit.wait('resume')
    return true
  }
  f.r.workflow.registry.register({
    pluginId: 'maintenance-fixture',
    id: 'resumable',
    version: '1',
    hook: 'runUnit',
    enabled: true,
    offer: () => ({ instance: program, binding: {} }),
    restore: async () => {
      entered.resolve()
      await resume.promise
      return program
    }
  })
  assert.equal((await f.next()).reason, 'WORKFLOW_AWAITING_EVENT')
  const row = f.r.workflow.active('runUnit', f.root)
  wake(f, row, 'resume')
  const ac = new AbortController()
  const work = capture(() => f.r.runNext({ expectedRevision: state(f).revision, signal: ac.signal }))
  let settled = false
  work.then(() => {
    settled = true
  })
  let blocked
  try {
    await Promise.race([
      entered.promise,
      delay(3000, 0, { ref: false }).then(() => {
        throw Error('restore was not entered')
      })
    ])
    ac.abort(Object.assign(Error('fixture operator cancel'), { code: 'FIXTURE_CANCEL' }))
    await delay(45)
    blocked = !settled && f.r.busy
  } finally {
    resume.resolve()
  }
  const result = await work
  assert.equal(blocked, false)
  assert.equal(result.error, 'FIXTURE_CANCEL')
})

test('N5 | static entry restore in a fresh process after a local imported helper changes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'script-binding-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const entry = path.join(dir, 'flow.mjs'),
    helper = path.join(dir, 'decision.mjs')
  fs.writeFileSync(entry, "export { decision as runUnit } from './decision.mjs'\n")
  fs.writeFileSync(helper, 'export function decision(){return true}\n')
  const reg = new FlowRegistry({ defaults: {}, scripts: { runUnit: entry } })
  const choice = await reg.select('runUnit', { roles: [] })
  assert.equal(await choice.instance.run(), true)
  fs.writeFileSync(helper, 'export function decision(){return false}\n')
  const moduleUrl = import.meta.resolve('dsh-better-task-grapth/workflow-sdk')
  const childSource =
    'import {FlowRegistry} from ' +
    JSON.stringify(moduleUrl) +
    '; const r=new FlowRegistry({defaults:{}});try{console.log(JSON.stringify({value:await (await r.restore(JSON.parse(process.argv[1]))).run()}))}catch(e){console.log(JSON.stringify({error:e.code}))}'
  const restored = () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', childSource, JSON.stringify(choice.binding)],
      { encoding: 'utf8' }
    )
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  await assert.rejects(reg.restore(choice.binding), { code: 'FLOW_BOUND_SCRIPT_CHANGED' })
  const newProcess = restored()
  assert.deepEqual(newProcess, { error: 'FLOW_BOUND_SCRIPT_CHANGED' })
  fs.appendFileSync(entry, '// entry changed\n')
  assert.deepEqual(restored(), { error: 'FLOW_BOUND_SCRIPT_CHANGED' })
  assert.equal(await (await reg.select('runUnit', { roles: [] })).instance.run(), false)
})

if (format === 'sqlite')
  scenario('A10 | actual backup contents after journal-only changes', {}, async (f) => {
    const { journal } = f.r.workflow,
      storage = f.r.storage,
      dir = f.r.config.directory
    const inv = {
      id: 'fixture-backup',
      scope: f.root,
      hook: 'onUserInput',
      profile: 'fixture-profile',
      binding: {},
      status: 'running'
    }
    journal.bind(inv, {})
    await storage.backupAtBoundary()
    const gen = storage.db.generation
    journal.start(inv.id, '0', 'fixture')
    journal.finish(inv.id, '0', 'fixture', true)
    journal.save({ ...inv, status: 'waiting' })
    assert.ok(storage.db.generation > gen)
    await storage.backupAtBoundary()
    await storage.flushBackup()
    function readImage(name) {
      const file = path.join(dir, name)
      restoreWorkflow(path.join(dir, 'recovery'), file)
      const copy = new DatabaseSync(file, { readOnly: true })
      try {
        const row = JSON.parse(copy.prepare('SELECT data FROM flow_invocation WHERE id=?').get(inv.id).data)
        return {
          status: row.status,
          steps: copy.prepare('SELECT COUNT(*) AS n FROM flow_step WHERE inv=?').get(inv.id).n
        }
      } finally {
        copy.close()
      }
    }
    const auto = readImage('audit-auto.sqlite')
    assert.deepEqual(auto, { status: 'waiting', steps: 1 })
    storage.backup()
    const forced = readImage('audit-forced.sqlite')
    assert.deepEqual(forced, { status: 'waiting', steps: 1 })
  })

scenario('bundled workflow restoration accepts the two verified earlier programs', {}, async (f) => {
  for (const version of [
    '6bc01e349a09aa809dcf323396d788e22bcffe32c600636b8dccf38346fb6648',
    'f43606d6184d01a14c4370f4538345bb1a688afd32f58eb5166118b8e4d82244'
  ]) {
    const program = await f.r.workflow.registry.restore({ kind: 'bundle', hook: 'runUnit', version })
    assert.equal(await program.run({ route: async () => 'execute', execute: async () => true }), true)
  }
  await assert.rejects(
    f.r.workflow.registry.restore({ kind: 'bundle', hook: 'runUnit', version: 'unrecognized' }),
    { code: 'FLOW_BOUND_SCRIPT_CHANGED' }
  )
})

scenario(
  'the durable host fingerprint follows effective file policies and freezes them for the mounted runtime',
  {},
  async (f) => {
    const file = path.join(f.projectRoot, 'roles.json')
    const basePolicy = { version: 1, roleStrategies: { executor: 'whitelist' } }
    const save = (policy) => fs.writeFileSync(file, JSON.stringify(policy))
    const config = () => Object.freeze({ ...f.r.config, rolePolicy: {}, rolePolicyFile: file })
    const fingerprint = (value) => durableConfigHash(value, null, 'installed-implementation')
    save(basePolicy)
    const mounted = config()
    const original = fingerprint(mounted)
    assert.equal(hostExecutionConfig(mounted).rolePolicy.roleStrategies.executor, 'whitelist')
    save({
      ...basePolicy,
      roles: { optional: { type: 'review', enabled: false, context: 'Independent review' } }
    })
    assert.equal(fingerprint(config()), original)
    save({ ...basePolicy, roleStrategies: { executor: 'blacklist' } })
    assert.notEqual(fingerprint(config()), original)
    assert.equal(fingerprint(mounted), original)
  }
)

scenario('scripted settlement rejects a PASS with a failed tool receipt', {}, async (f) => {
  install(f, 'runUnit', async (unit) => {
    await unit.report({
      summary: 'A submitted pass containing an incompatible failure receipt.',
      failedCallId: 'fixture-call'
    })
    return true
  })
  install(f, 'betweenUnits', async (level, event) => {
    await level.commit({ proposal: event.proposal, reason: 'Check the proposed result' })
  })
  await assert.rejects(f.next(), { code: 'SUPERVISION_UNEXPECTED_FAILURE_RECEIPT' })
  assert.notEqual(rootOutcome(f), 'PASS')
})

scenario(
  'mounts preserve the active graph identity and expire handles when their host closes',
  {},
  async (f) => {
    const runner = f.r
    const flows = runner.workflow.registry
    const id = runner.workflowId
    const control = flows.forWorkflow(id)
    const view = control.inspect(f.root)
    const config = {
      ...runner.config,
      directory: path.join(f.projectRoot, 'second'),
      interop: { ...runner.config.interop, workflowId: id }
    }
    assert.throws(() => new DynamicContextRuntime(runner.ctx, config, runner.toolErrorPolicy, { flows }), {
      code: 'FLOW_WORKFLOW_ALREADY_MOUNTED'
    })
    assert.equal(flows.forWorkflow(id).inspect(f.root).version, view.version)
    assert.equal(control.inspect(f.root).version, view.version)
    const other = new DynamicContextRuntime(runner.ctx, runner.config, runner.toolErrorPolicy, { flows })
    try {
      await runner.close()
      assert.equal(flows.forWorkflow(id).inspect(f.root).version, view.version)
    } finally {
      await other.close()
    }
    assert.throws(() => flows.forWorkflow(id), { code: 'FLOW_WORKFLOW_NOT_MOUNTED' })
    assert.throws(() => control.inspect(f.root), { code: 'FLOW_WORKFLOW_NOT_MOUNTED' })
    assert.throws(() => view.events(), { code: 'FLOW_WORKFLOW_NOT_MOUNTED' })
  }
)
