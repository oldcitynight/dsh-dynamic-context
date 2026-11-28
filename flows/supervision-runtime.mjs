import presetText from '../policies/context-templates.json' with {type:'json'}
import { currentPlanningRecord, criteriaInstruction } from '../acceptance-protocol.mjs'
import { permissionAuthorityVariants, permissionConfigVariants } from '../permissions.mjs'
import { readStored } from '../workflow-io.mjs'
import { isToolReportTrace } from '../execution-report-tools.mjs'
import { acceptanceEnabled, acceptancePlan, acceptanceSnapshot, ACCEPTANCE_REVIEW } from '../acceptance-protocol.mjs'
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import { roleMessagesMatch, roleInputsMatch } from '../role-policy.mjs'
import { withUserGuidance, guidanceRecords } from '../guidance-state.mjs'
import { stageDecision } from '../workflow/stages.mjs'
import {isUnitFlow,resultBoundary} from '../workflow/boundaries.mjs'
import { advanceHierarchy } from '../hierarchy-runtime.mjs'
import { feedbackText, validationBoundary, located } from 'dsh-better-task-grapth/validation'
import { resultCheckSchema, reviewFeedback, REVIEW_FEEDBACK_INSTRUCTION } from '../review-feedback.mjs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setImmediate as yieldToLoop } from 'node:timers/promises'
import { z } from 'zod'
import { digest } from 'dsh-better-task-grapth/core'
import { artifactProof } from '../artifacts.mjs'
import { artifactFacts, revisionAuthority } from '../revision-host.mjs'
import { acquireDirectLease } from '../durable-store.mjs'
import { fail } from '../core.mjs'
import { dispositionSchema } from '../supervision-state.mjs'
import { semanticsFor } from '../supervision-semantics.mjs'
import { checkOutcome, binaryInstruction } from '../rule-protocol.mjs'
import { inspectExecutionReport, executionReportHistory, EXECUTION_REPORT_INSTRUCTION, LEGACY_DISPOSITION_INSTRUCTION, resultReviewInstruction, planReviewInstruction, parseExecutionDisposition } from '../report-evidence.mjs'
import { directRevisionRole, readRoleRecord, roleRecordValue, revisionRecoveryState, revisionSnapshot, runJointRevision, warmRevisionRecovery } from '../revision-runtime.mjs'

import { planReviewExamples, legacyResultReviewExamples } from '../format-examples.mjs'
import { matchesHistoricalAuthority } from '../authority.mjs'
import { priorScriptVariants } from '../workflow/script-recovery.mjs'
import { hostExecutionConfig } from '../role-configuration.mjs'

const resultCheck = resultCheckSchema
const planCheck = z.object({ verdict: z.enum(['CURRENT', 'REVIEW_REQUIRED']) }).strict()
const dispositionFeedback = error => feedbackText(error, { stage: 'result-program-check' })
const resultInstruction = presetText.resultInstruction
const planInstruction = presetText.planInstruction
const repairInstruction = presetText.repairInstruction

export function supervisionAuthority(runner, sourceAgent) {
  return digest({ config: hostExecutionConfig(runner.config), controller: sourceAgent ? revisionAuthority(runner.ctx, sourceAgent) : null })
}
export function assertAuthority(runner, expected, sourceAgent, signal) {
  signal.throwIfAborted()
  const current = sourceAgent ? revisionAuthority(runner.ctx, sourceAgent) : null
  const matches = controller => [hostExecutionConfig(runner.config), hostExecutionConfig(runner.config, true), ...priorScriptVariants(runner.config)].flatMap(config => permissionConfigVariants(config)).some(config =>
    permissionAuthorityVariants(controller).some(candidate => digest({ config, controller: candidate }) === expected))
  if (matches(current)) return
  if (!sourceAgent || !matchesHistoricalAuthority(sourceAgent.session, expected, current,
    controller => matches(controller) ? expected : digest({ config: runner.config, controller }))) fail('SUPERVISION_AUTHORITY_CHANGED')
}

const ready = control => ({ phase: 'READY', outcomes: control.outcomes })
const summary = (runner, state, status, details = {}) => ({ status, revision: state.revision,
  supervision: runner.supervisionStatus(state), semanticAcceptance: 'NOT_EVALUATED', goalReached: false, ...details })

