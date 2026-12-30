import type { ContextReference } from '@helmx/protocol/browser'

export const WORKFLOW_PLUGIN_ID = 'builtin:workflow' as const
export const WORKFLOW_LIBRARY_TARGET = `screen:${WORKFLOW_PLUGIN_ID}/library` as const

export function workflowDefinitionRef(name: string) {
  return { provider: WORKFLOW_PLUGIN_ID, kind: 'definition', id: name } as const
}

export function workflowReference(name: string, description?: string): ContextReference {
  const hint = description?.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 512)
  return {
    ...workflowDefinitionRef(name),
    label: name,
    icon: 'workflow',
    target: `${WORKFLOW_LIBRARY_TARGET}?wf=${encodeURIComponent(name)}`,
    ...(hint ? { hint } : {}),
  }
}
