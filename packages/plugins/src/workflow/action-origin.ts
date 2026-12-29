import { AsyncLocalStorage } from 'node:async_hooks'
import type { ExecutionSource } from '../contracts-types.js'

export interface SpawnParent {
  depth: number
  maxSubagentDepth: number
}

export interface WorkflowNesting {
  depth: number
  scripts: string[]
}

export interface ActionOrigin {
  source: ExecutionSource
  spawnParent?: SpawnParent
  nesting: WorkflowNesting
}

// A plugin can relay a call without forwarding its signal. Keep ancestry local to
// the invocation and revoke it when the handler returns, even for detached work.
const actions = new AsyncLocalStorage<{ current?: ActionOrigin }>()

export async function withActionOrigin<T>(origin: ActionOrigin, invoke: () => Promise<T>): Promise<T> {
  const scope: { current?: ActionOrigin } = { current: origin }
  try { return await actions.run(scope, invoke) }
  finally { scope.current = undefined }
}

export function actionOrigin(context: { callerPluginId?: string }): ActionOrigin | undefined {
  return context.callerPluginId ? actions.getStore()?.current : undefined
}
