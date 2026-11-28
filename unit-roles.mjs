import presetText from './policies/context-templates.json' with {type:'json'}
// SPDX-License-Identifier: GPL-3.0-only
import { z } from 'zod'
import { digest } from 'dsh-better-task-grapth/core'
import { runtimeRules } from 'dsh-better-task-grapth/rules'
import { criteriaInstruction, criteriaReportSources, scopedCurrentFacts } from './acceptance-protocol.mjs'
import { verifyReference, lookupPointer } from './blockage-protocol.mjs'

export const unitRouteSchema = z.object({
  action: z.enum(['EXECUTE', 'PLAN']),
  reason: z.string().trim().min(1),
}).strict()

export const UNIT_ROUTE_PROMPT = presetText.UNIT_ROUTE_PROMPT

export const BASELINE_AUDIT_PROMPT = presetText.BASELINE_AUDIT_PROMPT

export function unitRouteInput(runner, state, task) {
  const plan = state.graph.state.plan
  const parents = new Map(plan.nodes.map(node => [node.id, node.parent]))
  let depth = 0
  for (let id = task.parent; id; id = parents.get(id)) depth++
  const remainingDepth = Math.max(0, runner.graph.workflowLimits.maxDepth - depth)
  const remainingUnits = Math.max(0, runner.graph.unitLimit(state).configured - plan.nodes.length)
  const allowedActions = remainingDepth && remainingUnits ? ['EXECUTE', 'PLAN'] : ['EXECUTE']
  const parent = state.graph.state.plan.nodes.find(node => node.id === task.parent) ?? task
  const binding = state.contexts.bindings.find(row => row.taskId === task.id)
  const results = runtimeRules(state.graph.state)
  const inherited = criteriaReportSources(state, binding).map(unitId => {
    const group = state.graph.state.hierarchy.groups[unitId]
    const accepted = state.supervision.outcomes.findLast(row => row.taskId === unitId)
    return { unitId, outcome: results.outcome(unitId), summary: group?.summary ?? accepted?.result.summary ?? null }
  })
  return { protocol: 'unit-route-v1', capacity: { remainingDepth, remainingUnits, allowedActions }, revision: state.revision, contextVersion: state.contexts.version, taskId: task.id, scopeId: parent.id,
    contract: runner.config.revision.policy, unit: { key: task.key, label: task.label,
      ...(binding.baseline ? { baseline: binding.baseline, root: task.parent === null } : {}), instruction: criteriaInstruction(state, binding), completion: binding.completion, rules: task.rules ?? [] },
    scope: { key: parent.key, acceptance: parent.acceptance, terminalUnit: parent.terminal === task.id },
    facts: scopedCurrentFacts(state, [task.id]), inherited, boundTools: binding.tools }
}

// New units have an initial plan. Only an existing unit has a previous baseline.
export function changedUnitBaselines(state, scopeId, candidate) {
  return candidate.changes.flatMap(({ before, after, path }) => {
    if (!before || !after) return []
    const field = path.startsWith('/contextGraph/bindings/') ? before.baseline && digest(before.baseline) !== digest(after.baseline) ? 'baseline' : 'instruction'
      : path.startsWith('/taskGraph/nodes/') && before.kind === 'container' ? 'acceptance' : null
    if (!field || before[field] === after[field]) return []
    const key = before.task ?? before.key
    const unit = state.graph.state.plan.nodes.find(node => node.key === key)
    const baseline = { unitId: unit.id, key, kind: unit.kind, field, before: before[field], after: after[field] }
    return [{ baseline, hash: digest({ scopeId, baseline }), modification: candidate.proposal.modifications.find(row => row.path === path) }]
  })
}

export function baselineAuditInput(runner, state, scopeId, { baseline, hash, modification }, catalog) {
  return { protocol: 'unit-baseline-audit-v1', revision: state.revision, editingScopeId: scopeId,
    scopeId: baseline.kind === 'container' ? baseline.unitId : scopeId,
    ...(baseline.kind === 'leaf' ? { taskId: baseline.unitId } : {}), contract: runner.config.revision.policy,
    baseline, baselineHash: hash, reason: modification.reason,
    evidence: modification.evidence.map((ref, i) => {
      verifyReference(ref, catalog, '/evidence/' + i)
      return { ...ref, value: lookupPointer(catalog.get(ref.source).load(), ref.path) }
    }) }
}
