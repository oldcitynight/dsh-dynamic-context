// SPDX-License-Identifier: GPL-3.0-only
// These are host-owned inputs. An explicit script argument is owned by its author.
const fields = {
  contract: [
    'contract',
    'task',
    'unit',
    'taskContract',
    'baseline',
    'unitBaseline',
    'completion',
    'instruction',
    'objective',
    'requirements',
    'verificationPlan',
    'blueprint',
    'revisionGuard',
    'runtimeSemantics',
    'acceptanceCriteria',
    'executionCriteria',
    'originalTask',
    'approvedBaselines',
    'approvedUnitBaseline',
    'hostAllowedTools',
    'baselineChanges',
    'scope',
    'candidate',
    'requirementsMatrix'
  ],
  shared: [
    'contexts',
    'contextGraph',
    'sharedContexts',
    'sharedContext',
    'facts',
    'factIndex',
    'startContext',
    'submissionContext',
    'acceptanceContext',
    'localContext'
  ],
  report: [
    'reports',
    'report',
    'submission',
    'previousSubmission',
    'executionReport',
    'publicEvidence',
    'inheritedReports',
    'inheritedReportIndex',
    'artifacts',
    'acceptanceEvidence',
    'verification',
    'delivery',
    'outcomes',
    'auditMandate',
    'children',
    'reworkRequest',
    'interruptedWork',
    'correction',
    'completionRequest',
    'proposedEnd',
    'inheritedReportAccess',
    'reportProtocol',
    'affectedReports',
    'previousReport'
  ],
  tool: [
    'tools',
    'toolsUsed',
    'tool_calls',
    'toolCalls',
    'toolResults',
    'receipts',
    'testReceipts',
    'execution',
    'trace',
    'programValidation',
    'evidenceCatalog',
    'evidence'
  ],
  reasoning: ['reasoning', 'reasoning_content', 'thinking'],
  role: ['roles', 'roleContracts', 'roleInstructions', 'roleHistory', 'roleFeedback', 'feedback', 'analysis'],
  event: [
    'originalUserGuidance',
    'originalUserTask',
    'userGuidance',
    'events',
    'lifecycle',
    'currentActivity',
    'pendingJobs',
    'situation',
    'graph',
    'active',
    'decision',
    'scheduling',
    'taskGraph',
    'availableSources',
    'sourceIndex'
  ]
}
const classes = new Map(Object.entries(fields).flatMap(([kind, keys]) => keys.map((key) => [key, kind])))
// Some names (notably reason, changes and summary) have a different owner
// inside a report or tool receipt. Classify these envelopes only at the root.
const hostFields = new Map(Object.entries({
  contract: ['acceptance', 'aliasContracts', 'unitPlan', 'terminalExecutionUnit'],
  shared: ['currentSharedFacts', 'contextUse'],
  report: ['inherited', 'rootOutcome', 'acceptedRoot', 'planningRecord', 'modificationReport', 'unfinishedWork', 'summary'],
  tool: ['boundTools'],
  role: ['priorReview', 'reason'],
  event: ['capacity', 'unitRoute', 'blockageSignal', 'blockageReason', 'rebaselineOption', 'groupRoutes',
    'updateHistory', 'changes', 'guidanceEvidence']
}).flatMap(([kind, keys]) => keys.map(key => [key, kind])))
const metadata = new Set([
  'id',
  'protocol',
  'scopeId',
  'taskId',
  'unitId',
  'attemptId',
  'contextVersion',
  'revision',
  'key',
  'kind',
  'phase',
  'version',
  'ruleVersion',
  'editingScopeId',
  'baselineHash',
  'inputHash',
  'materialSummary',
  'materialNavigation'
])
export function restricted(directory, role) {
  if (!directory) return null
  const kinds = directory.resolve(role).information
  return kinds.length === Object.keys(fields).length ? null : kinds
}
function visibleChange(change, kinds) {
  if (change?.before === undefined && change?.after === undefined) return true
  const [, graph, collection, , field] = String(change.path ?? '').split('/')
  if (graph === 'taskGraph') return kinds.includes('contract')
  if (graph === 'invalidateReports') return kinds.includes('report')
  if (graph !== 'contextGraph') return false
  if (collection === 'nodes') return kinds.includes('shared')
  if (collection !== 'bindings') return false
  if (field) return kinds.includes(classes.get(field) ?? (field === 'inheritReports' ? 'report' : 'contract'))
  return kinds.includes('contract') && kinds.includes('shared') && kinds.includes('tool') && kinds.includes('report')
}
export function projectInput(value, kinds, top = true) {
  if (!kinds || !value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => projectInput(v, kinds, false))
  const projected = {}
  for (const [k, v] of Object.entries(value)) {
    // The SDK checks each material ID against the role and unit before resolving it.
    if (top && ['input', 'materials'].includes(k)) {
      projected[k] = v
      continue
    }
    const type = classes.get(k) ?? (top && hostFields.get(k))
    if (type ? !kinds.includes(type) : top && !metadata.has(k)) continue
    // A graph diff may carry entire before/after values, including the text
    // of a shared fact under a generic property name.
    if (top && k === 'changes' && Array.isArray(v)) {
      projected[k] = v.filter(change => visibleChange(change, kinds)).map(change => projectInput(change, kinds, false))
      continue
    }
    projected[k] = projectInput(v, kinds, false)
  }
  return projected
}
// Host-supplied tools can expose a whole archive. Only issue capabilities whose
// complete response is inside the role's assigned information categories.
export function visibleHostTools(collection, kinds) {
  if (!collection || !kinds) return collection
  const allowed = (name) => {
    let needs
    if (
      /^dynamic_context_(?:set_rule_tree|set_rule|set_named_rule|edit_rule_part|read_rules|manage_rules)$/.test(
        name
      )
    )
      needs = ['contract', 'event']
    else if (name === 'read_image' || name.startsWith('dynamic_context_workspace_')) needs = ['tool']
    else
      needs = {
        dynamic_context_blockage_reports: ['event'],
        dynamic_context_blockage_report: ['report'],
        dynamic_context_blockage_topology: ['contract', 'shared', 'event'],
        dynamic_context_blockage_shared: ['shared'],
        dynamic_context_blockage_history: ['role', 'report', 'event'],
        dynamic_context_blockage_trace: Object.keys(fields)
      }[name]
    return needs && needs.every((k) => kinds.includes(k))
  }
  const tools = collection.tools.filter((t) => allowed(t.function.name))
  if (!tools.length) return
  return {
    ...collection,
    tools,
    execute(call, ...args) {
      if (!tools.some((t) => t.function.name === call.function.name)) throw Error('ROLE_TOOL_NOT_VISIBLE')
      return collection.execute(call, ...args)
    }
  }
}
export function roleInputMessages(runner, role, messages) {
  const kinds = restricted(runner.roleDirectory, role)
  if (!kinds) return messages
  const [system, user, ...tail] = messages
  return [
    system,
    { ...user, content: JSON.stringify(projectInput(JSON.parse(user.content), kinds)) },
    ...tail
  ]
}
