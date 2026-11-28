import presetText from '../policies/context-templates.json' with {type:'json'}
import { scopedCurrentFacts } from '../acceptance-protocol.mjs'
import { suspendForGuidance } from '../suspension.mjs'
// SPDX-License-Identifier: GPL-3.0-only
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { appendPluginRecord } from '@deepseek-ai/dsh-session'
import { digest } from 'dsh-better-task-grapth/core'
import { located } from 'dsh-better-task-grapth/validation'
import {roleRunId} from '../workflow/role-run.mjs'
import {bundledRoles,roleId,withRoleBinding} from '../workflow/roles.mjs'
import { GUIDANCE_RECORD, guidanceRecords, GUIDANCE_AUTHORITY } from '../guidance-state.mjs'
import { directRevisionRole, managedRoleRunId } from '../revision-runtime.mjs'
import { acquireDirectLease } from '../durable-store.mjs'
import { blockageStatus } from '../blockage-runtime.mjs'
import { runProgressReport } from '../progress-report.mjs'

const text = z.string().trim().min(1)
const directTargets = new Set(['executor', 'result_work', 'result_check', 'result_repair', 'unit_router'])
const scopeTargets = new Set(['unit_planner', 'unit_plan_audit', 'unit_rebaseline', 'unit_audit', 'group_audit', 'scope_plan', 'scope_update', 'scope_audit', 'scope_blockage', 'scope_pause'])
function addressUnit(job) {
  if (!job.unitId) return job
  const field = directTargets.has(job.role) ? 'taskId' : 'scopeId'
  if (job[field] && job[field] !== job.unitId) throw located('GUIDANCE_UNIT_TARGET_CONFLICT', { path: '/unitId', reason: 'Use one consistent target unit.' })
  return { ...job, [field]: job.unitId }
}
const builtinRoleIds=new Set(Object.keys(bundledRoles.profile()))
const reserved = new Set(['controller','guidance_intake','guidance_router','compaction'])
const guidanceRoles=runner=>(runner.roleDirectory??bundledRoles).list().filter(r=>r.enabled&&!reserved.has(r.id))

export const guidanceAnalysisSchema = z.object({ level: z.enum(['information', 'unit', 'leaf', 'group', 'workflow', 'control', 'ambiguous']),
  intent: text, targets: z.array(text), conditions: z.array(text), changes: z.array(z.enum(['execution', 'report', 'review', 'plan', 'fact', 'pause', 'clarification'])),
  needsClarification: z.boolean() }).strict()
export const guidanceRouteSchema = z.object({ action: z.enum(['dispatch', 'reply', 'update_fact', 'pause', 'clarify']), summary: text,
  fact: z.object({ scopeId: text, id: text, expectedRevision: z.number().int().positive(), content: text }).strict().optional(),
  supersedes: z.array(text).default([]),
  jobs: z.array(z.object({ role: roleId, unitId: text.optional(), taskId: text.optional(), scopeId: text.optional(), instruction: text,
    when: z.enum(['now', 'when_ready']) }).strict().overwrite(addressUnit)) }).strict().superRefine((value, ctx) => {
  if ((value.action === 'update_fact') !== Boolean(value.fact)) ctx.addIssue({ code: 'custom', path: ['fact'], message: 'update_fact requires exactly one scoped fact and current version.' })
  if ((value.action === 'dispatch') !== Boolean(value.jobs.length)) ctx.addIssue({ code: 'custom', path: ['jobs'], message: 'dispatch requires jobs; reply/pause/clarify must have no jobs.' })
})
export const GUIDANCE_INTAKE_PROMPT = presetText.GUIDANCE_INTAKE_PROMPT
export const GUIDANCE_ROUTER_PROMPT = presetText.GUIDANCE_ROUTER_PROMPT