function proof(runner, ref, signal) {
  return artifactProof(runner.graph.storageRoot, ref, signal, runner.graph.artifactOptions)
}
export function executionFacts(runner, report, signal, state = runner.graph.read()) {
  return collectExecutionFacts(runner, report, signal, acceptanceEnabled(state), new Set())
}

function collectExecutionFacts(runner, report, signal, scopedReceipts, seen) {
  const [ref] = report.evidence
  if (seen.has(ref.sha256)) fail('SUPERVISION_TRACE_CHAIN_CYCLE')
  seen.add(ref.sha256)
  const source = proof(runner, ref, signal)
  const trace = JSON.parse(readStored(source.path, 'utf8'))
  proof(runner, ref, signal)
  const last = trace.requests.at(-1)
  // A repaired declaration has its own signed result. The original trace still proves execution.
  let workerText = report.text
  if (report.repairRunId) {
    const repair = readRoleRecord(runner, report.repairRunId)
    if ((repair?.duty ?? repair?.role) !== 'result_repair' || repair.phase !== 'COMPLETE') fail('SUPERVISION_REPAIR_RECEIPT_INVALID')
    const raw = roleRecordValue(repair), declared = digest(dispositionSchema.parse(raw))
    if (declared !== digest(JSON.parse(report.text)) || (declared !== repair.resultHash && digest(raw) !== repair.resultHash))
      fail('SUPERVISION_REPAIR_RECEIPT_INVALID')
    const input = JSON.parse(repair.payload.messages[1].content)
    if (input.attemptId !== report.attemptId || input.contextVersion !== report.contextVersion
        || input.execution?.trace?.sha256 !== ref.sha256) fail('SUPERVISION_REPAIR_RECEIPT_INVALID')
    workerText = trace.structuredSubmission?.reportText
  }
  if (trace.assembly.task.id !== report.taskId || trace.assembly.task.attemptId !== report.attemptId
      || trace.assembly.contextVersion !== report.contextVersion || report.sessionId !== undefined && trace.sessionId !== report.sessionId
      || trace.status !== 'RESPONSE_RECEIVED' || last?.finish !== 'stop' && !isToolReportTrace(trace, workerText) || last?.status !== 'COMPLETE')
    fail('SUPERVISION_TERMINAL_TRACE_REQUIRED')
  const results = trace.events.filter(event => ['tool/result', 'tool/deferred'].includes(event.type))
  const resultIds = new Set(results.map(row => row.data.callId))
  if (trace.events.some(event => event.type === 'tool/call' && !resultIds.has(event.data.callId)))
    fail('SUPERVISION_TOOL_OUTCOME_UNKNOWN')
  const calls = new Map(trace.events.filter(event => event.type === 'tool/call').map(event => [event.data.callId, event.data]))
  const previous = trace.previousReport ? collectExecutionFacts(runner, trace.previousReport, signal, scopedReceipts, seen) : null
  if (previous && (trace.previousReport.taskId !== report.taskId || trace.previousReport.attemptId !== report.attemptId || trace.previousReport.contextVersion !== report.contextVersion)) fail('SUPERVISION_TRACE_CHAIN_SCOPE')
  return { ...(previous ? { precedingSegments: [...previous.precedingSegments ?? [], { trace: previous.trace, responseId: previous.responseId, localContext: previous.localContext }] } : {}), responseId: last.responseId, finish: last.finish, trace: ref,
    localContext: { contexts: trace.assembly.contexts, inheritedReports: trace.assembly.inheritedReports },
    tools: [...(previous?.tools ?? []), ...results.map(({ type, data }) => ({ callId: data.callId, name: data.name,
      arguments: calls.get(data.callId)?.arguments, content: data.content,
      outcome: type === 'tool/deferred' ? 'NOT_RUN' : data.isError ? 'FAILED' : 'RETURNED',
      ...(data.error?.info?.code ? { code: data.error.info.code } : {}),
      ...(scopedReceipts ? { receiptScope: ref.sha256 } : {}),
    }))],
  }
}
function leafRequest(runner, state, facts) {
  const { report } = state.supervision.pending
  const node = state.graph.state.plan.nodes.find(row => row.id === report.taskId)
  const binding = state.contexts.bindings.find(row => row.taskId === report.taskId)
  return { contract: runner.config.revision.policy, runtimeSemantics: semanticsFor(state.graph.state.plan),
    ...(binding.baseline ? { unitBaseline: binding.baseline, rootUnit: node.parent === null } : {}),
    task: { key: node.key, label: node.label, instruction: criteriaInstruction(state, binding), completion: binding.completion, tools: binding.tools },
    ...(acceptanceEnabled(state) ? { verificationPlan: acceptancePlan(state), acceptanceContext: acceptanceSnapshot(state, report, facts) } : {}),
    attemptId: report.attemptId, contextVersion: report.contextVersion, execution: facts }
}
export function inspectResult(runner, state, facts, signal, { synthetic = false } = {}) {
  const { report } = state.supervision.pending
  const parsed = parseExecutionDisposition(report.text)
  const result = dispositionSchema.parse(parsed.value)
  const binding = state.contexts.bindings.find(row => row.taskId === report.taskId)
  const { projectRoot, directory, direct } = runner.config
  const privateRoots = [directory, ...(direct.runtime?.privateReadRoots ?? [])]
  const declaredPaths = result.artifacts.map(ref => path.resolve(projectRoot, ref.ref))
  if (new Set(declaredPaths).size !== declaredPaths.length) fail('SUPERVISION_DUPLICATE_ARTIFACT', {path:'/artifacts',observed:declaredPaths})
  const detailed = synthetic ? Boolean(acceptanceEnabled(state) || result.executionReport) : runner.config.supervisionContext === 'reports'
  const inspected = detailed ? validationBoundary({ stage: 'result-program-check', path: '' }, () => inspectExecutionReport(runner, result, facts, signal, state)) : null
  if (inspected && parsed.envelope) inspected.programValidation.reportEnvelope = parsed.envelope
  const attached = !inspected && result.artifacts.length ? artifactFacts(projectRoot, result.artifacts, signal, privateRoots) : []
  const artifacts = inspected ? inspected.submission.artifacts : attached.map(fact => fact.source)
  if (new Set(artifacts.map(ref => ref.ref)).size !== artifacts.length) fail('SUPERVISION_DUPLICATE_ARTIFACT', { path: '/artifacts', reason: 'Each artifact file must be declared exactly once.', observed: artifacts.map(ref => ref.ref) })
  // A bare boolean authored by a script is itself a proposal. Claims about
  // executed checks and named failed calls still require their original receipts.
  if (!synthetic || result.outcome !== 'FAILED' || result.failedCallId !== undefined || result.executionReport?.tests?.some(t => t.status === 'FAIL'))
    checkOutcome(state.graph.state.plan.ruleVersion,result,facts)
  if (['PASS','COMPLETE'].includes(result.outcome) && binding.completion.kind === 'artifact'
      && !artifacts.some(ref => ref.ref === path.resolve(projectRoot, binding.completion.path))) fail('SUPERVISION_REQUIRED_ARTIFACT_MISSING', { path: '/artifacts', item: binding.completion.path, reason: 'COMPLETE requires the completion artifact fixed by this leaf.', expected: path.resolve(projectRoot, binding.completion.path), observed: artifacts.map(ref => ref.ref) })
  if (!state.graph.state.plan.ruleVersion && result.outcome === 'FAILED' && !facts.tools.some(row => row.callId === result.failedCallId && row.outcome === 'FAILED'))
    fail('SUPERVISION_FAILED_RECEIPT_REQUIRED', { path: '/failedCallId', item: result.failedCallId, reason: 'FAILED must cite an actual failed tool receipt from this attempt.', allowed: facts.tools.filter(row => row.outcome === 'FAILED').map(row => row.callId) })
  if (result.outcome !== 'FAILED' && result.failedCallId !== undefined) fail('SUPERVISION_UNEXPECTED_FAILURE_RECEIPT', { path: '/failedCallId', reason: 'failedCallId is only valid for the FAILED outcome.', observed: result.outcome })
  return inspected ?? { submission: { ...result, artifacts }, artifactContents: attached.map(({ source, text }) => ({ source, text })) }
}
function returned(runner, state, feedback, route = 'REPORT', requiresPlanReview = false) {
  const control = state.supervision
  const rework = acceptanceEnabled(state) && route !== 'REPORT'
  const next = runner.graph.updateSupervision(state, { phase: rework ? 'REWORK_RESULT' : 'REPAIR_RESULT', outcomes: control.outcomes, pending: control.pending, feedback,
    ...(rework ? { correction: { id: 'correction_' + randomUUID(), route, previousReport: control.pending.report } } : {}) })
  runner.publish('result-returned')
  return summary(runner, next, 'RESULT_RETURNED', { feedback,
    ...(state.unitRoleVersion && (route === 'PLAN' || requiresPlanReview) ? { paused: true, reason: 'WORKFLOW_PLAN_REVIEW_REQUIRED' } : {}) })
}

