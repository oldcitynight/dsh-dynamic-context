import presetText from './policies/context-templates.json' with {type:'json'}
// SPDX-License-Identifier: GPL-3.0-only
import { readStored, hasStored } from './workflow-io.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { digest } from 'dsh-better-task-grapth/core'
import { located } from 'dsh-better-task-grapth/validation'
import { blockageCatalog, blockageTools, sourceValue } from './blockage-evidence.mjs'
import { verifyReference } from './blockage-protocol.mjs'
import { currentSharedContexts } from './core.mjs'
import { directRevisionRole } from './revision-runtime.mjs'

const text = z.string().trim().min(1)
const evidence = z.array(z.object({ source: text, sha256: text, path: z.string(), quote: text }).strict()).min(1)
const item = z.object({ nodeId: text, summary: text, evidence }).strict()
export const progressReportSchema = z.object({ kind: z.literal('interim'), summary: text,
  completed: z.array(item), inProgress: z.array(item), blocked: z.array(item), remaining: z.array(item),
  verification: z.array(z.object({ summary: text, evidence }).strict()), limitations: z.array(text) }).strict()
export const PROGRESS_REPORT_PROMPT = presetText.PROGRESS_REPORT_PROMPT

export async function runProgressReport(runner, { runId, selectRunId, sourceAgent, signal }) {
  const state = runner.graph.read(), status = runner.status()
  const catalog = blockageCatalog(runner, state.supervision ? state : { ...state, supervision: { outcomes: [] } }, signal)
  for (const report of state.reports) if (!catalog.has('report:' + report.attemptId)) catalog.set('report:' + report.attemptId,
    { kind: 'report', taskId: report.taskId, load: () => structuredClone(report) })
  for (const [nodeId, report] of Object.entries(state.graph.state.hierarchy?.groups ?? {})) catalog.set('group:' + nodeId,
    { kind: 'report', taskId: nodeId, load: () => structuredClone(report) })
  let scope = state.graph.state.plan.nodes.find(node => node.parent === null)
  for (;;) {
    const children = state.graph.state.plan.nodes.filter(node => node.parent === scope.id)
    if (children.length !== 1 || children[0].kind !== 'container') break
    scope = children[0]
  }
  const topIds = new Set(state.graph.state.plan.nodes.filter(node => node.parent === scope.id).map(node => node.id))
  const taskGraph = structuredClone(status.taskGraph)
  if (taskGraph.active) delete taskGraph.active.recoveryRequired
  const snapshot = { revision: state.revision, contextVersion: state.contexts.version, taskGraph,
    supervision: state.supervision ? { phase: state.supervision.phase, hierarchy: state.supervision.hierarchy ?? null } : null,
    displayScope: scope.id, topLevelNodes: status.taskGraph.nodes.filter(node => topIds.has(node.id)),
    qualification: 'Current workflow state at a safe tool boundary; incomplete work is not acceptance.' }
  catalog.set('snapshot', { kind: 'snapshot', load: () => structuredClone(snapshot) })
  const activeDirectory = runner.activeRunDirectory(state)
  if (activeDirectory && hasStored(path.join(activeDirectory, 'trace.json'))) {
    const trace = JSON.parse(readStored(path.join(activeDirectory, 'trace.json'), 'utf8'))
    catalog.set('active-trace', { kind: 'trace', taskId: state.graph.state.active.nodeId, load: () => structuredClone(trace) })
  }
  const input = { protocol: 'interim-progress-report-v1', snapshot: sourceValue(catalog, 'snapshot'),
    contract: runner.config.revision?.policy ?? null, sharedContexts: currentSharedContexts(state),
    reports: [...catalog].filter(([, row]) => row.kind === 'report' && topIds.has(row.taskId)).map(([id]) => sourceValue(catalog, id)),
    availableSources: [...catalog].map(([source, row]) => ({ source, kind: row.kind, ...(row.taskId ? { taskId: row.taskId } : {}) })) }
  const messages = [{ role: 'system', content: PROGRESS_REPORT_PROMPT }, { role: 'user', content: JSON.stringify(input) }]
  if (selectRunId) runId = await selectRunId(messages)
  const report = await directRevisionRole(runner, { role: 'progress_reporter', runId, sourceAgent, signal, messages,
    readOnlyTools: blockageTools(catalog, path.join(runner.config.directory, 'revisions', runId), signal), validateOutput: true,
    validateResult: value => {
      const report = progressReportSchema.parse(value)
      for (const section of ['completed', 'inProgress', 'blocked', 'remaining']) for (const [i, row] of report[section].entries()) {
        const node = status.taskGraph.nodes.find(node => node.id === row.nodeId)
        if (!node || section === 'completed' && node.status !== 'COMPLETE') throw located('PROGRESS_STATUS_MISMATCH',
          { path: `/${section}/${i}/nodeId`, item: row.nodeId, reason: 'Use actual nodes; only currently COMPLETE nodes belong in completed.' })
        row.evidence.forEach((ref, j) => verifyReference(ref, catalog, `/${section}/${i}/evidence/${j}`))
      }
      report.verification.forEach((row, i) => row.evidence.forEach((ref, j) => verifyReference(ref, catalog, `/verification/${i}/evidence/${j}`)))
      return report
    } })
  if (runner.graph.read().checksum !== state.checksum) throw located('PROGRESS_SNAPSHOT_CHANGED', { path: '/snapshot', reason: 'The workflow changed during the report; take a fresh snapshot.' })
  const labels = { completed: '已验收成果', inProgress: '进行中', blocked: '受阻事项', remaining: '剩余工作', verification: '验证情况' }
  const body = ['阶段执行报告', report.summary, ...Object.entries(labels).filter(([key]) => report[key].length)
    .map(([key, label]) => label + '\n' + report[key].map(row => '- ' + row.summary).join('\n')),
    ...(report.limitations.length ? ['限制与未知\n' + report.limitations.map(value => '- ' + value).join('\n')] : []),
    '这是中间状态报告，不代表整个任务已经完成。'].join('\n\n')
  runner.output?.publishText({ stage: 'progress_reporter', step: 0 }, '阶段执行报告', body, 'progress-report:' + runId)
  return { runId, report, snapshotHash: digest(snapshot), graphUnchanged: true }
}
