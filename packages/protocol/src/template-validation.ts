/**
 * Prompt template contract validation: the single boundary validator shared by the platform
 * `TemplateService` (persisting `templates.json`) and the companion Skill Kit importer.
 * Pure function over the `PromptTemplate` DTO — no filesystem access.
 */
import { HelmxError } from './error.js'
import {
  MODEL_REF_PATTERN,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  PROMPT_MODEL_SCOPES,
  isValidTemplateId,
  type PromptModelScope,
  type PromptTemplate,
} from './assets.js'
import { MODEL_THINKING_LEVELS } from './conversation.js'
import { hasTemplateSlots } from './template-slots.js'
import { codePointLength, illegalTemplateIdMessage, isJsonObject } from './utils.js'

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const MODEL_SCOPE_SET: ReadonlySet<string> = new Set(PROMPT_MODEL_SCOPES)
const ALLOWED_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'prompt',
  'autoSend',
  'model',
  'thinkingLevel',
  'modelScope',
])

function throwValidation(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

/** Validate a single PromptTemplate at the boundary; returns the normalized persistable shape. */
export function validatePromptTemplate(
  raw: unknown,
  opts: { idOverride?: string; fail?: (message: string) => never } = {},
): PromptTemplate {
  const fail = opts.fail ?? throwValidation
  if (!isJsonObject(raw)) fail('template must be a JSON object')
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TEMPLATE_KEYS.has(key)) {
      fail(`template contains unknown field '${key}'`)
    }
  }

  const rawId = opts.idOverride ?? obj['id']
  if (typeof rawId !== 'string' || !isValidTemplateId(rawId)) {
    fail(illegalTemplateIdMessage(rawId))
  }
  const id = rawId as string

  const rawLabel = obj['label']
  if (typeof rawLabel !== 'string') fail(`template '${id}' label must be a string`)
  const label = (rawLabel as string).trim()
  if (codePointLength(label) === 0) {
    fail(`template '${id}' label cannot be empty after trimming`)
  }
  if (codePointLength(label) > PROFILE_STARTER_LABEL_MAX_LENGTH) {
    fail(`template '${id}' label at most ${PROFILE_STARTER_LABEL_MAX_LENGTH} Unicode code points`)
  }

  const rawPrompt = obj['prompt']
  if (typeof rawPrompt !== 'string') fail(`template '${id}' prompt must be a string`)
  const prompt = rawPrompt as string
  if (prompt.trim() === '') fail(`template '${id}' prompt cannot be pure whitespace`)
  if (codePointLength(prompt) > PROFILE_STARTER_PROMPT_MAX_LENGTH) {
    fail(
      `template '${id}' prompt at most ${PROFILE_STARTER_PROMPT_MAX_LENGTH} Unicode code points`,
    )
  }

  const out: PromptTemplate = { id, label, prompt }

  const rawAutoSend = obj['autoSend']
  if (rawAutoSend !== undefined) {
    if (typeof rawAutoSend !== 'boolean') fail(`template '${id}' autoSend must be a boolean`)
    if (rawAutoSend) {
      if (hasTemplateSlots(prompt)) {
        fail(`template '${id}' autoSend cannot be enabled when prompt contains template slots`)
      }
      out.autoSend = true
    }
  }

  const rawModel = obj['model']
  if (rawModel !== undefined) {
    if (typeof rawModel !== 'string') fail(`template '${id}' model must be a string`)
    const modelStr = rawModel as string
    if (modelStr !== '') {
      if (!MODEL_REF_PATTERN.test(modelStr)) {
        fail(`template '${id}' model must be in provider/model format or an empty string`)
      }
      out.model = modelStr
    }
  }

  const rawThinking = obj['thinkingLevel']
  if (rawThinking !== undefined) {
    if (typeof rawThinking !== 'string') fail(`template '${id}' thinkingLevel must be a string`)
    const levelStr = rawThinking as string
    if (levelStr !== '') {
      if (!THINKING_LEVEL_SET.has(levelStr)) {
        fail(
          `template '${id}' thinkingLevel is invalid (valid values: ${MODEL_THINKING_LEVELS.join(' | ')})`,
        )
      }
      out.thinkingLevel = levelStr
    }
  }

  const rawScope = obj['modelScope']
  if (rawScope !== undefined) {
    if (typeof rawScope !== 'string') fail(`template '${id}' modelScope must be a string`)
    const scopeStr = rawScope as string
    if (scopeStr !== '') {
      if (!MODEL_SCOPE_SET.has(scopeStr)) {
        fail(
          `template '${id}' modelScope is invalid (valid values: ${PROMPT_MODEL_SCOPES.join(' | ')})`,
        )
      }
      if (out.model === undefined && out.thinkingLevel === undefined) {
        fail(`template '${id}' modelScope requires model or thinkingLevel`)
      }
      out.modelScope = scopeStr as PromptModelScope
    }
  }

  return out
}