async function supervisedRole(runner, state, role, instruction, input, schema, signal) {
  if (role === 'result_repair') {
    const custom = await stageDecision(runner,state,'REPAIR_RESULT',role,instruction,input,v=>schema.parse(v),signal)
    if (custom) return custom
  }
  const control = state.supervision
  const previous = control.roleRunId && readRoleRecord(runner, control.roleRunId)
  let messages = withUserGuidance(runner, role, [{ role: 'system', content: instruction }, { role: 'user', content: JSON.stringify(input) }])
  // A normally paused role keeps its exact original prompt and completed read/
  // patch receipts across a local prompt update. Current authority, full input,
  // route and request hashes must still match; new roles use the new prompt.
  if (previous?.phase === 'PAUSED' && previous.role === role
      && roleInputsMatch(previous, messages)) messages = previous.payload.messages
  const knownStale = previous && ['COMPLETE', 'PAUSED'].includes(previous.phase) && !roleMessagesMatch(previous, messages)
  if (!control.roleRunId || knownStale || ['ABANDONED_UNVERIFIED', 'INVALID_RESPONSE'].includes(previous?.phase)) {
    await yieldToLoop()
    signal.throwIfAborted()
    state = runner.graph.updateSupervision(state, { ...control, roleRunId: 'revision_' + role + '_' + randomUUID() })
    await yieldToLoop()
    signal.throwIfAborted()
  }
  const runId = state.supervision.roleRunId
  const value = await directRevisionRole(runner, { runId, role, messages, signal, validateOutput: true, validateResult: value => schema.parse(value),
    ...(role === 'result_repair' && runner.config.supervisionContext === 'reports' ? { validateToolResult: value => { checkOutcome(state.graph.state.plan.ruleVersion, value, input.execution); return inspectExecutionReport(runner, value, input.execution, signal) } } : {}) })
  signal.throwIfAborted()
  if (runner.graph.read().checksum !== state.checksum) fail('SUPERVISION_STALE_BASE')
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const { roleRunId, ...pending } = state.supervision
    runner.graph.updateSupervision(state, { ...pending, ...(role === 'result_repair' ? { feedback: dispositionFeedback(parsed.error) } : {}) })
    fail('SUPERVISION_ROLE_RESPONSE_INVALID')
  }
  return { state, value: parsed.data, record: readRoleRecord(runner, runId) }
}

