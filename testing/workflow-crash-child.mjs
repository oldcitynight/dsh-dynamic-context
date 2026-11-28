// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { digest } from 'dsh-better-task-grapth/core'
import { createHarness } from './harness.mjs'
import { unitSeed } from './unit-proposal.mjs'
import { prepareRuleSubmission } from '../rule-audit.mjs'
import { supervisionAuthority } from '../supervision-runtime.mjs'

const [mode, format, root, origin, phase] = process.argv.slice(2)
const settling = mode.startsWith('settlement') || mode === 'proposal' || mode === 'native-review'
const h = await createHarness({
  projectRoot: path.join(root, 'work'),
  directory: path.join(root, 'state'),
  backend: { origin },
  config: {
    storageRoot: root,
    storageFormat: format,
    transport: 'direct',
    direct: { durable: true },
    supervision: true,
    supervisionContext: 'reports',
    revision: {
      policy: { objective: 'Recover the unit', requirements: [{ id: 'one', text: 'Inspect the result' }] }
    },
    unitFinalReport: false
  }
})
const r = h.runner
const die = () => {
  fs.writeFileSync(
    path.join(root, 'before.json'),
    JSON.stringify({ pid: process.pid, checksum: r.graph.read().checksum })
  )
  process.kill(process.pid, 'SIGKILL')
}
const direct = (u) => u.execute()
const afterCommit = async (l, e) => {
  if (mode === 'native-review') await l.reviewResult()
  else await l.commit({ proposal: e.proposal, reason: 'Inspected' })
  await l.wait('release')
  await l.deliver({ pluginId: 'fixture', id: 'tail', version: '1' }, { unit: e.unitId })
}
function install(hook, fn) {
  r.workflow.registry.register({
    pluginId: 'fixture',
    id: hook,
    hook,
    enabled: true,
    version: '1',
    offer: () => ({ instance: fn }),
    restore: () => fn
  })
}
install('runUnit', settling && mode !== 'native-review' ? () => true : direct)
if (settling) {
  install('betweenUnits', afterCommit)
  r.workflow.registry.registerExternal({
    pluginId: 'fixture',
    id: 'tail',
    version: '1',
    idempotent: true,
    send() {
      fs.appendFileSync(path.join(root, 'tail'), 'delivered\n')
      return true
    }
  })
}
try {
  if (phase === 'stop') {
    r.submit(await prepareRuleSubmission(r, unitSeed(), undefined, new AbortController().signal))
    const control = r.workflow.control.bind(r.workflow),
      graphCommand = r.graph.flowCommand.bind(r.graph)
    if (settling) {
      if (mode === 'native-review') {
        const finish = r.graph.finishSupervised.bind(r.graph)
        r.graph.finishSupervised = (args) => {
          finish(args)
          die()
        }
      }
      // Stop after the durable SDK action, before the next JS statement.
      if (mode === 'settlement-graph' || mode === 'proposal') {
        r.graph.flowCommand = (...args) => {
          const result = graphCommand(...args)
          if (result?.outcome === 'PASS' && (mode === 'proposal' ? !!result.proposal : !!result.revision))
            die()
          return result
        }
      }
      const db = r.workflow.journal,
        atomic = db.atomic.bind(db)
      db.atomic = (inv, key, hash, fn) => {
        const value = atomic(inv, key, hash, fn)
        if (mode === 'settlement' && value?.outcome === 'PASS') die()
        return value
      }
    } else
      r.workflow.control = (hook, scope, id, name, ...rest) => {
        if (name !== 'admit') return control(hook, scope, id, name, ...rest)
        if (mode === 'before') die()
        if (mode === 'legacy' || mode === 'foreign') {
          const s = r.graph.read(),
            row = r.workflow.active(hook, scope)
          const runId =
            'flow_route_' + digest([mode === 'legacy' ? row.key : 'foreign-key', scope]).slice(0, 32)
          r.graph.updateSupervision(s, {
            phase: 'HIERARCHY',
            outcomes: s.supervision.outcomes,
            roleRunId: runId,
            hierarchy: {
              scopeId: scope,
              routeTaskId: scope,
              routeAuthority: supervisionAuthority(r, r.current?.sourceAgent),
              stage: 'UNIT_ROUTE'
            }
          })
          die()
        }
        r.graph.flowCommand = (...args) => {
          const result = graphCommand(...args)
          die()
          return result
        }
        return control(hook, scope, id, name, ...rest)
      }
    await r.runNext({ expectedRevision: r.graph.read().revision })
    throw Error('Crash injection missed the named boundary.')
  }
  const before = r.graph.read(),
    checkpoint = JSON.parse(fs.readFileSync(path.join(root, 'before.json')))
  assert.notEqual(checkpoint.pid, process.pid)
  if (mode === 'settlement-graph' && format === 'sqlite') {
    assert.equal(before.supervision.phase, 'CHECK_RESULT')
    assert.notEqual(checkpoint.checksum, before.checksum)
  } else assert.equal(checkpoint.checksum, before.checksum)
  const advance = () => {
    const s = r.graph.read()
    return r.continueSupervision({ expectedRevision: s.revision, checkpointChecksum: s.checksum })
  }
  if (mode === 'foreign') {
    await assert.rejects(advance, { code: 'FLOW_ADMISSION_RECEIPT_INVALID' })
    assert.equal(r.graph.read().checksum, before.checksum)
  } else {
    if (mode === 'legacy') await advance()
    if (settling) {
      // SQLite rolls an interrupted graph transaction back together with its journal.
      const s = r.graph.read()
      const resumed =
        s.supervision.phase === 'READY' && !s.graph.state.active
          ? await r.runNext({ expectedRevision: s.revision })
          : await advance()
      assert.equal(resumed.reason, 'WORKFLOW_AWAITING_EVENT')
      const scope = before.graph.state.plan.nodes[0].id,
        row = r.workflow.active('betweenUnits', scope)
      const owner = r.workflow.claim(scope, 'fixture')
      r.workflow.submit(owner, {
        action: 'wake',
        eventId: 'release',
        version: r.graph.read().checksum,
        args: { invocation: row.id, name: 'release', value: true }
      })
      await advance()
      assert.equal(fs.readFileSync(path.join(root, 'tail'), 'utf8'), 'delivered\n')
    } else await r.runNext({ expectedRevision: r.graph.read().revision })
    const s = r.graph.read()
    assert.equal(s.supervision.outcomes.length, 1)
    assert.equal(s.supervision.outcomes[0].result.outcome, 'PASS')
    assert.equal(s.graph.events.filter((e) => e.type === 'BEGUN').length, 1)
    assert.equal(s.graph.events.filter((e) => e.type === 'FINISHED').length, 1)
  }
} finally {
  await h.close()
}
