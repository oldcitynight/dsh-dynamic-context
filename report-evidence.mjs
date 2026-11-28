import presetText from './policies/context-templates.json' with {type:'json'}
import { inspectDelivery } from './delivery-evidence.mjs'
import { bindReceipt } from './receipt-selection.mjs'
import { acceptanceEnabled, acceptancePlan, requireCoverage } from './acceptance-protocol.mjs'
// SPDX-License-Identifier: GPL-3.0-only
import fs from 'node:fs'
import { parseModelJSON, located, validationBoundary, diagnostic } from 'dsh-better-task-grapth/validation'
import path from 'node:path'
import { digest } from 'dsh-better-task-grapth/core'
import { realProjectPath } from './artifacts.mjs'
import { artifactMetadata } from './revision-host.mjs'
import { executionReportSchema } from './supervision-state.mjs'
import { dispositionExamples, planReviewExamples, resultReviewExamples } from './format-examples.mjs'
import { fail } from './core.mjs'
import { snapshotDirectory, directoryDifference } from './directory-evidence.mjs'

export const REPORT_PROTOCOL = 'report-scoped-v1'
export const EXECUTION_REPORT_INSTRUCTION = presetText.EXECUTION_REPORT_INSTRUCTION

export const LEGACY_DISPOSITION_INSTRUCTION = presetText.LEGACY_DISPOSITION_INSTRUCTION

/** Preserve the original trace; only remove one unambiguous JSON presentation envelope. */
export function parseExecutionDisposition(text) {
  const finish = (value, envelope) => {
    if (value?.disposition && typeof value.disposition === 'object' && !Array.isArray(value.disposition)
        && Object.keys(value).every(key => ['disposition', 'executionReport'].includes(key))
        && Object.keys(value.disposition).every(key => ['outcome', 'summary', 'artifacts', 'failedCallId', 'executionReport'].includes(key))
        && !(Object.hasOwn(value, 'executionReport') && Object.hasOwn(value.disposition, 'executionReport'))) {
      return { value: { ...value.disposition, ...(Object.hasOwn(value, 'executionReport') ? { executionReport: value.executionReport } : {}) },
        envelope: { ...envelope, originalSha256: digest(text), structuralNormalization: 'unwrapped-disposition-object',
          qualification: 'Lossless shape normalization only; no value was inferred, corrected, dropped or authorized. Original bytes remain in the trace.' } }
    }
    return { value, ...(envelope ? { envelope } : {}) }
  }
  const parsed = parseModelJSON(text, { envelope: true })
  if (!parsed.repairs.length) return finish(parsed.value)
  const fenced = parsed.repairs.some(row => row.kind === 'single_json_envelope')
  return finish(parsed.value, { normalization: fenced ? 'single-json-code-fence' : 'unambiguous-json-syntax', originalSha256: digest(text),
    jsonSha256: digest(parsed.normalized), ...parsed.presentation, repairs: parsed.repairs, originalPresentation: text,
    qualification: 'Syntax-only normalization; no value inferred. Original presentation retained as evidence, never authority.' })
}
const reportFailure = (code, detail) => { throw located(code, detail) }

export const resultReviewInstruction = presetText.resultReviewInstruction
export const planReviewInstruction = presetText.planReviewInstruction

const inside = (root, file) => { const relative = path.relative(root, file); return relative === '' || relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative) }
const receiptText = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(block => typeof block?.text === 'string' ? block.text : JSON.stringify(block)).join('\n') : JSON.stringify(content)
const unique = values => new Set(values).size === values.length