async function checkResult(runner, state, sourceAgent, signal, admittedFacts) {
  const { report, authorityHash } = state.supervision.pending
  assertAuthority(runner, authorityHash, sourceAgent, signal)
  const facts = admittedFacts ?? executionFacts(runner, report, signal, state)
  const snapshot = acceptanceEnabled(state) ? acceptanceSnapshot(state, report, facts) : null
  let inspected
  try { inspected = inspectResult(runner, state, facts, signal) }
  catch (error) {
    signal.throwIfAborted()
    const missingPlanEvidence = error.code === 'RULE_FAILED_EVIDENCE_REQUIRED' &&
      state.contexts.bindings.find(binding => binding.taskId === report.taskId)?.tools.length === 0
    return returned(runner, state, feedbackText(error, { stage: 'result-program-check' }), 'REPORT', missingPlanEvidence)
  }
  const result = inspected.submission
  const { execution, ...local } = leafRequest(runner, state, facts)
  const scoped = runner.config.supervisionContext === 'reports'
  const checkPrompt = (scoped ? resultReviewInstruction : resultInstruction) + '\n' + REVIEW_FEEDBACK_INSTRUCTION + (snapshot ? '\n' + ACCEPTANCE_REVIEW : '')
  const checked = await supervisedRole(runner, state, 'result_check', state.graph.state.plan.ruleVersion ? binaryInstruction(checkPrompt,'result_check') : checkPrompt,
    scoped ? { ...local, acceptanceContext: snapshot ?? facts.localContext, submission: result,
      programValidation: inspected.programValidation, acceptanceEvidence: inspected.acceptanceEvidence } : { ...local, execution, submission: result,
      programValidation: { verifiedArtifacts: result.artifacts, artifactContents: inspected.artifactContents,
        method: 'SHA-256 of current file bytes, checked by the host before this review and rechecked before commit.' } }, resultCheck, signal)
  assertAuthority(runner, authorityHash, sourceAgent, signal)
  if (checked.value.verdict === 'RETURN') return returned(runner, checked.state, reviewFeedback(checked.value, 'result_check'),
    checked.value.issues.some(row => row.correction === 'PLAN') ? 'PLAN' : checked.value.issues.some(row => row.correction === 'WORK') ? 'WORK' : 'REPORT')
  let verified
  try { verified = inspectResult(runner, checked.state, executionFacts(runner, report, signal, checked.state), signal) }
  catch (error) { if (!snapshot) throw error; signal.throwIfAborted(); return returned(runner, checked.state, feedbackText(error, { stage: 'result-before-commit' })) }
  if (digest(verified) !== digest(inspected) || snapshot && acceptanceSnapshot(runner.graph.read(), report, facts).snapshotHash !== snapshot.snapshotHash) {
    if (!snapshot) fail('SUPERVISION_RESULT_EVIDENCE_CHANGED')
    // Drop the old role ticket; a changed observation must receive a new review.
    const next = runner.graph.updateSupervision(checked.state, { phase: 'CHECK_RESULT', outcomes: checked.state.supervision.outcomes, pending: checked.state.supervision.pending })
    return summary(runner, next, 'RESULT_RECHECK_REQUIRED', { reason: 'Acceptance evidence changed before commit; no report hash was replaced.' })
  }
  const active = checked.state.graph.state.active
  runner.graph.adoptCheckpoint({ expectedRevision: checked.state.revision, attemptId: active.attemptId, owner: active.owner })
  runner.graph.finishSupervised({ state: checked.state, result, check: {
    runId: checked.record.runId, requestHash: checked.record.requestHash, resultHash: checked.record.resultHash, submissionHash: digest(report),
    ...(snapshot ? { acceptanceSnapshotHash: snapshot.snapshotHash } : {}),
  } })
  runner.publish('result-committed')
  return null
}

