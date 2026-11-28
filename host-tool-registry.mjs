// SPDX-License-Identifier: GPL-3.0-only
import * as pipeline from '@deepseek-ai/dsh-tools/pipeline'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'

// alpha.3 moved native registration into the tools pipeline. Older hosts
// provide their native executor as a separate plugin with the same scope.
export const nativeRoot = pipeline.NativeToolRegistry
  ? { name: 'dynamic-context-native-root', inject: ['tools'], apply(ctx) { ctx.tools.setRoot(new pipeline.NativeToolRegistry()) } }
  : await import('@deepseek-ai/dsh-tool-executor-native')

export function definitions(tools, agent) {
  return tools.getAll ? tools.getAll(agent) : tools.definitions(agent)
}
export function schemas(tools, agent) {
  return tools.getAll ? tools.getAll(agent).map(tool => projectToolSchema(tool, false)) : tools.schemas(agent)
}
export function captureTools(tools, input) {
  input.signal?.throwIfAborted()
  return pipeline.ToolStep ? pipeline.ToolStep.capture(tools, input.agent) : tools.resolve(input)
}
export function executable(tools, name, agent, step) {
  if (!pipeline.ToolStep) return tools.executable(name, agent, step)
  const current = tools.get(name, agent)
  return current && (!step || step.declares(current)) ? current : undefined
}
export function batchStep(step) {
  return pipeline.ToolStep ? { toolStep: step } : { toolSet: step }
}