function nodeOf(state, id) { return state?.graph.state.plan.nodes.find(node => node.id === id) }
export function guidanceActivation(runner, job) {
  job = addressUnit(job)
  const state = runner.graph.read(), active = state?.graph.state.active, supervision = state?.supervision, flow = supervision?.hierarchy, gate = state?.graph.state.hierarchy?.pending
  const refuse = reason => ({ ready: false, reason })
  const units = state?.graph.state.plan.hierarchy?.version === 2
  const task = nodeOf(state, job.taskId), scope = nodeOf(state, job.scopeId)
  if (job.taskId && (!task || !units && task.kind !== 'leaf')) return refuse('Select an existing work unit.')
  if (job.scopeId && (!scope || !units && scope.kind !== 'container')) return refuse('Select an existing planning scope.')
  if (job.taskId && job.scopeId && task.parent !== scope.id && !(units && task.id === scope.id))
    return refuse('The addressed unit must belong to the selected scope.')
  if (job.role === 'preplanning') return !state ? { ready: true } : refuse('Initial planning is finished; use an updater for an existing blueprint.')
  if (!state) return refuse('A committed task graph is required.')
  if(!builtinRoleIds.has(job.role) && runner.roleDirectory?.list().some(r=>r.id===job.role&&r.enabled)){
    return units&&Boolean(task||scope)?{ready:true,activate:'registered_role'}:refuse('Address an existing unit for this registered role.')
  }
  if (job.role === 'unit_router') {
    if (!state.unitRoleVersion || !job.taskId || active) return refuse('Select a ready unit in a workflow with unit routing.')
    if (flow?.stage === 'UNIT_ROUTE' && flow.routeTaskId === job.taskId) return { ready: true }
    if (supervision.phase !== 'READY' || supervision.routedUnit?.taskId === job.taskId && supervision.routedUnit.revision === state.revision)
      return refuse('The selected unit is outside its routing boundary.')
    const candidate = runner.status().taskGraph?.legalNext.find(row => row.id === job.taskId)
    return candidate ? { ready: true, choice: candidate.choice } : refuse('The unit must satisfy its prerequisites and terminal priority.')
  }
  if (job.role === 'baseline_audit') {
    if (flow?.stage === 'BASELINE_REVIEW') return job.scopeId === flow.scopeId || job.taskId === flow.scopeId ? { ready: true } : refuse('Select the unit whose baseline is awaiting audit.')
    const unit = nodeOf(state, flow?.baselineUnitId)
    return state.unitRoleVersion && flow?.stage === 'BASELINE_AUDIT' && unit
      && (units ? (job.unitId ?? job.taskId ?? job.scopeId) === unit.id : unit.kind === 'leaf' ? job.taskId === unit.id : !job.taskId && job.scopeId === unit.id)
      ? { ready: true } : refuse('This unit needs a pending baseline proposal before an independent audit can run.')
  }
  if (job.role === 'progress_reporter') return { ready: true, activate: 'progress_reporter' }
  if (job.role === 'executor') {
    if (active) return active.nodeId === job.taskId && (!supervision || supervision.phase === 'READY') ? { ready: true, resume: true } : refuse('Only the active leaf executor may resume; pending result review has priority.')
    const graph = runner.status().taskGraph
    const choice = graph?.legalNext.find(row => row.id === job.taskId)
    if (choice) return { ready: true, choice: choice.choice }
    if (graph?.legalNext.length && graph.pendingButBlocked?.some(row => row.id === job.taskId && row.reason === 'TERMINAL_DEFERRED'))
      return refuse('This terminal unit yields to runnable siblings in its scope.')
    return refuse('The selected leaf is not legally executable; preserve dependencies and the single-leaf lock.')
  }
  if (!supervision) return refuse('This workflow does not enable supervision roles.')
  const leafPhases = { result_check: 'CHECK_RESULT', result_repair: 'REPAIR_RESULT', result_work: 'REWORK_RESULT' }
  if (leafPhases[job.role]) return supervision.phase === leafPhases[job.role] && active?.nodeId === job.taskId
    ? { ready: true } : refuse('This role needs its current leaf submission/rework state: ' + leafPhases[job.role])
  if (active && job.role === 'scope_update' && state.graph.state.plan.hierarchy && ['READY', 'REWORK_RESULT'].includes(supervision.phase) && runner.checkpointStatus()?.resumablePhase) return { ready: true, activate: 'scope_update', suspend: true }
  if (active) return refuse('Finish and accept the current leaf disposition before a group/plan role can change workflow state.')
  if (job.role === (units ? 'unit_audit' : 'group_audit')) return gate?.kind === 'GROUP_REVIEW' && gate.scopeId === job.scopeId ? { ready: true } : refuse('A matching group terminal review gate is required.')
  if (job.role === 'scope_plan') return gate?.kind === 'PLAN_REVIEW' && gate.scopeId === job.scopeId ? { ready: true } : refuse('A matching inter-child plan review gate is required.')
  const planning = units && Boolean(flow?.routeRunId || flow?.rebaseline)
  if (job.role === 'unit_planner' || job.role === 'unit_plan_audit' || job.role === 'unit_rebaseline') {
    const stage = { unit_planner: 'UPDATE', unit_plan_audit: 'UPDATE_AUDIT', unit_rebaseline: 'BASELINE_WRITE' }[job.role]
    return units && flow?.stage === stage && flow.scopeId === job.scopeId && (planning || stage === 'BASELINE_WRITE')
      ? { ready: true } : refuse('Select the unit currently at this role’s review boundary.')
  }
  if (planning && ['scope_update', 'scope_audit'].includes(job.role)) return refuse('Address the active unit planning or planning audit role.')
  if (job.role === 'scope_update') return state.graph.state.plan.hierarchy && job.scopeId
    && (supervision.phase === 'READY' && !supervision.finalReport || supervision.phase === 'HIERARCHY' && ['GATE', 'BLOCKAGE', 'UPDATE'].includes(flow?.stage))
    ? { ready: true, activate: 'scope_update' } : refuse('A quiescent hierarchical scope without an unreviewed candidate is required.')
  if (job.role === 'scope_audit') return flow?.stage === 'UPDATE_AUDIT' && flow.scopeId === job.scopeId ? { ready: true } : refuse('A verified scoped updater candidate is required.')
  if (job.role === 'scope_pause') return flow?.stage === 'PAUSE_AUDIT' && flow.scopeId === job.scopeId ? { ready: true } : refuse('A scoped interruption report is required.')
  if (job.role === 'scope_blockage') return flow?.stage === 'BLOCKAGE' && (flow.scopeId === job.scopeId || flow.reviewedScopes !== undefined)
    ? { ready: true } : refuse('The graph must have an active blockage investigation.')
  if (job.role === 'task_reporter') return !supervision.finalReport && (runner.status().taskGraph?.goalReached || runner.status().taskGraph?.rootOutcome === 'FAILED') ? { ready: true, activate: 'task_reporter' } : refuse('The effective root must pass final review before a whole-task report.')
  if (job.role === 'plan_check') return ['CHECK_PLAN', 'READY'].includes(supervision.phase) && supervision.outcomes.length
    && !state.graph.state.plan.hierarchy ? { ready: true, activate: 'plan_check' } : refuse('A committed legacy leaf result is required; hierarchical graphs use scope_plan.')
  if (job.role === 'updater') return !state.graph.state.plan.hierarchy && supervision.outcomes.length && ['READY', 'CHECK_PLAN', 'REVISE'].includes(supervision.phase)
    ? { ready: true, activate: 'updater' } : refuse('A legacy completed disposition and a quiescent revision boundary are required.')
  if (job.role === 'reviewer') return supervision.phase === 'REVISE' ? { ready: true } : refuse('A legacy revision proposal and its program checks are required.')
  if (job.role === 'blockage' || job.role === 'blockage_audit') {
    const status = blockageStatus(runner)
    return job.role === 'blockage' && !runner.status().taskGraph?.legalNext.length && !state.graph.state.plan.hierarchy
      || job.role === 'blockage_audit' && status?.phase === 'PAUSE_REVIEW' ? { ready: true } : refuse('A matching blocked-state investigation or interruption submission is required.')
  }
  return refuse('This role has no activation adapter.')
}
function validateTargets(runner, value) {
  const state = runner.graph.read()
  if (['unit', 'leaf', 'group'].includes(value.level) && !value.targets.length) throw located('GUIDANCE_TARGET_REQUIRED', { path: '/targets', reason: 'Name the units affected by this direction.' })
  value.targets.forEach((id, i) => { if (!nodeOf(state, id)) throw located('GUIDANCE_TARGET_NOT_FOUND', { path: `/targets/${i}`, item: id, reason: 'Use a node ID from the supplied graph.' }) })
  value.targets.forEach((id, i) => {
    if (value.level === 'leaf' && nodeOf(state, id).kind !== 'leaf' || value.level === 'group' && nodeOf(state, id).kind !== 'container')
      throw located('GUIDANCE_TARGET_LEVEL_MISMATCH', { path: `/targets/${i}`, item: id, reason: 'The selected target kind must match the classified level.' })
  })
  return value
}
export function validateGuidanceRoute(runner, analysis, value) {
  const route = guidanceRouteSchema.parse(value), state = runner.graph.read()
  for(const {role} of route.jobs)if(!guidanceRoles(runner).some(r=>r.id===role))throw located('GUIDANCE_ROLE_UNKNOWN',{item:role})
  if (route.fact) {
    const { scopeId, id, expectedRevision } = route.fact
    const fact = state && scopedCurrentFacts(state, [scopeId]).find(row => row.id === id)
    if (!analysis.changes.includes('fact') || !analysis.targets.includes(scopeId) || !fact || (fact.revision ?? 1) !== expectedRevision)
      throw located('GUIDANCE_FACT_TARGET_INVALID', { path: '/fact', reason: 'Select the identified unit, a bound fact and its current version.' })
  }
  if (analysis.needsClarification && ['dispatch','update_fact'].includes(route.action)) throw located('GUIDANCE_CLARIFICATION_REQUIRED', { path: '/action', reason: 'Resolve the identified ambiguity before dispatching work.' })
  for (const [i, job] of route.jobs.entries()) {
    const at = '/jobs/' + i, leaf = directTargets.has(job.role)
    if (state && !state.unitRoleVersion && ['baseline_audit', 'unit_router'].includes(job.role))
      throw located('GUIDANCE_ROLE_NOT_READY', { path: at, item: job.role, reason: 'This graph predates the unit role protocol.' })
    if (job.role === 'baseline_audit' && !job.taskId && !job.scopeId)
      throw located('GUIDANCE_ROLE_SCOPE_REQUIRED', { path: at, item: job.role, reason: 'Supply the leaf taskId or group scopeId whose baseline is being audited.' })
    if (leaf && !job.taskId || scopeTargets.has(job.role) && !job.scopeId)
      throw located('GUIDANCE_ROLE_SCOPE_REQUIRED', { path: at, item: job.role, reason: 'Supply the exact unitId required by this role.' })
    const target = job.taskId ?? job.scopeId
    if (target && !nodeOf(state, target)) throw located('GUIDANCE_TARGET_NOT_FOUND', { path: at, item: target, reason: 'This node does not belong to the current workflow.' })
    if (['unit', 'leaf'].includes(analysis.level) && target && !analysis.targets.includes(target))
      throw located('GUIDANCE_SCOPE_EXPANSION', { path: at, reason: 'A leaf-level direction cannot silently target another leaf or a whole group.' })
    if (analysis.level === 'group' && target) {
      let cursor = nodeOf(state, target), inside = false
      while (cursor) { if (analysis.targets.includes(cursor.id)) { inside = true; break } cursor = nodeOf(state, cursor.parent) }
      if (!inside) throw located('GUIDANCE_SCOPE_EXPANSION', { path: at, reason: 'This target is outside the groups identified by the user guidance.' })
    }
    const activation = guidanceActivation(runner, job)
    if (job.when === 'now' && i === 0 && !activation.ready) throw located('GUIDANCE_ROLE_NOT_READY', { path: at, item: job.role, reason: activation.reason })
  }
  return route
}