function acceptedFact(runner, state, signal) {
  if (runner.config.supervisionContext === 'reports') {
    state.supervision.outcomes.forEach(outcome => outcome.evidence.forEach(ref => proof(runner, ref, signal)))
    return executionReportHistory(state).at(-1)
  }
  const outcome = state.supervision.outcomes.at(-1)
  outcome.evidence.forEach(ref => proof(runner, ref, signal))
  const task = state.graph.state.plan.nodes.find(node => node.id === outcome.taskId).key
  const { projectRoot, directory, direct } = runner.config
  const privateRoots = [directory, ...(direct.runtime?.privateReadRoots ?? [])]
  const execution = outcome.check ? executionFacts(runner, outcome, signal, state) : 'TRUSTED_RECONCILIATION'
  // The full snapshot already contains this version's context nodes and reports.
  if (outcome.check) delete execution.localContext
  const attached = outcome.result.artifacts.map(ref => {
    try {
      const [fact] = artifactFacts(projectRoot, [ref], signal, privateRoots)
      return { source: fact.source, text: fact.text, valid: true }
    } catch (error) {
      signal.throwIfAborted()
      return { source: ref, valid: false, error: error.code ?? 'ARTIFACT_UNAVAILABLE' }
    }
  })
  return { task, attemptId: outcome.attemptId, revision: outcome.revision, contextVersion: outcome.contextVersion,
    result: outcome.result, evidence: outcome.evidence, attached,
    execution,
    qualification: 'ACCEPTED_DISPOSITION_NOT_GOAL_ACCEPTANCE' }
}