export function inspectExecutionReport(runner, result, facts, signal, validatedState) {
  const report = validationBoundary({ path: '/executionReport' }, () => executionReportSchema.parse(result.executionReport))
  if (['PASS','COMPLETE'].includes(result.outcome) && !report.results.length) reportFailure('SUPERVISION_RESULT_COVERAGE_REQUIRED', { path: '/executionReport/results', reason: 'COMPLETE requires at least one concrete result tied to a leaf criterion.' })
  if (!unique(report.tests.map(test => test.id))) reportFailure('SUPERVISION_DUPLICATE_TEST_ID', { path: '/executionReport/tests', reason: 'Test IDs must be unique.', duplicates: report.tests.map(t => t.id).filter((id, i, ids) => ids.indexOf(id) !== i) })
  const { projectRoot, directory, direct } = runner.config
  const forbidden = [directory, ...(direct.runtime?.privateReadRoots ?? [])]
  const allRefs = [...result.artifacts], directoryChecks = []
  const refFields = result.artifacts.map((_ref, index) => `/artifacts/${index}`)
  const directoryPaths = report.directories.map(row => path.resolve(projectRoot, row.path))
  if (!unique(directoryPaths)) reportFailure('SUPERVISION_DUPLICATE_DIRECTORY', { path: '/executionReport/directories', reason: 'The same resolved directory was declared more than once.', duplicates: directoryPaths.filter((p, i) => directoryPaths.indexOf(p) !== i).map(p => path.relative(projectRoot, p)) })
  for (const [index, row] of report.directories.entries()) {
    const field = '/executionReport/directories/' + index
    signal.throwIfAborted()
    if (row.hashScheme) {
      let snapshot
      try { snapshot = snapshotDirectory(runner.config, row.path, signal) }
      catch (error) {
        if (signal.aborted) throw error
        const detail = diagnostic(error)
        error.diagnostic = { ...detail, issues: detail.issues.map(issue => ({ ...issue, path: field + '/path' })) }
        throw error
      }
      if (snapshot.sha256 !== row.sha256) reportFailure('SUPERVISION_DIRECTORY_HASH_MISMATCH', { path: field + '/sha256', item: row.path,
        reason: 'The current directory does not match the submitted host snapshot. Membership, contents or permission bits changed.',
        expected: row.sha256, observed: snapshot.sha256, ...directoryDifference(runner.config, snapshot, row.sha256),
        repair: 'Inspect the listed differences against the intended deliverable. Restore the intended content or obtain a new snapshot only after verifying the change; do not replace the hash just to bypass a rejection.' })
      allRefs.push(...snapshot.files.map(file => ({ kind: 'artifact', ref: file.path, sha256: file.sha256 })))
      refFields.push(...snapshot.files.map(() => field))
      directoryChecks.push({ path: path.resolve(projectRoot, snapshot.path), hashScheme: snapshot.hashScheme, sha256: snapshot.sha256,
        files: snapshot.files.length, subdirectories: snapshot.subdirectories.length, completeMembershipVerified: true })
      continue
    }
    const root = validationBoundary({ path: field + '/path', item: row.path }, () => realProjectPath(projectRoot, path.resolve(projectRoot, row.path), { directory: true }))
    if (forbidden.some(folder => inside(folder, root))) reportFailure('SUPERVISION_PRIVATE_DIRECTORY_DENIED', { path: field + '/path', item: row.path, reason: 'The selected subtree contains a protected directory; it cannot be submitted as a deliverable.' })
    const paths = [], subdirectories = []
    const walk = folder => {
      signal.throwIfAborted()
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name)
        if (forbidden.some(privateRoot => inside(privateRoot, file)) || ['.git', '.dsh', '.agents', 'credentials', 'secrets'].includes(entry.name.toLowerCase())) reportFailure('SUPERVISION_PRIVATE_DIRECTORY_DENIED', { path: field + '/path', item: path.relative(projectRoot, file), reason: 'The selected subtree contains this protected entry; choose the authorized deliverable subtree.' })
        if (entry.isDirectory()) { subdirectories.push(file); walk(file) }
        else if (entry.isFile()) paths.push(file)
        else reportFailure('SUPERVISION_NONREGULAR_DELIVERABLE', { path: field + '/path', item: path.relative(projectRoot, file), reason: 'The subtree contains a symbolic link or another non-regular entry.' })
      }
    }
    walk(root)
    const declared = row.files.map(file => path.resolve(projectRoot, file.path))
    const declaredDirectories = row.subdirectories.map(file => path.resolve(projectRoot, file))
    if (!unique(declared) || declared.some(file => !inside(root, file))
      || !unique(declaredDirectories) || JSON.stringify([...declaredDirectories].sort()) !== JSON.stringify(subdirectories.sort())
      || JSON.stringify([...declared].sort()) !== JSON.stringify(paths.sort())) reportFailure('SUPERVISION_DIRECTORY_MANIFEST_MISMATCH', { path: field, item: row.path, reason: 'Each row must enumerate its full recursive subtree; separate child rows do not supply parent membership.', missingFiles: paths.filter(p => !declared.includes(p)).map(p => path.relative(projectRoot, p)), extraFiles: declared.filter(p => !paths.includes(p)).map(p => path.relative(projectRoot, p)), missingDirectories: subdirectories.filter(p => !declaredDirectories.includes(p)).map(p => path.relative(projectRoot, p)), extraDirectories: declaredDirectories.filter(p => !subdirectories.includes(p)).map(p => path.relative(projectRoot, p)), duplicateFiles: declared.filter((p, i) => declared.indexOf(p) !== i).map(p => path.relative(projectRoot, p)), duplicateDirectories: declaredDirectories.filter((p, i) => declaredDirectories.indexOf(p) !== i).map(p => path.relative(projectRoot, p)), repair: 'Populate this row from existing descendant declarations, preserving their hashes; or restructure non-overlapping roots without dropping delivered files. Do not rerun work or invent evidence.' })
    allRefs.push(...row.files.map(file => ({ kind: 'artifact', ref: file.path, sha256: file.sha256 })))
    refFields.push(...row.files.map((_file, index) => field + '/files/' + index))
    directoryChecks.push({ path: root, paths: [...declared].sort(), subdirectories: [...declaredDirectories].sort(), completeMembershipVerified: true })
  }
  const references = new Map(), referenceFields = new Map()
  for (const [index, ref] of allRefs.entries()) {
    const absolute = path.resolve(projectRoot, ref.ref), prior = references.get(absolute)
    if (prior && prior.sha256 !== ref.sha256) reportFailure('SUPERVISION_CONFLICTING_ARTIFACT_HASH', { path: refFields[index] + '/sha256', item: ref.ref, reason: 'Two declarations assign different SHA-256 values to the same file.', previousPath: referenceFields.get(absolute) + '/sha256', declaredHashes: [prior.sha256, ref.sha256] })
    references.set(absolute, { ...ref, ref: absolute })
    referenceFields.set(absolute, refFields[index])
  }
  const metadata = [...references.values()].flatMap(ref => {
    try { return artifactMetadata(projectRoot, [ref], signal, forbidden) }
    catch (error) {
      if (signal.aborted) throw error
      const detail = diagnostic(error)
      error.diagnostic = { ...detail, issues: detail.issues.map(issue => ({ ...issue, item: ref.ref,
        path: referenceFields.get(ref.ref) + (issue.path || (referenceFields.get(ref.ref).startsWith('/artifacts/') ? '/ref' : '/path')) })) }
      throw error
    }
  })
  const validPaths = new Set([...references.keys(), ...directoryPaths]), testIds = new Set(report.tests.map(test => test.id))
  for (const [index, row] of report.results.entries()) {
    const unknownArtifacts = row.artifactRefs.filter(ref => !validPaths.has(path.resolve(projectRoot, ref))), unknownTests = row.testIds.filter(id => !testIds.has(id))
    if (unknownArtifacts.length || unknownTests.length) reportFailure('SUPERVISION_UNKNOWN_RESULT_EVIDENCE', {
      path: `/executionReport/results/${index}`, field: `executionReport.results[${index}]`, reason: 'Result references must point to declared artifact paths and test IDs.', unknownArtifacts, unknownTests, declaredArtifactPaths: [...validPaths], declaredTestIds: [...testIds],
      repair: 'Correct only these references. Describe input-only sources in result/workHistory; do not invent their hashes. Preserve valid report fields and do not rerun work.' })
  }
  const receipts = report.tests.map((test, index) => {
    if (test.status === 'NOT_RUN') {
      if (test.callId !== undefined || test.quote !== undefined || test.evidence !== undefined) reportFailure('SUPERVISION_NOT_RUN_HAS_RECEIPT', { path: `/executionReport/tests/${index}`, item: test.id, reason: 'NOT_RUN must omit callId and quote; it cannot claim an execution receipt.' })
      return { testId: test.id, status: 'NOT_RUN' }
    }
    const binding = test.evidence ? bindReceipt(test.evidence, facts, `/executionReport/tests/${index}/evidence`) : null
    if (binding) {
      if (test.callId !== undefined && test.callId !== binding.callId || test.quote !== undefined && test.quote !== binding.quote) reportFailure('RECEIPT_BINDING_CONFLICT', { path: `/executionReport/tests/${index}`, reason: 'Remove manually copied callId/quote when using an evidence binding, or keep them exactly consistent.' })
      test.callId = binding.callId; test.quote = binding.quote
    }
    const matches = facts.tools.filter(call => call.callId === test.callId && (!binding || call.receiptScope === binding.receiptScope))
    if (matches.length > 1) reportFailure('RECEIPT_BINDING_AMBIGUOUS', { path: `/executionReport/tests/${index}/callId`, reason: 'This callId occurs in multiple execution segments. Select the source by immutable receipt ID.' })
    const call = matches[0]
    if (!call || call.outcome === 'NOT_RUN' || !test.quote) reportFailure('SUPERVISION_TEST_RECEIPT_REQUIRED', { path: `/executionReport/tests/${index}`, reason: 'The test must cite an existing executed tool receipt and an exact output quote.', testId: test.id, callId: test.callId,
      availableCallIds: facts.tools.filter(row => row.outcome !== 'NOT_RUN').map(row => row.callId), repair: 'Use an existing actual receipt, or mark an unrun check NOT_RUN without callId/quote.' })
    if (test.status === 'PASS' && call.outcome === 'FAILED' && call.ordinal !== undefined)
      reportFailure('SUPERVISION_TEST_RECEIPT_FAILED', { path: `/executionReport/tests/${index}`, reason: 'A failed managed tool call cannot attest a passing test.' })
    const content = receiptText(call.content), start = content.indexOf(test.quote)
    if (start < 0) reportFailure('SUPERVISION_TEST_QUOTE_NOT_FOUND', { path: `/executionReport/tests/${index}/quote`, reason: 'The declared quote is not a verbatim substring of the cited recorded output.', testId: test.id, callId: test.callId, quote: test.quote,
      repair: 'Copy a verbatim substring of this recorded output body; omit host metadata and do not synthesize a result.' })
    return { testId: test.id, callId: call.callId, tool: call.name,
      ...(call.name === 'bash' ? { command: call.arguments?.command } : {}), outcome: call.outcome,
      keyOutput: test.quote, sourceSha256: digest(content), start: binding?.start ?? start, end: binding?.end ?? start + test.quote.length,
      qualification: 'Exact excerpt from a recorded receipt, not proof that omitted output has no counterexample.' }
  })
  const state = validatedState ?? runner.graph?.read?.(), enabled = acceptanceEnabled(state)
  const verification = enabled ? requireCoverage(report.verification ?? [], acceptancePlan(state), report.tests) : null
  if (enabled && ['PASS','COMPLETE'].includes(result.outcome)) {
    let terminal = state.graph.state.plan.nodes.find(node => node.parent === null)
    while (terminal?.kind === 'container') terminal = state.graph.state.plan.nodes.find(node => node.id === terminal.terminal)
    if (terminal?.id === state.supervision.pending?.report.taskId) {
      const missing = acceptancePlan(state).requirements.filter(row => !verification.covered.includes(row.id))
      if (missing.length) reportFailure('ACCEPTANCE_FINAL_COVERAGE_REQUIRED', { path: '/executionReport/verification', reason: 'The terminal delivery report must address every original requirement, distinguishing evidence and limitations.', missing: missing.map(row => row.id) })
      if (acceptancePlan(state).deliveryRequired && !report.delivery) reportFailure('ACCEPTANCE_DELIVERY_REQUIRED', { path: '/executionReport', reason: 'The initial contract requires a structured delivery inventory on the terminal leaf.' })
    }
  }
  const deliveries = enabled ? inspectDelivery(runner, report, signal) : null
  return { submission: { ...result, executionReport: report, artifacts: metadata.map(item => item.source) },
    programValidation: { ...(enabled ? { verification, deliveries } : {}), verifiedArtifacts: metadata, directories: directoryChecks, testQuotesBoundToReceipts: true,
      method: 'Host-only directory membership and SHA-256 validation; repeated immediately before commit. Model performs semantic acceptance only.' },
    acceptanceEvidence: { tests: receipts } }
}

