/** Append a confirmed convention under the same lock as manual edits and Dream. */
export const PROJECT_CONVENTIONS = 'helmx.project-conventions'
export const PROJECT_MEMORY_CHANGED = 'memory.project.enabled'
export interface ProjectConventions {
  enabled(projectId: string): boolean
  append(projectId: string, text: string, check: () => void): Promise<void>
}