async function checkPlan(runner, state, sourceAgent, signal) {
  const entry = state.supervision.outcomes.at(-1)
  assertAuthority(runner, entry.authorityHash, sourceAgent, signal)
  const latest = acceptedFact(runner, state, signal)
  const snapshot = revisionSnapshot(runner)
  // The per-call ticket is excluded from the input identity used to resume this role.
  delete snapshot.checksum
  const checked = await supervisedRole(runner, state, 'plan_check', runner.config.supervisionContext === 'reports' ? planReviewInstruction : planInstruction,
    { contract: runner.config.revision.policy, snapshot, latest }, planCheck, signal)
  assertAuthority(runner, entry.authorityHash, sourceAgent, signal)
  if (digest(acceptedFact(runner, checked.state, signal)) !== digest(latest)) fail('SUPERVISION_PLAN_EVIDENCE_CHANGED')
  const control = checked.state.supervision
  if (checked.value.verdict === 'CURRENT') {
    const next = runner.graph.updateSupervision(checked.state, ready(control))
    runner.publish('plan-checked')
    return summary(runner, next, 'RESULT_COMMITTED', { outcome: entry.result.outcome, plan: 'CURRENT' })
  }
  runner.graph.updateSupervision(checked.state, { phase: 'REVISE', outcomes: control.outcomes, signal: {
    revision: checked.state.revision, contextVersion: checked.state.contexts.version,
    attemptId: entry.attemptId, runId: checked.record.runId,
  } })
  runner.publish('plan-review-requested')
  return null
}

async function reviseFromSignal(runner, state, sourceAgent, signal) {
  const entry = state.supervision.outcomes.at(-1)
  assertAuthority(runner, entry.authorityHash, sourceAgent, signal)
  const receipt = readRoleRecord(runner, state.supervision.signal.runId)
  if (receipt?.phase !== 'COMPLETE') fail('SUPERVISION_REVISION_SIGNAL_REQUIRED')
  if (receipt.role === 'guidance_router') {
    const guidance = guidanceRecords(sourceAgent.session).find(row => row.routerRunId === receipt.runId)
    if (!guidance || digest(guidance.route) !== receipt.resultHash || guidance.route.action !== 'dispatch'
        || !guidance.jobs.some(job => job.role === 'updater' && job.status === 'RUNNING')
        || state.supervision.signal.revision !== state.revision || state.supervision.signal.contextVersion !== state.contexts.version
        || state.supervision.signal.attemptId !== entry.attemptId) fail('SUPERVISION_REVISION_SIGNAL_REQUIRED')
  } else {
    if (receipt.role !== 'plan_check') fail('SUPERVISION_REVISION_SIGNAL_REQUIRED')
    const verdict = planCheck.parse(roleRecordValue(receipt))
    const input = JSON.parse(receipt.payload.messages[1].content)
    if (verdict.verdict !== 'REVIEW_REQUIRED' || digest(verdict) !== receipt.resultHash
        || input.snapshot.revision !== state.revision || input.latest.attemptId !== entry.attemptId
        || input.latest.contextVersion !== entry.contextVersion) fail('SUPERVISION_REVISION_SIGNAL_REQUIRED')
  }
  const latest = acceptedFact(runner, state, signal)
  const prior = state.supervision.revisionFeedback
  let feedback
  if (prior) {
    const updater = readRoleRecord(runner, prior.updaterRunId)
    const reviewer = prior.reviewerRunId && readRoleRecord(runner, prior.reviewerRunId)
    if (digest(updater) !== prior.updaterHash || reviewer && digest(reviewer) !== prior.reviewerHash)
      fail('SUPERVISION_REVISION_FEEDBACK_CHANGED')
    if (JSON.parse(updater.payload.messages[1].content).snapshot.revision !== state.revision)
      fail('SUPERVISION_REVISION_FEEDBACK_STALE')
    feedback = { stage: prior.stage, proposalText: updater.submittedReport ? JSON.stringify(updater.submittedReport) : updater.response.text,
      ...(reviewer ? { review: roleRecordValue(reviewer) } : { programError: prior.programError }),
      qualification: 'Previous rejected candidate and review are evidence to reconsider under the current fixed contract, not additional authority.' }
  }
  const result = await runJointRevision(runner, {
    expectedRevision: state.revision, feedback, sourceAgent, signal,
    reason: '独立核对当前双图是否仍适用。复核信号不提供理由或修改方向，以已提交执行事实和固定合同判断。',
    facts: [{ id: 'fact_0', text: JSON.stringify(latest) }, ...(runner.config.supervisionContext === 'reports'
      ? [...executionReportHistory(state).slice(0, -1).map((report, index) => ({ id: `report_${index}`, text: JSON.stringify(report) })),
        { id: 'planning', text: JSON.stringify(currentPlanningRecord(state)) }, { id: 'contract', text: JSON.stringify(runner.config.revision.policy) }] : [])],
    verifyFacts: () => {
      assertAuthority(runner, entry.authorityHash, sourceAgent, signal)
      if (runner.graph.read().checksum !== state.checksum) fail('SUPERVISION_STALE_BASE')
      if (digest(acceptedFact(runner, state, signal)) !== digest(latest)) fail('SUPERVISION_PLAN_EVIDENCE_CHANGED')
    },
  })
  let next = runner.graph.read()
  if (result.status === 'REJECT') {
    const updaterRunId = result.roles.find(row => row.role === 'updater').runId
    const reviewerRunId = result.roles.find(row => row.role === 'reviewer')?.runId
    next = runner.graph.updateSupervision(next, { ...next.supervision,
      feedback: result.verdict ? reviewFeedback(result.verdict, 'reviewer') : result.error,
      revisionFeedback: { stage: reviewerRunId ? 'AUDIT' : 'PROGRAM', updaterRunId,
        updaterHash: digest(readRoleRecord(runner, updaterRunId)),
        ...(reviewerRunId ? { reviewerRunId, reviewerHash: digest(readRoleRecord(runner, reviewerRunId)) } : { programError: result.error }),
      } })
  } else if (result.status !== 'COMMITTED') next = runner.graph.updateSupervision(next, { ...ready(next.supervision),
    ...(result.status === 'ESCALATE' ? { rootReferral: { runId: result.roles.find(row => row.role === 'updater').runId, reason: result.proposal.reason } } : {}) })
  runner.publish('plan-checked')
  return summary(runner, next, 'RESULT_COMMITTED', { outcome: entry.result.outcome, plan: result.status })
}

