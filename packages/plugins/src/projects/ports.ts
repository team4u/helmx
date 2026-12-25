import type { Project, ProjectContextCapability, ProjectMembership } from './contracts.js'

export interface ProjectStore extends ProjectContextCapability {
  require(projectId: string): Project
  membership(conversationId: number): ProjectMembership | undefined
  members(projectId: string): number[]
  exclusive<T>(fn: () => Promise<T>): Promise<T>
}
