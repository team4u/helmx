/** AskDoc human-in-the-loop approval & question contracts (browser-safe). */
import type { LocalizedText } from './locale.js'

export type AskKind = 'question' | 'approval'
export type AskFieldType = 'text' | 'select' | 'confirm' | 'choice' | 'model'
export type AskAnswerValue = string | string[]
export type AskAnswers = Record<string, AskAnswerValue>
export type AskStatus = 'pending' | 'answered' | 'cancelled' | 'superseded'

export interface AskFieldOption {
  label: LocalizedText
  value: string
  description?: LocalizedText
  recommended?: boolean
}

export interface AskFieldSpec {
  name: string
  label: LocalizedText
  type: AskFieldType
  options?: Array<AskFieldOption>
  required?: boolean
  defaultValue?: AskAnswerValue
  multiple?: boolean
  allowCustom?: boolean
  multiline?: boolean
  placeholder?: LocalizedText
  confirmLabel?: LocalizedText
  rejectLabel?: LocalizedText
  thinkingLevelField?: string
}

export interface AskListFilter {
  conversationId?: number
  status?: AskStatus
}

export interface AskSpec {
  id: string
  conversationId: number
  ownerPluginId?: string
  kind?: AskKind
  title: LocalizedText
  description?: LocalizedText
  hint?: LocalizedText
  fields: AskFieldSpec[]
  expectedStateSeq?: number
  status: AskStatus
  createdAt: number
}

export interface AskCreateSpec extends Omit<AskSpec, 'id' | 'status' | 'createdAt'> {
  id?: string
}

export interface AskResult {
  id: string
  status: 'answered' | 'cancelled' | 'superseded'
  answers: AskAnswers
}

export interface AskAnswer {
  askId: string
  answers: AskAnswers
  answeredAt: number
}