async function advance(runner, sourceAgent, signal, options) {
  try { return await advanceSteps(runner,sourceAgent,signal,options) }
  catch (error) { if (error.code === 'FLOW_YIELD') return error.result; throw error }
}
async function advanceSteps(runner, sourceAgent, signal, { initialState, admitted } = {}) {
  if (revisionRecoveryState(runner).length && !runner.workflowControl?.recoverModel) fail('REVISION_UNKNOWN_ROLE_REQUIRES_RECONCILIATION')
  let state = initialState ?? runner.graph.read()
  if (isUnitFlow(runner, state) && runner.workflow.detachedBoundary(state)) {
    const pending = await runner.workflow.finishBoundaries(state, signal)
    if (pending) return pending
    state = runner.graph.read()
    if (state.supervision.phase === 'READY') return summary(runner, state, 'RESULT_COMMITTED')
  }
  if (state.supervision.phase === 'REWORK_RESULT') return summary(runner, state, 'RESULT_WORK_REQUIRED')
  if (state.supervision.phase === 'REPAIR_RESULT') {
    const { report, authorityHash } = state.supervision.pending
    assertAuthority(runner, authorityHash, sourceAgent, signal)
    const repairPrompt = repairInstruction + '\n\n' + (runner.config.supervisionContext === 'reports' ? EXECUTION_REPORT_INSTRUCTION : LEGACY_DISPOSITION_INSTRUCTION)
    const repaired = await supervisedRole(runner, state, 'result_repair', state.graph.state.plan.ruleVersion ? binaryInstruction(repairPrompt) : repairPrompt,
      { ...leafRequest(runner, state, executionFacts(runner, report, signal, state)), previousSubmission: report.text, feedback: state.supervision.feedback },
      dispositionSchema, signal)
    assertAuthority(runner, authorityHash, sourceAgent, signal)
    state = runner.graph.updateSupervision(repaired.state, { phase: 'CHECK_RESULT', outcomes: state.supervision.outcomes,
      pending: { authorityHash, report: { ...report, text: JSON.stringify(repaired.value), repairRunId: repaired.record.runId } } })
  }
  if (state.supervision.phase === 'CHECK_RESULT') {
    const review=()=>checkResult(runner, state, sourceAgent, signal, admitted?.checksum === state.checksum ? admitted.facts : undefined)
    const result=isUnitFlow(runner,state)?await resultBoundary(runner,state,sourceAgent,signal,review):await review()
    if (result) return result
    state = runner.graph.read()
  }
  if (state.supervision.phase === 'HIERARCHY') {
    const authority = state.supervision.hierarchy?.routeAuthority ?? state.supervision.outcomes.at(-1)?.authorityHash
    return advanceHierarchy(runner, signal, () => { if (authority) assertAuthority(runner, authority, sourceAgent, signal) })
  }
  if (state.supervision.phase === 'CHECK_PLAN') {
    const result = await checkPlan(runner, state, sourceAgent, signal)
    if (result) return result
    state = runner.graph.read()
  }
  if (state.supervision.phase === 'REVISE') return reviseFromSignal(runner, state, sourceAgent, signal)
  fail('SUPERVISION_NO_PENDING_CHECK')
}

