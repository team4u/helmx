/** AskDoc human-in-the-loop contracts shared by producers and human channels. */
import type { LocalizedText } from './locale.js'
import type { JsonSchema } from './plugin-contract-types.js'

export type AskKind = 'question' | 'approval'
export type AskJsonValue = null | boolean | number | string | AskJsonValue[] | AskAnswers
export interface AskAnswers { [key: string]: AskJsonValue }
export type AskStatus = 'pending' | 'answered' | 'cancelled' | 'superseded'

export interface AskDecision {
  value: string
  label: LocalizedText
  description?: LocalizedText
  recommended?: boolean
  /** Apply defaults and validate business parameters for this decision. */
  validateAnswers: boolean
}

export interface AskListFilter {
  conversationId?: number
  status?: AskStatus
}

export interface AskSpec {
  id: string
  conversationId: number
  ownerPluginId?: string
  kind: AskKind
  /** Set by the host for approvals owned by a content protection provider. */
  humanDecisionRequired?: true
  title: LocalizedText
  description?: LocalizedText
  hint?: LocalizedText
  context?: { terminalSnapshot: string }
  inputSchema: JsonSchema
  initialValues: AskAnswers
  decisions?: AskDecision[]
  /** Supersede a pending request during Hub startup. Other pending requests are restored. */
  cancelOnRestart?: boolean
  expectedStateSeq?: number
  status: AskStatus
  createdAt: number
}

export interface AskCreateSpec extends Omit<AskSpec, 'id' | 'status' | 'createdAt' | 'initialValues' | 'humanDecisionRequired'> {
  id?: string
  initialValues?: AskAnswers
}

export interface AskResponse {
  answers: AskAnswers
  decision?: string
  expectedStateSeq?: number
}

export interface AskResult extends Pick<AskResponse, 'answers' | 'decision'> {
  id: string
  status: Exclude<AskStatus, 'pending'>
}
