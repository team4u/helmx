/** Append a confirmed convention under the same lock as manual edits and Dream. */
export const PROJECT_CONVENTIONS = 'helmx.project-conventions'
export const PROJECT_MEMORY_CHANGED = 'memory.project.enabled'
export interface ProjectConventions {
  enabled(projectId: string): boolean
  append(projectId: string, text: string, check: () => void): Promise<void>
}

/** A managed side conversation can attest its own current request and original parent. */
export const MEMORY_RELAY = 'helmx.memory-relay'
export interface MemoryRelay {
  parent(conversationId: number, inputId: string): number | undefined
}
