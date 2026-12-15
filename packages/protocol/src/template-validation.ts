/** Pure PromptTemplate DTO boundary validator shared by TemplateService and Skill Kit importer. */
import { isValidTemplateId, type PromptTemplate } from './assets.js'
import { HelmxError } from './error.js'
import { validatePromptItemFields } from './prompt-fields-validation.js'
import { illegalTemplateIdMessage, isJsonObject } from './utils.js'

const ALLOWED_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'id', 'label', 'prompt', 'autoSend', 'model', 'thinkingLevel', 'modelScope',
])

function throwValidation(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

/** Validate a single PromptTemplate at the boundary and return the normalized persistable shape. */
export function validatePromptTemplate(
  raw: unknown,
  opts: { idOverride?: string; fail?: (message: string) => never } = {},
): PromptTemplate {
  const fail = opts.fail ?? throwValidation
  if (!isJsonObject(raw)) fail('template must be a JSON object')
  const obj = raw as Record<string, unknown>
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TEMPLATE_KEYS.has(key)) fail(`template contains unknown field '${key}'`)
  }
  const rawId = opts.idOverride ?? obj['id']
  if (typeof rawId !== 'string' || !isValidTemplateId(rawId)) fail(illegalTemplateIdMessage(rawId))
  const id = rawId as string
  return { id, ...validatePromptItemFields(obj, `template '${id}' `, fail) }
}
