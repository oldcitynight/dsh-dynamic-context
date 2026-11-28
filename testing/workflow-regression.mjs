// SPDX-License-Identifier: GPL-3.0-only
// Real HTTP fake model with an isolated persisted graph for each test.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntimeHarness } from './runtime-harness.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHarness } from './harness.mjs'
import { startFakeLlama } from './fake-llama.mjs'
import { unitBackend, unitReport, unitSeed } from './unit-proposal.mjs'
import { prepareRuleSubmission } from '../rule-audit.mjs'
import { runtimeRules } from 'dsh-better-task-grapth/rules'

const format = process.env.DSH_FIXTURE_STORAGE_FORMAT ?? 'files'
if (!['files', 'sqlite'].includes(format)) throw Error('Pass files or sqlite')
export const signal = () => new AbortController().signal
async function fixture(opts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'flow-audit-')))
  const projectRoot = path.join(dir, 'project')
  fs.mkdirSync(projectRoot)
  let h
  const observed = []
  let nativeResponses = 0
  const fake = unitBackend(
    () => {
      nativeResponses++
      return { text: JSON.stringify(opts.invalidWorkerReport ? {} : unitReport('Native worker evidence.')) }
    },
    opts.plan ? { plan: { keys: opts.plan, ...(opts.rules ? { rules: opts.rules } : {}) } } : {}
  )
  const backend = await startFakeLlama({
    respond: async (req) => {
      const sys = req.payload.messages[0].content
      const stage =
        [
          'FLOW_PROPOSAL_AUDIT_V1',
          'DYNAMIC_CONTEXT_GROUP_FINAL_V1',
          'DYNAMIC_CONTEXT_TASK_REPORTER_V1',
          'DYNAMIC_CONTEXT_SCOPE_PLAN_V1',
          'DYNAMIC_CONTEXT_UNIT_ROUTER_V1',
          'DYNAMIC_CONTEXT_SCOPE_UPDATE_V1',
          'DYNAMIC_CONTEXT_SCOPE_AUDIT_V1',
          'UNIT_REBASELINE_V2',
          '<direct_host_facts>'
        ].find((s) => sys.includes(s)) ?? 'other'
      if (stage === 'DYNAMIC_CONTEXT_GROUP_FINAL_V1') {
        const input = JSON.parse(req.payload.messages[1].content)
        observed.push({
          stage,
          proposedEnd: input.proposedEnd?.outcome,
          completionRequest: input.completionRequest?.proposedOutcome,
          terminalOutcome: input.completionRequest?.terminalOutcome
        })
      } else observed.push({ stage })
      const extra = await opts.response?.(req)
      if (extra) return extra
      if (stage === 'FLOW_PROPOSAL_AUDIT_V1')
        return { text: JSON.stringify({ verdict: 'ACCEPT', reason: 'Independent test review.', issues: [] }) }
      return fake(req)
    }
  })
  async function start() {
    const harness = opts.strict ? createRuntimeHarness : createHarness
    h = await harness({
      projectRoot,
      directory: path.join(dir, 'state'),
      backend,
      config: {
        storageRoot: dir,
        storageFormat: format,
        transport: 'direct',
        direct: { durable: true },
        supervision: true,
        supervisionContext: 'reports',
        unitFinalReport: false,
        revision: {
          policy: {
            objective: 'Audit custom workflows',
            requirements: [{ id: 'one', text: 'Inspect the fixture' }]
          }
        },
        ...opts.config,
        ...(opts.configure?.(projectRoot) ?? {})
      }
    })
  }
  try {
    await start()
    const seed = unitSeed()
    if (opts.strict)
      seed.planningReport.verification = {
        version: 1,
        requirements: [
          {
            id: 'one',
            origin: 'USER',
            statement: 'Inspect the fixture',
            source: 'User instruction',
            verification: 'Read the direct evidence',
            required: true
          }
        ],
        deliveryRequired: false
      }
    h.runner.submit(await prepareRuleSubmission(h.runner, seed, undefined, signal()))
    const root = h.runner.graph.read().graph.state.plan.nodes[0].id
    return {
      root,
      observed,
      projectRoot,
      get nativeResponses() {
        return nativeResponses
      },
      get r() {
        return h.runner
      },
      next: () => h.runner.runNext({ expectedRevision: h.runner.graph.read().revision }),
      advance: () => {
        const s = h.runner.graph.read()
        return h.runner.continueSupervision({ expectedRevision: s.revision, checkpointChecksum: s.checksum })
      },
      async restart() {
        await h.close()
        await start()
      },
      async close() {
        try {
          await h.close()
          await backend.close()
          assert.deepEqual(backend.errors, [])
        } finally {
          fs.rmSync(dir, { recursive: true, force: true })
        }
      }
    }
  } catch (e) {
    await h?.close()
    await backend.close()
    fs.rmSync(dir, { recursive: true, force: true })
    throw e
  }
}
export function install(f, hook, run, scope, offer) {
  return f.r.workflow.registry.register({
    id: hook,
    pluginId: 'residual-audit',
    version: '1',
    enabled: true,
    hook,
    ...(scope ? { scope: { scopeId: scope } } : {}),
    offer: (view) => {
      offer?.(view)
      return { instance: run, binding: {} }
    },
    restore: () => run
  })
}
export const state = (f) => f.r.graph.read()
export const rootOutcome = (f) => runtimeRules(state(f).graph.state).outcome(f.root)
export function scenario(name, options, check) {
  test(name, async (t) => {
    const f = await fixture(options)
    t.after(() => f.close())
    await check(f)
  })
}
export async function useReview(l, e) {
  if (e.kind === 'proposal') await l.reviewResult()
  else await l.reviewGate()
}
export function wake(f, row, name, eventId = name, owner = f.r.workflow.claim(row.scope, 'fixture')) {
  return f.r.workflow.submit(owner, {
    eventId,
    version: state(f)?.checksum ?? null,
    action: 'wake',
    args: { invocation: row.id, name, value: true }
  })
}
export function stage(f, name, handler) {
  return f.r.workflow.registry.register({
    pluginId: 'stage-fixture',
    id: name,
    hook: 'betweenUnits',
    stage: name,
    enabled: true,
    version: '1',
    offer: () => ({ instance: handler, binding: {} }),
    restore: () => handler
  })
}
