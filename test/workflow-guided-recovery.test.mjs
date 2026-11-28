import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHarness } from '../testing/harness.mjs'
import { startFakeLlama } from '../testing/fake-llama.mjs'
import { unitSeed, unitBackend, unitReport } from '../testing/unit-proposal.mjs'
import { prepareRuleSubmission } from '../rule-audit.mjs'
import { UserGuidanceCoordinator } from '../user-guidance.mjs'
import { readRoleRecord, managedRoleRunId } from '../revision-runtime.mjs'
import { roleRunId } from '../workflow/role-run.mjs'
import { stableUuid } from '../workflow/runtime.mjs'
import { digest } from 'dsh-better-task-grapth/core'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
const fresh = () => new AbortController().signal
const guided = 'WORKFLOW_GUIDANCE_REQUESTED',
  paused = 'WORKFLOW_PAUSE_REQUESTED'
const customRole = 'audit_fixture_check'
const customText = 'LOCAL_ROLE_RESUME_AUDIT'
const flows = [
  ['proposal', guided, false],
  ['proposal', guided, true],
  ['sdk', paused, false],
  ['sdk', paused, true],
  ['sdk', guided, true],
  ['registered', guided, false],
  ['registered', guided, true],
  ['progress', guided, false],
  ['progress', guided, true],
  ['sdk', paused, true, true],
  ['registered', guided, true, true],
  ['sdk', paused, true, false, true],
  ['registered', guided, true, false, true]
]
for (const [route, firstReason, withM2, hidden, withM3] of flows) {
  test(
    [
      route,
      firstReason,
      hidden ? 'hidden' : withM3 ? 'two-new-messages' : withM2 ? 'new-message' : 'unchanged'
    ].join('/'),
    { timeout: 15000 },
    async (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-evidence-')),
        project = path.join(root, 'project')
      fs.mkdirSync(project)
      t.after(() => fs.rmSync(root, { recursive: true, force: true }))
      const interrupted = new AbortController(),
        hit = Promise.withResolvers(),
        release = Promise.withResolvers()
      const secondHit = Promise.withResolvers(),
        releaseSecond = Promise.withResolvers()
      let attempts = 0
      const target =
        route === 'proposal'
          ? 'FLOW_PROPOSAL_AUDIT_V1'
          : route === 'progress'
            ? 'DYNAMIC_CONTEXT_PROGRESS_REPORTER_V1'
            : customText
      const ordinary = unitBackend(() => ({ text: JSON.stringify(unitReport('Verified fixture.')) }))
      const backend = await startFakeLlama({
        respond: async (req) => {
          if (!req.payload.messages[0].content.includes(target)) return ordinary(req)
          if (++attempts === 1) {
            hit.resolve()
            await release.promise
          }
          if (attempts === 2 && withM3) {
            secondHit.resolve()
            await releaseSecond.promise
          }
          if (route === 'proposal')
            return {
              text: JSON.stringify({ verdict: 'ACCEPT', reason: 'Checked test evidence.', issues: [] })
            }
          if (route === 'progress')
            return {
              text: JSON.stringify({
                kind: 'interim',
                summary: 'Fixture progress.',
                completed: [],
                inProgress: [],
                blocked: [],
                remaining: [],
                verification: [],
                limitations: []
              })
            }
          return { text: JSON.stringify({ checked: true }) }
        }
      })
      t.after(() => backend.close())
      const h = await createHarness({
        projectRoot: project,
        directory: path.join(root, 'state'),
        backend,
        config: {
          storageRoot: root,
          storageFormat: process.env.DSH_FIXTURE_STORAGE_FORMAT,
          transport: 'direct',
          direct: { durable: true },
          supervision: true,
          supervisionContext: 'reports',
          unitFinalReport: false,
          rolePolicy: {
            roles: {
              [customRole]: {
                type: 'review',
                context: customText,
                information: hidden ? ['report'] : ['event', 'report'],
                enabled: true,
                tools: { mode: 'whitelist', ids: [] }
              }
            }
          },
          revision: {
            policy: {
              objective: 'Check the requested fixture',
              requirements: [{ id: 'one', text: 'Inspect it.' }]
            }
          }
        }
      })
      const handle = await h.ctx.agents.create({
        sessionId: 'role-guidance-check',
        meta: { cwd: project },
        agentOptions: { provider: 'dynamic-context-fake', model: 'fake-llama' }
      })
      const r = h.runner,
        agent = handle.agent
      try {
        r.controller = agent
        r.submit(await prepareRuleSubmission(r, unitSeed(), undefined, fresh()))
        const rootId = r.graph.read().graph.state.plan.nodes[0].id
        const register = (hook, fn) =>
          r.workflow.registry.register({
            pluginId: 'fixture',
            id: hook,
            version: '1',
            hook,
            enabled: true,
            offer: () => ({ instance: fn }),
            restore: () => fn
          })
        const running = new Map([[agent, { signal: interrupted.signal }]])
        const guide = new UserGuidanceCoordinator({
          ctx: h.ctx,
          running,
          record: () => ({ afterPlanning: 'auto_start', phase: 'RUNNING' }),
          save: async () => {}
        })
        register('onUserInput', async (scope, event) => {
          const first = event.message.content[0].text === 'M1'
          const role = first && route === 'registered' ? customRole : 'progress_reporter'
          await scope.dispatch([
            {
              role,
              scopeId: rootId,
              instruction: first ? 'Inspect initial evidence.' : 'Apply the new note.',
              when: 'now'
            }
          ])
        })
        async function send(text) {
          guide.enqueue(
            agent,
            createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
          )
          await guide.handle(agent, r, fresh())
        }
        if (route === 'proposal') register('runUnit', async () => true)
        if (route === 'sdk')
          register('betweenUnits', async (layer) => {
            await layer.role(customRole, { test: 'one' })
            await layer.reviewResult()
          })
        const dispatched = route === 'registered' || route === 'progress'
        if (dispatched) await send('M1')
        const go = dispatched
          ? () => guide.activate(agent, r)
          : () =>
              r.runNext({
                expectedRevision: r.graph.read().revision,
                sourceAgent: agent,
                signal: interrupted.signal
              })
        const attempt = go()
        await Promise.race([
          hit.promise,
          attempt.then(() => {
            throw Error('Role was never entered')
          })
        ])
        interrupted.abort(Object.assign(Error(firstReason), { code: firstReason }))
        release.resolve()
        await assert.rejects(attempt, { code: firstReason })
        const revisions = path.join(r.config.directory, 'revisions')
        const roleName =
          route === 'proposal' ? 'result_check' : route === 'progress' ? 'progress_reporter' : customRole
        const row = fs
          .readdirSync(revisions)
          .map((id) => readRoleRecord(r, id))
          .find((record) => record?.role === roleName && record.phase === 'PAUSED')
        assert.ok(row)
        assert.equal(row.error, firstReason)
        const originalJob = dispatched ? guide.records(agent)[0].jobs[0] : null
        if (withM2) await send('M2')
        assert.equal(
          guide.records(agent).filter((x) => x.route?.action === 'dispatch').length,
          (dispatched ? 1 : 0) + (withM2 ? 1 : 0)
        )
        const resume = (signal) => {
          running.set(agent, { signal })
          if (dispatched) return guide.activate(agent, r)
          const s = r.graph.read()
          return r.continueSupervision({
            expectedRevision: s.revision,
            checkpointChecksum: s.checksum,
            sourceAgent: agent,
            signal
          })
        }
        if (withM3) {
          const control = new AbortController(),
            attempt = resume(control.signal)
          await Promise.race([
            secondHit.promise,
            attempt.then(() => {
              throw Error('Second pause was not reached')
            })
          ])
          control.abort(Object.assign(Error(guided), { code: guided }))
          releaseSecond.resolve()
          await assert.rejects(attempt, { code: guided })
          await send('M3')
        }
        await resume(fresh())
        const tickets = fs
          .readdirSync(revisions)
          .map((id) => readRoleRecord(r, id))
          .filter((record) => record?.role === roleName)
        const job = dispatched ? guide.records(agent)[0].jobs[0] : undefined
        const details = {
          route,
          firstReason,
          withM2,
          withM3,
          hidden,
          attempts,
          savedPhase: row.phase,
          initialHadGuidance: !!JSON.parse(row.payload.messages[1].content).userGuidance?.length,
          tickets: tickets.map((t) => t.phase),
          sameRunId: job ? job.runId === row.runId : undefined,
          job: job?.status,
          rootOutcome: r.graph.read().supervision.outcomes.at(-1)?.result.outcome ?? null
        }
        console.log('GUIDANCE ' + JSON.stringify(details))
        const changed = withM2 && !hidden
        assert.equal(attempts, withM3 ? 3 : 2)
        assert.equal(tickets.length, withM3 ? 3 : changed ? 2 : 1)
        const completed = tickets.filter((t) => t.phase === 'COMPLETE')
        assert.equal(completed.length, 1)
        const included = JSON.parse(completed[0].payload.messages[1].content).userGuidance ?? []
        if (changed) assert.ok(included.some((message) => message.original[0].text === 'M2'))
        if (withM3) assert.ok(included.some((message) => message.original[0].text === 'M3'))
        if (hidden) assert.deepEqual(included, [])
        if (changed) assert.equal(readRoleRecord(r, row.runId).phase, 'PAUSED')
        if (dispatched) {
          assert.equal(job.status, 'DONE')
          assert.equal(job.id, originalJob.id)
          assert.equal(originalJob.runId, row.runId)
          assert.equal(job.runId === row.runId, !changed)
          assert.equal(job.runId, job.result.runId)
        } else assert.equal(details.rootOutcome, 'PASS')
        assert.deepEqual(backend.errors, [])
      } finally {
        release.resolve()
        releaseSecond.resolve()
        await handle.dispose()
        await h.close()
      }
    }
  )
}

