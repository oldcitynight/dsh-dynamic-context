// SPDX-License-Identifier: GPL-3.0-only
import { digest } from 'dsh-better-task-grapth/core'
import { flowError } from 'dsh-better-task-grapth/workflow-sdk'
import { readRoleRecord } from '../revision-runtime.mjs'

export function managedTools(runner, invocation, taskId) {
  if (!invocation) return []
  const db = runner.workflow.journal,
    row = db.get(invocation)
  if (
    row?.hook !== 'runUnit' ||
    row.scope !== taskId ||
    row.status !== 'done' ||
    invocation !== digest([runner.workflowId, row.hook, taskId, row.key])
  )
    throw flowError('FLOW_EVIDENCE_SCOPE')
  const tools = []
  for (const [key, binding] of Object.entries(row.roleRuns ?? {})) {
    const step = db.step(invocation, key),
      record = readRoleRecord(runner, binding.runId)
    if (
      step?.phase !== 'done' ||
      record?.phase !== 'COMPLETE' ||
      record.role !== binding.role ||
      record.resultHash !== digest(step.value) ||
      digest(record) !== binding.hash ||
      JSON.parse(record.payload.messages[1].content).scopeId !== taskId
    )
      throw flowError('FLOW_ROLE_RECEIPT_CHANGED')
    for (const call of Object.values(record.workflowTools ?? {}))
      tools.push({ ...call, receiptScope: digest([invocation, binding.runId, call.ordinal]) })
  }
  return tools
}
