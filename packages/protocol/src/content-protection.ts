import { HelmxError } from './error.js'

/** Only content-free, user-facing policy diagnostics may cross the model dispatch boundary. */
export class ContentProtectionRejection extends HelmxError {}

/** Single active provider. The host owns the boundaries, the provider owns policy and reference state. */
export const CONTENT_PROTECTION_CAPABILITY_ID = 'helmx.content-protection'
export interface ContentRequestScope {
  conversationId?: number
  taskId?: number
  attempt?: number
  provider: string
  baseUrl?: string
}
export interface ContentUse {
  conversationId: number
  nodeId: string
  signal?: AbortSignal
  target: { kind: 'file'; path: string } | { kind: 'shell'; cwd: string; command: string }
}
export interface ContentAuthorization {
  values: ReadonlyMap<string, string>
  /** Recheck the exact approval and its sources after any asynchronous target validation. */
  assertCurrent(): void
}
export interface ContentProtection {
  readonly revision?: string
  /** Prepare and stage private references for the handoff before the reset can be stored. */
  prepareReset?(conversationId: number, handoff: string): string
  /** Returns the generation of permissions bound to this conversation, if supported. */
  useGeneration?(conversationId: number): string
  /** Capture before persistence. An absent conversation creates no reusable authority. */
  capture(conversationId: number | undefined, text: string, field?: string): string
  /** Project a private copy for just this provider. Call finish before sending, even on a blocked request. */
  request(scope: ContentRequestScope): { project(text: string, field?: string): string; finish(): void }
  /** Resolve only explicitly granted uses. Never insert values into shell source. */
  authorize(use: ContentUse, references: readonly string[]): Promise<ContentAuthorization>
}

/** Reserved even after disposal. Never execute an orphaned reference as literal data. */
export function contentReferences(text: string): string[] {
  return [...new Set(text.match(/\{\{HX_[A-Z0-9_]+_[a-zA-Z0-9-]+\}\}/g))]
}