test('several different pauses retain the last ticket across restart and preserve non-replayable phases', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-role-head-'))
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }))
  const runner = () => ({ config: { directory, storageRoot: directory } })
  const messages = (value) => [
    { role: 'system', content: 'Fixture role.' },
    { role: 'user', content: JSON.stringify({ value }) }
  ]
  const role = 'result_check',
    request = 'fixture-managed-operation'
  const base = roleRunId(role, stableUuid(request))
  const record = (runId, value, phase, error, extra = {}) => {
    const dir = path.join(directory, 'revisions', runId)
    fs.mkdirSync(dir, { recursive: true })
    const payload = { messages: messages(value) }
    fs.writeFileSync(
      path.join(dir, 'role.json'),
      JSON.stringify({
        role,
        runId,
        phase,
        error,
        payload,
        requestHash: digest(payload),
        calls: [],
        ...extra
      })
    )
  }
  const select = (value) => managedRoleRunId(runner(), role, request, messages(value))
  record(base, 'first', 'PAUSED', paused)
  assert.equal(select('first'), base)
  const second = select('second')
  assert.notEqual(second, base)
  record(second, 'second', 'PAUSED', guided)
  assert.equal(select('second'), second)
  const third = select('first')
  assert.notEqual(third, base)
  assert.notEqual(third, second)
  for (const [phase, error, extra] of [
    ['PAUSED', 'DIRECT_TOOL_ERROR_BLOCKED', { toolErrorBlock: { id: 'held' } }],
    ['PAUSED', 'WORKFLOW_NO_PROGRESS', {}],
    ['UNKNOWN_NO_REPLAY', 'NETWORK', {}],
    ['MODEL_PENDING', 'NETWORK', {}],
    ['PAUSED', paused, { toolErrorBlock: { id: 'held' } }]
  ]) {
    record(third, 'first', phase, error, extra)
    assert.equal(select('fourth'), third)
  }
  assert.equal(readRoleRecord(runner(), base).error, paused)
  assert.equal(readRoleRecord(runner(), second).error, guided)
})
