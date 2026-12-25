import type { Project, ProjectContextCapability, ProjectMembership, ProjectReport } from './contracts.js'

export interface ProjectStore extends ProjectContextCapability {
  require(projectId: string): Project
  membership(conversationId: number): ProjectMembership | undefined
  members(projectId: string): number[]
  attach(projectId: string, conversationId: number, tracking?: 'open' | 'resolved'): Promise<void>
  track(projectId: string, conversationId: number, tracking: 'open' | 'resolved' | null): Promise<void>
  changed(): void
  exclusive<T>(fn: () => Promise<T>): Promise<T>
}
export interface ProjectCoordination {
  latest(projectId: string, conversationId: number): ProjectReport | undefined
  pending(conversationId: number): boolean
  instruction(conversationId: number): string | undefined
  removeProject(projectId: string): Promise<void>
  removeConversation(conversationId: number): Promise<void>
  reconcile(): Promise<void>
}
