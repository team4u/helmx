/** Internal browser-safe shared field validator for profile starters and prompt templates. */
import {
  MODEL_REF_PATTERN,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  PROMPT_MODEL_SCOPES,
  type PromptModelScope,
} from './assets.js'
import { MODEL_THINKING_LEVELS } from './conversation.js'
import { hasTemplateSlots } from './template-slots.js'
import { codePointLength } from './utils.js'

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const MODEL_SCOPE_SET: ReadonlySet<string> = new Set(PROMPT_MODEL_SCOPES)

export interface ValidatedPromptItemFields {
  label: string
  prompt: string
  autoSend?: boolean
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
}

export function validatePromptItemFields(
  obj: Record<string, unknown>,
  fieldPrefix: string,
  fail: (message: string) => never,
  promptMaxSuffix = '',
): ValidatedPromptItemFields {
  const rawLabel = obj['label']
  if (typeof rawLabel !== 'string') fail(`${fieldPrefix}label must be a string`)
  const label = (rawLabel as string).trim()
  if (codePointLength(label) === 0) fail(`${fieldPrefix}label cannot be empty after trimming`)
  if (codePointLength(label) > PROFILE_STARTER_LABEL_MAX_LENGTH) {
    fail(`${fieldPrefix}label at most ${PROFILE_STARTER_LABEL_MAX_LENGTH} Unicode code points`)
  }

  const rawPrompt = obj['prompt']
  if (typeof rawPrompt !== 'string') fail(`${fieldPrefix}prompt must be a string`)
  const prompt = rawPrompt as string
  if (prompt.trim() === '') fail(`${fieldPrefix}prompt cannot be pure whitespace`)
  if (codePointLength(prompt) > PROFILE_STARTER_PROMPT_MAX_LENGTH) {
    fail(`${fieldPrefix}prompt at most ${PROFILE_STARTER_PROMPT_MAX_LENGTH} Unicode code points${promptMaxSuffix}`)
  }

  const out: ValidatedPromptItemFields = { label, prompt }

  if (obj['autoSend'] !== undefined) {
    if (typeof obj['autoSend'] !== 'boolean') fail(`${fieldPrefix}autoSend must be a boolean`)
    if (obj['autoSend']) {
      if (hasTemplateSlots(prompt)) fail(`${fieldPrefix}autoSend cannot be enabled when prompt contains template slots`)
      out.autoSend = true
    }
  }
  if (obj['model'] !== undefined) {
    if (typeof obj['model'] !== 'string') fail(`${fieldPrefix}model must be a string`)
    if (obj['model'] !== '') {
      if (!MODEL_REF_PATTERN.test(obj['model'])) fail(`${fieldPrefix}model must be in provider/model format or an empty string`)
      out.model = obj['model']
    }
  }
  if (obj['thinkingLevel'] !== undefined) {
    if (typeof obj['thinkingLevel'] !== 'string') fail(`${fieldPrefix}thinkingLevel must be a string`)
    if (obj['thinkingLevel'] !== '') {
      if (!THINKING_LEVEL_SET.has(obj['thinkingLevel'])) {
        fail(`${fieldPrefix}thinkingLevel is invalid (valid values: ${MODEL_THINKING_LEVELS.join(' | ')})`)
      }
      out.thinkingLevel = obj['thinkingLevel']
    }
  }
  if (obj['modelScope'] !== undefined) {
    if (typeof obj['modelScope'] !== 'string') fail(`${fieldPrefix}modelScope must be a string`)
    if (obj['modelScope'] !== '') {
      if (!MODEL_SCOPE_SET.has(obj['modelScope'])) {
        fail(`${fieldPrefix}modelScope is invalid (valid values: ${PROMPT_MODEL_SCOPES.join(' | ')})`)
      }
      if (out.model === undefined && out.thinkingLevel === undefined) {
        fail(`${fieldPrefix}modelScope requires model or thinkingLevel`)
      }
      out.modelScope = obj['modelScope'] as PromptModelScope
    }
  }
  return out
}