/** Historical accepted results, never raw tools, failed assemblies or model reasoning. */
export function executionReportHistory(state) {
  return state.supervision.outcomes.map(entry => ({ task: state.graph.state.plan.nodes.find(node => node.id === entry.taskId).key,
    attemptId: entry.attemptId, contextVersion: entry.contextVersion, revision: entry.revision,
    outcome: entry.result.outcome, summary: entry.result.summary,
    results: entry.result.executionReport?.results ?? [], directories: entry.result.executionReport?.directories ?? [],
    limitations: entry.result.executionReport?.limitations ?? [],
    reportSha256: digest(entry.result), source: entry.evidence, reportValid: !state.invalidatedReports?.includes(entry.taskId)
      && !state.graph.events.some(event => event.type === 'REOPENED' && event.data.attempts.some(row => row.attemptId === entry.attemptId && row.nodeId === entry.taskId)),
    ...(state.graph.events.some(event => event.type === 'REOPENED' && event.data.attempts.some(row => row.attemptId === entry.attemptId && row.nodeId === entry.taskId))
      ? { rework: 'REVOKED_FOR_NEW_ATTEMPT', qualificationOfRevocation: 'Original disposition and review remain historical facts. This report no longer supplies current completion evidence.' } : {}),
    qualification: 'Historical accepted disposition and reported results, not current file verification or global goal acceptance.' }))
}