export class UserGuidanceCoordinator {
  constructor(orchestrator) { this.orchestrator = orchestrator; this.ctx = orchestrator.ctx; this.processing = new Map(); this.flushing = new Map() }
  records(agent) { return guidanceRecords(agent.session) }
  pending(agent) {
    const processing = this.processing.get(agent)
    let oldInputs
    if (this.orchestrator.record?.(agent)?.reason === 'USER_GUIDANCE_WAIT') {
      const rt = this.orchestrator.interaction?.entries.get(agent)?.runner?.workflow
      if (rt) oldInputs = new Map(rt.journal.q("SELECT data FROM flow_invocation WHERE hook='onUserInput' AND json_extract(data,'$.status') IN ('running','waiting')").all()
        .map(({data}) => { const row=JSON.parse(data);return [row.key,row.scope] }))
    }
    return this.records(agent).filter(row => !processing?.has(row.id) && (row.flowPending || oldInputs?.has(row.id) ||
      ['RECEIVED','CLASSIFIED','FACT_PENDING'].includes(row.phase))).map(row =>
        oldInputs?.has(row.id) ? {...row,flowScope:oldInputs.get(row.id)} : row)
  }
  actionable(agent) {
    const runner = this.orchestrator.interaction?.entries.get(agent)?.runner
    return this.pending(agent).some(row => {
      if (!row.flowPending || !runner?.workflow) return true
      const bound = runner.workflow.journal.get(digest([runner.workflowId,'onUserInput',row.flowScope,row.id]))
      return bound?.status !== 'waiting' || bound.waitKind !== 'event' || bound.wake?.step === bound.waitStep
    })
  }
  write(agent, row) {
    const value = JSON.parse(JSON.stringify({ ...row, updatedAt: new Date().toISOString() })); appendPluginRecord(agent.session, GUIDANCE_RECORD, value)
    const flush = (this.flushing.get(agent) ?? Promise.resolve()).then(async () => {
      if (!await this.ctx.sessions.flush(agent.session)) throw Object.assign(new Error('USER_GUIDANCE_NOT_DURABLE'), { code: 'USER_GUIDANCE_NOT_DURABLE' })
    }); flush.catch(() => {}); this.flushing.set(agent, flush); return value
  }
  enqueue(agent, message) {
    if (message.source?.kind !== 'user' || !message.id || !this.orchestrator.record(agent)?.afterPlanning) return false
    const lifecycle = this.orchestrator.record(agent)
    // /task-graph inserts its original user task after recording the mode.
    // Messages before initial planning begins belong to that original input.
    if (lifecycle.phase === 'PREPLANNING_QUEUED' && !lifecycle.plannerSessionId) return false
    const id = 'guidance_' + digest([agent.session.id, message.id]).slice(0, 40)
    if (this.records(agent).some(row => row.id === id)) return false
    this.write(agent, { version: 1, id, sessionId: agent.session.id, message: structuredClone(message), messageHash: digest(message),
      receivedWhileRunning: this.orchestrator.running.has(agent), priorLifecycle: { phase: lifecycle.phase, reason: lifecycle.reason ?? null, pauseKind: lifecycle.pauseKind ?? null, waitingInvocation: lifecycle.waitingInvocation ?? null },
      phase: 'RECEIVED', at: new Date().toISOString(), intakeRunId: 'revision_guidance_intake_' + randomUUID(), routerRunId: 'revision_guidance_router_' + randomUUID() })
    return true
  }
  summary(agent) {
    // Native tool outputs require lossless JSON. A newly received guidance has
    // no analysis/route/jobs yet; omit absent fields instead of returning undefined.
    return this.records(agent).map(({ id, phase, analysis, route, jobs, error }) =>
      Object.fromEntries(Object.entries({ id, phase, level: analysis?.level, summary: route?.summary, jobs, error })
        .filter(([, value]) => value !== undefined)))
  }
  input(agent, runner, row) {
    const state = runner.graph.read(), status = runner.status()
    const pending = state?.supervision?.hierarchy
    const baselineUnit = nodeOf(state, pending?.baselineUnitId ?? (pending?.stage === 'BASELINE_REVIEW' ? pending.scopeId : undefined))
    const factIndex = state?.graph.state.plan.hierarchy?.version === 2 ? state.contexts.bindings.flatMap(binding =>
      scopedCurrentFacts(state, [binding.taskId]).map(fact => ({ scopeId: binding.taskId, id: fact.id, key: fact.key, revision: fact.revision ?? 1, preview: fact.content.slice(0, 160) }))) : undefined
    return { protocol: 'user-guidance-v1', ...(factIndex ? { factIndex } : {}), originalUserGuidance: row.message, guidanceId: row.id,
      originalTask: runner.config.revision?.policy ?? null,
      originalUserTask: agent.session.deriveMessages().filter(message => message.role === 'user' && message.source?.kind === 'user'
        && !this.records(agent).some(row => row.message.id === message.id)),
      graph: state ? { revision: state.revision, checksum: state.checksum, nodes: state.graph.state.plan.nodes,
        edges: state.graph.state.plan.edges, active: state.graph.state.active, supervision: { phase: state.supervision?.phase, hierarchy: state.supervision?.hierarchy } } : null,
      lifecycle: this.orchestrator.record(agent)?.phase, currentActivity: runner.activity ?? null,
      legalNext: status.taskGraph?.legalNext ?? [],
      pendingJobs: this.records(agent).flatMap(row => row.jobs ?? []).filter(job => ['QUEUED', 'RUNNING'].includes(job.status)),
      roleContracts: guidanceRoles(runner).map(({id:role,label,effects,tools}) => ({ id:role,label,effects,strategy:tools.mode, activation: guidanceActivation(runner, { role,
        ...(role === 'unit_router' ? { taskId: pending?.routeTaskId ?? status.taskGraph?.legalNext[0]?.id } : {}),
        ...(role === 'baseline_audit' && baselineUnit ? (baselineUnit.kind === 'leaf' ? { taskId: baselineUnit.id } : { scopeId: baselineUnit.id }) : {}),
        ...(['executor', 'result_work', 'result_check', 'result_repair'].includes(role) ? { taskId: state?.graph.state.active?.nodeId } : {}), ...(scopeTargets.has(role) ? { scopeId: state?.supervision?.hierarchy?.scopeId ?? state?.graph.state.plan.nodes.find(row => row.id === state.graph.state.active?.nodeId)?.parent } : {}) }) })) }
  }
  async handle(agent, runner, signal) {
    const rows = this.pending(agent)
    if (!rows.length) return false
    if (runner.busy) throw Object.assign(new Error('GUIDANCE_REQUIRES_SERIAL_BOUNDARY'), { code: 'GUIDANCE_REQUIRES_SERIAL_BOUNDARY' })
    await this.flushing.get(agent)
    this.processing.set(agent, new Set(rows.map(row => row.id)))
    const lease = await acquireDirectLease(runner.config.directory)
    runner.busy = true
    let drained; runner.drained = new Promise(resolve => { drained = resolve })
    let pause = false, waiting
    try {
      for (let row of rows) {
        const dispatch=async()=>{
        if (row.phase === 'FACT_PENDING') {
          runner.graph.applyUserFact(row.route.fact, row.message, row.id)
          this.write(agent, { ...row, phase: 'APPLIED', jobs: [] }); await this.flushing.get(agent)
          runner.publish('user-fact-updated')
          return false
        }
        const input = row.input ?? this.input(agent, runner, row)
        if (!row.input) { row = this.write(agent, { ...row, input }); await this.flushing.get(agent) }
        if (!row.analysis) {
          await this.orchestrator.save(agent, { phase: 'GUIDANCE_INTAKE', reason: 'USER_GUIDANCE', pauseKind: null })
          const analysis = await directRevisionRole(runner, { role: 'guidance_intake', runId: row.intakeRunId, sourceAgent: agent, signal,
            messages: [{ role: 'system', content: GUIDANCE_INTAKE_PROMPT }, { role: 'user', content: JSON.stringify(input) }],
            validateOutput: true, validateResult: value => validateTargets(runner, guidanceAnalysisSchema.parse(value)) })
          row = this.write(agent, { ...row, phase: 'CLASSIFIED', analysis, input })
          await this.flushing.get(agent)
        }
        await this.orchestrator.save(agent, { phase: 'GUIDANCE_ROUTING', reason: 'USER_GUIDANCE', pauseKind: null })
        const route = await directRevisionRole(runner, { role: 'guidance_router', runId: row.routerRunId, sourceAgent: agent, signal,
          messages: [{ role: 'system', content: GUIDANCE_ROUTER_PROMPT }, { role: 'user', content: JSON.stringify({ ...row.input ?? input, analysis: row.analysis }) }],
          validateOutput: true, validateResult: value => {
            const route = validateGuidanceRoute(runner, row.analysis, value), pending = this.input(agent, runner, row).pendingJobs
            if (route.fact && !row.message.content.some(part => part.type === 'text' && part.text.includes(route.fact.content))) throw located('USER_FACT_ORIGINAL_REQUIRED', { path: '/fact/content', reason: 'Quote the replacement value from the real user message.' })
            if (new Set(route.supersedes).size !== route.supersedes.length || route.supersedes.some(id => !pending.some(job => job.id === id)))
              throw located('GUIDANCE_SUPERSESSION_INVALID', { path: '/supersedes', reason: 'Only exact, still-pending job IDs from this owner workflow may be superseded.' })
            return route
          } })
        for (const prior of this.records(agent)) if (prior.jobs?.some(job => route.supersedes.includes(job.id))) {
          const jobs = prior.jobs.map(job => route.supersedes.includes(job.id) ? { ...job, status: 'CANCELLED', supersededBy: row.id } : job)
          this.write(agent, { ...prior, jobs, phase: jobs.every(job => ['DONE', 'CANCELLED'].includes(job.status)) ? 'APPLIED' : prior.phase })
        }
        if (route.action === 'update_fact') {
          row = this.write(agent, { ...row, route, phase: 'FACT_PENDING' }); await this.flushing.get(agent)
          runner.graph.applyUserFact(route.fact, row.message, row.id)
          runner.publish('user-fact-updated')
        }
        row = this.write(agent, { ...row, phase: route.action === 'dispatch' ? 'ROUTED' : 'APPLIED', route,
          jobs: route.jobs.map((job, index) => ({ ...job, id: row.id + ':' + index, status: 'QUEUED' })) })
        await this.flushing.get(agent)
        runner.output?.publishText({ stage: 'guidance_router', step: 0 }, route.action === 'clarify' ? '引导待澄清' : route.action === 'pause' ? '按用户引导暂停' : '用户引导处理',
          route.summary, 'guidance-notice:' + row.id)
        return ['pause', 'clarify'].includes(route.action)
        }
        const graph=runner.graph.read()
        if(!runner.workflow || graph && graph.graph.state.plan.hierarchy?.version!==2){pause=(await dispatch())||pause;continue}
        const scope=row.flowScope ?? graph?.graph.state.plan.nodes.find(n=>n.parent===null)?.id ?? 'session'
        if (!row.flowPending) {
          row=this.write(agent,{...row,flowPending:true,flowScope:scope})
          await this.flushing.get(agent)
        }
        const activeScopeId=graph?.supervision?.hierarchy?.scopeId??graph?.graph.state.active?.nodeId??null
        const response=await runner.workflow.invoke('onUserInput',scope,row.id,{kind:'user',message:row.message,guidanceId:row.id,activeScopeId},{
          dispatchUser:async()=>{
            const invocation=runner.workflow.journal.get(digest([runner.workflowId,'onUserInput',scope,row.id]))
            row={...row,flowProfile:invocation.profile}
            return {hostResult:{pause:await dispatch()}}
          },
          reply:async (summary,request)=>{
            if(typeof summary!=='string'||!summary.trim())throw Error('GUIDANCE_REPLY_REQUIRED')
            const replies = { ...row.replies, [request]: summary }
            const jobs = row.jobs ?? []
            row = this.write(agent, { ...row, replies, phase: jobs.length ? row.phase : 'APPLIED',
              route: jobs.length ? row.route : {action:'reply',summary,jobs:[],supersedes:[]}, jobs })
            await this.flushing.get(agent)
            runner.output?.publishText({stage:'guidance_router',step:0},'用户引导处理',summary,'guidance-notice:'+request)
            return {value:row.id}
          },
          dispatch:async (jobs,request)=>{
            const analysis={level:'workflow',intent:'Apply the original user direction.',targets:[scope],conditions:[],changes:[],needsClarification:false}
            const route=validateGuidanceRoute(runner,analysis,{action:'dispatch',summary:analysis.intent,jobs})
            const added = route.jobs.map((job,i)=>({...job,id:request+':'+i,status:'QUEUED'}))
            const existing = row.jobs ?? []
            const merged = [...existing,...added.filter(job=>!existing.some(old=>old.id===job.id))]
            const invocation = runner.workflow.journal.get(digest([runner.workflowId,'onUserInput',scope,row.id]))
            row = this.write(agent,{...row,phase:'ROUTED',analysis,route:{...route,jobs:merged},jobs:merged,flowProfile:invocation.profile})

            await this.flushing.get(agent);return {value:row.id}
          }
        },signal)
        if (response.pending) { waiting ??= response.result; continue }
        const latest = this.records(agent).find(r=>r.id===row.id)
        this.write(agent,{...latest,flowPending:false,...(latest.phase==='RECEIVED'?{phase:'APPLIED',jobs:[]}:{})})
        await this.flushing.get(agent)
        pause=response.result?.pause||pause
      }
    } finally { runner.busy = false; drained(); this.processing.delete(agent); await lease.release() }
    return waiting ?? pause
  }
  firstJob(agent) {
    for (const row of this.records(agent).filter(r => !r.flowPending)) for (const job of row.jobs ?? []) if (['QUEUED', 'RUNNING'].includes(job.status)) return { row, job }
    return null
  }
  async runIndependentJobs(agent, runner) {
    for (const row of this.records(agent)) {
      if (row.flowPending) continue
      for (const job of row.jobs ?? []) {
        if (!['QUEUED','RUNNING'].includes(job.status)) continue
        if (job.role !== 'progress_reporter' && builtinRoleIds.has(job.role)) break
        const latest = this.records(agent).find(r => r.id === row.id)
        const result = await this.activate(agent,runner,{row:latest,job})
        if (!result?.done) break
      }
    }
  }
  observeRole(agent, runner, role, runId, input, value) {
    const candidates = this.records(agent).flatMap(row=>(row.jobs ?? []).filter(job=>job.status==='RUNNING' && job.runId===runId).map(job=>({row,job})))
    const next = candidates[0] ?? this.firstJob(agent)
    if (!next || next.job.role !== role || (next.job.runId && next.job.runId !== runId)) return
    if (next.job.baseRunId) return // The activator finishes this job after publishing its result.
    const taskId = input.task?.id ?? input.taskId ?? runner.graph.read()?.graph.state.active?.nodeId
    const globalInvestigation = role === 'scope_blockage' && input.protocol === 'global-blockage-v2'
    if (next.job.taskId && next.job.taskId !== taskId || next.job.scopeId && next.job.scopeId !== input.scopeId && !globalInvestigation) return
    this.completeJob(agent, next, { runId, resultHash: digest(value), roleReturned: true })
  }
  completeJob(agent, { row, job }, result) {
    const latest = this.records(agent).find(value => value.id === row.id)
    const current = latest?.jobs.find(value => value.id === job.id)
    if (!current || !['RUNNING','QUEUED'].includes(current.status) || (current.runId && current.runId !== result.runId)) return
    const jobs = latest.jobs.map(value => value.id === job.id ? { ...value, status: 'DONE', result } : value)
    this.write(agent, { ...latest, jobs, phase: jobs.every(value => ['DONE', 'CANCELLED'].includes(value.status)) ? 'APPLIED' : 'RUNNING' })
  }
  async activate(agent, runner, next = this.firstJob(agent)) {
    if (!next) return null
    const bound = next.row.flowProfile && runner.workflow?.journal.profile(next.row.flowProfile)
    const underProfile = fn => bound ? withRoleBinding(runner.roleDirectory,bound,fn) : fn()
    const activation = underProfile(() => guidanceActivation(runner, next.job))
    if (!activation.ready) return { ...next, ...activation }
    if (['registered_role', 'progress_reporter'].includes(activation.activate)) {
      if (runner.busy) throw Object.assign(Error('GUIDANCE_REQUIRES_SERIAL_BOUNDARY'), {code:'GUIDANCE_REQUIRES_SERIAL_BOUNDARY'})
      const {role,id} = next.job, scopeId = next.job.scopeId ?? next.job.taskId
      const baseRunId = next.job.baseRunId ?? next.job.runId ?? roleRunId(role,randomUUID())
      const control = new AbortController()
      const hostSignal = this.orchestrator.running?.get(agent)?.signal
      const signal = hostSignal ? AbortSignal.any([hostSignal,control.signal]) : control.signal
      let lease, drained
      runner.busy = true
      runner.drained = new Promise(resolve => { drained = resolve })
      runner.current = {sourceAgent:agent,dispose:async()=>control.abort(Error('DYNAMIC_CONTEXT_RUNNER_CLOSED'))}
      try {
        lease = await acquireDirectLease(runner.config.directory)
        signal.throwIfAborted()
        const selectRunId = async messages => {
          const runId = managedRoleRunId(runner, role, id, messages, baseRunId)
          const latest = this.records(agent).find(row => row.id === next.row.id)
          this.write(agent, { ...latest, phase:'RUNNING', jobs:latest.jobs.map(job =>
            job.id === id ? { ...job, status:'RUNNING', baseRunId, runId } : job) })
          await this.flushing.get(agent)
          return runId
        }
        const progress = activation.activate === 'progress_reporter'
        const result = await underProfile(async () => {
          if (progress) {
            await this.orchestrator.save(agent, { phase: 'PROGRESS_REPORT', reason: 'USER_GUIDANCE', pauseKind: null })
            return runProgressReport(runner, { selectRunId, sourceAgent:agent, signal })
          }
          const messages = [{role:'system',content:'Carry out the directed role request and return JSON.'},
            {role:'user',content:JSON.stringify({scopeId,input:{instruction:next.job.instruction,original:next.row.message.content}})}]
          const runId = await selectRunId(messages)
          const value = await directRevisionRole(runner,{role,runId,sourceAgent:agent,signal,validateOutput:true,
            messages,validateResult:result=>result})
          return {runId,resultHash:digest(value),roleReturned:true}
        })
        this.completeJob(agent,next,result)
        await this.flushing.get(agent)
        return { ...next, ...activation, done:true, restoreLifecycle: progress && !next.row.receivedWhileRunning &&
          next.row.route.jobs.every(job => job.role === 'progress_reporter') ? next.row.priorLifecycle : null }
      } finally {
        try { await lease?.release() } finally { runner.current=null; runner.busy=false; drained() }
      }
    }
    if (activation.activate && next.job.status !== 'RUNNING') {
      const lease = await acquireDirectLease(runner.config.directory)
      try {
        let state = runner.graph.read(); const before = state.supervision
        if (!guidanceActivation(runner, next.job).ready) return { ...next, ready: false, reason: 'Role preconditions changed before activation.' }
        if (activation.suspend) state = suspendForGuidance(runner, next.row, next.job)
        if (activation.activate === 'scope_update') runner.graph.updateSupervision(state,
          { phase: 'HIERARCHY', outcomes: before.outcomes, hierarchy: { scopeId: next.job.scopeId, stage: 'UPDATE', triggerRunId: next.row.routerRunId } })
        if (activation.activate === 'task_reporter') runner.graph.updateSupervision(state, { phase: 'HIERARCHY', outcomes: before.outcomes })
        if (activation.activate === 'plan_check' && before.phase !== 'CHECK_PLAN') runner.graph.updateSupervision(state, { phase: 'CHECK_PLAN', outcomes: before.outcomes })
        if (activation.activate === 'updater' && before.phase !== 'REVISE') {
          const last = before.outcomes.at(-1)
          runner.graph.updateSupervision(state, { phase: 'REVISE', outcomes: before.outcomes, signal: {
            revision: state.revision, contextVersion: state.contexts.version, attemptId: last.attemptId, runId: next.row.routerRunId } })
        }
      } finally { await lease.release() }
    }
    if (next.job.status !== 'RUNNING') this.write(agent, { ...next.row, phase: 'RUNNING', jobs: next.row.jobs.map(job => job.id === next.job.id ? { ...job, status: 'RUNNING' } : job) })
    await this.flushing.get(agent)
    return { ...next, ...activation }
  }
}