/** The active worker is closed and its terminal trace is durable before queuing a result. */
export async function superviseResult(runner, { report, authorityHash, sourceAgent, signal }) {
  const state = runner.graph.read()
  const facts = executionFacts(runner, report, signal, state)
  const queued = runner.graph.updateSupervision(state, { phase: 'CHECK_RESULT', outcomes: state.supervision.outcomes,
    pending: { report, authorityHash } })
  runner.publish('result-submitted')
  return advance(runner, sourceAgent, signal, { admitted: { checksum: queued.checksum, facts } })
}

export async function continueSupervision(runner, { expectedRevision, checkpointChecksum, sourceAgent, signal = new AbortController().signal } = {}, initialState) {
  if (!runner.config.supervision || runner.closed || runner.busy) fail('SUPERVISION_UNAVAILABLE_OR_BUSY')
  const before = initialState === undefined ? runner.graph.read() : initialState
  if (before?.supervision.phase === 'REWORK_RESULT' && !runner.workflow?.detachedBoundary(before)) {
    if (before.revision !== expectedRevision || before.checksum !== checkpointChecksum) fail('SUPERVISION_STALE_BASE')
    const continuation = runner.checkpointStatus(before)
    if (continuation?.phase === 'UNAVAILABLE' && fs.existsSync(runner.activeRunDirectory(before))) fail('DIRECT_CORRECTION_CHECKPOINT_UNAVAILABLE')
    if (continuation?.phase !== 'UNAVAILABLE' && continuation?.phase !== 'NO_CHECKPOINT' && !continuation.resumablePhase && !runner.workflowControl?.recoverModel) fail('DIRECT_CORRECTION_REQUIRES_RECOVERY')
    return runner.execute({ expectedRevision, sourceAgent, signal, correction: true,
      resume: Boolean(continuation?.checksum), checkpointChecksum: continuation?.checksum, recover: Boolean(runner.workflowControl?.recoverModel), correctionChecksum: checkpointChecksum })
  }
  signal.throwIfAborted()
  const control = new AbortController()
  const abort = () => control.abort(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  let lease, drained
  runner.busy = true
  runner.drained = new Promise(resolve => { drained = resolve })
  runner.current = { sourceAgent, dispose: async () => control.abort(new Error('DYNAMIC_CONTEXT_RUNNER_CLOSED')) }
  try {
    lease = await acquireDirectLease(runner.config.directory)
    await warmRevisionRecovery(runner, control.signal)
    const state = runner.graph.read()
    if (!state || state.revision !== expectedRevision || state.checksum !== checkpointChecksum) fail('SUPERVISION_STALE_BASE')
    return await advance(runner, sourceAgent, control.signal, { initialState: state })
  } finally {
    signal.removeEventListener('abort', abort)
    await lease?.release()
    runner.current = null
    runner.busy = false
    drained()
  }
}

export {advance as advanceUnderLease}
