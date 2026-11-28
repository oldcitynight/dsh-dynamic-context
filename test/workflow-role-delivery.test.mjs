// SPDX-License-Identifier: GPL-3.0-only
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { scenario, install, signal } from '../testing/workflow-regression.mjs'
import { UserGuidanceCoordinator } from '../user-guidance.mjs'

const role = 'Review.Check'
const marker = 'FROZEN_GUIDANCE_ROLE'
const entered = Promise.withResolvers(),
  released = Promise.withResolvers()
let calls = 0
scenario(
  'directed role preserves its binding and releases the runner on interruption',
  {
    config: { rolePolicy: { roles: { [role]: { type: 'review', context: marker, enabled: true } } } },
    response: async (req) => {
      if (!req.payload.messages[0].content.includes(marker)) return
      if (++calls === 1) {
        entered.resolve()
        await released.promise
      }
      return { text: JSON.stringify({ checked: true }) }
    }
  },
  async (f) => {
    const handle = await f.r.ctx.agents.create({
      sessionId: 'directed-role-acceptance',
      meta: { cwd: f.projectRoot },
      agentOptions: { provider: 'dynamic-context-fake', model: 'fake-llama' }
    })
    const agent = handle.agent,
      ac = new AbortController()
    const running = new Map([[agent, { signal: ac.signal }]])
    const coordinator = new UserGuidanceCoordinator({
      ctx: f.r.ctx,
      running,
      record: () => ({ afterPlanning: 'auto_start', phase: 'PAUSED' })
    })
    try {
      install(f, 'onUserInput', async (s) => {
        await s.dispatch([{ role, unitId: f.root, instruction: 'Check the requested unit', when: 'now' }])
        await s.reply('Assigned.')
      })
      coordinator.enqueue(
        agent,
        createUserMessage({
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Please check the unit.' }]
        })
      )
      await coordinator.handle(agent, f.r, signal())
      const job = coordinator.firstJob(agent)
      assert.equal(job.job.role, role)
      assert.ok(job.row.flowProfile)
      f.r.roleDirectory.setEnabled(role, false)
      const active = coordinator.activate(agent, f.r)
      await entered.promise
      assert.equal(f.r.busy, true)
      assert.equal(f.r.current.sourceAgent, agent)
      ac.abort(Object.assign(Error('Paused'), { code: 'WORKFLOW_PAUSE_REQUESTED' }))
      released.resolve()
      await assert.rejects(active, { code: 'WORKFLOW_PAUSE_REQUESTED' })
      await f.r.drained
      assert.equal(f.r.busy, false)
      assert.equal(f.r.current, null)
      running.set(agent, { signal: signal() })
      await coordinator.activate(agent, f.r)
      const row = coordinator.records(agent).at(-1)
      assert.equal(row.jobs[0].status, 'DONE')
      assert.ok(row.jobs[0].result.resultHash)
      assert.equal(calls, 2)
    } finally {
      released.resolve()
      await handle.dispose()
    }
  }
)
