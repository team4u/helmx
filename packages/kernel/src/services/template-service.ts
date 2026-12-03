/**
 * TemplateService: manages `<dataDir>/templates.json` for global cross-profile prompt templates.
 *
 * Storage contract:
 * - Single JSON file `{ templates: PromptTemplate[] }` written atomically with serialized enqueue;
 * - Strict boundary validation (valid slug id, trimmed label <= 24 code points, verbatim non-whitespace
 *   prompt <= 4000 code points, optional modelRef & thinkingLevel, max GLOBAL_TEMPLATES_MAX_ITEMS = 50);
 * - Emits `templates.changed` on successful save/delete so connected Web clients refresh immediately.
 */
import { join } from 'node:path'
import {
  GLOBAL_TEMPLATES_MAX_ITEMS,
  HelmxError,
  MODEL_THINKING_LEVELS,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  PROMPT_MODEL_SCOPES,
  REQUEST_SCHEMA_PATTERNS,
  isJsonObject,
  isValidTemplateId,
  type PromptModelScope,
  type PromptTemplate,
  type TemplatesChangedEvent,
} from '@helmx/protocol'
import { atomicWriteJson, readJsonFileOptional } from './atomic-file.js'

export type { PromptTemplate }

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const MODEL_SCOPE_SET: ReadonlySet<string> = new Set(PROMPT_MODEL_SCOPES)
const ALLOWED_TEMPLATE_KEYS: ReadonlySet<string> = new Set([
  'id',
  'label',
  'prompt',
  'model',
  'thinkingLevel',
  'modelScope',
])

function codePointLength(text: string): number {
  let count = 0
  for (const _ of text) count += 1
  return count
}

function throwValidation(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

export interface TemplateSaveHooks {
  /** Reject disabled models before saving (`409 model_disabled`). */
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
}

/** Optional narrow EventHub publish port for emitting `templates.changed`. */
export interface TemplateServiceEvents {
  publish(type: 'templates.changed', payload: unknown): unknown
}

function assertTemplateModelEnabled(
  model: string | undefined,
  assertModelEnabled?: (providerId: string, modelId: string) => void,
): void {
  if (model === undefined || model === '' || assertModelEnabled === undefined) return
  const slash = model.indexOf('/')
  if (slash <= 0 || slash === model.length - 1) return
  assertModelEnabled(model.slice(0, slash), model.slice(slash + 1))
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
    fail(
      `illegal template id: ${String(rawId)} (must match /^[a-z0-9][a-z0-9_-]{0,63}$/)`,
    )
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

  const rawModel = obj['model']
  if (rawModel !== undefined) {
    if (typeof rawModel !== 'string') fail(`template '${id}' model must be a string`)
    const modelStr = rawModel as string
    if (modelStr !== '') {
      if (!REQUEST_SCHEMA_PATTERNS.modelRef.test(modelStr)) {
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

function normalizeTemplatesFile(raw: unknown): PromptTemplate[] {
  if (raw === undefined) return []
  if (!isJsonObject(raw)) {
    throw new Error('templates.json structure is invalid (expected an object)')
  }
  const list = raw['templates']
  if (list === undefined) return []
  if (!Array.isArray(list)) {
    throw new Error('templates.json templates field must be an array')
  }
  if (list.length > GLOBAL_TEMPLATES_MAX_ITEMS) {
    throw new Error(`templates.json exceeds maximum capacity of ${GLOBAL_TEMPLATES_MAX_ITEMS} items`)
  }
  const seen = new Set<string>()
  const result: PromptTemplate[] = []
  for (const item of list) {
    const tpl = validatePromptTemplate(item, {
      fail: (msg) => {
        throw new Error(msg)
      },
    })
    if (seen.has(tpl.id)) {
      throw new Error(`templates.json contains duplicate template id '${tpl.id}'`)
    }
    seen.add(tpl.id)
    result.push(tpl)
  }
  return result
}

export class TemplateService {
  private readonly path: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    dataDir: string,
    private readonly events?: TemplateServiceEvents,
    private readonly options?: { assertWritable?: () => void },
  ) {
    this.path = join(dataDir, 'templates.json')
  }

  async list(): Promise<PromptTemplate[]> {
    return normalizeTemplatesFile(await readJsonFileOptional(this.path))
  }

  async get(id: string): Promise<PromptTemplate | undefined> {
    if (!isValidTemplateId(id)) {
      throwValidation(`illegal template id: ${id} (must match /^[a-z0-9][a-z0-9_-]{0,63}$/)`)
    }
    return (await this.list()).find((tpl) => tpl.id === id)
  }

  /** Create or replace a global prompt template by ID (atomic write + `templates.changed` event). */
  async save(
    id: string,
    input: unknown,
    hooks?: TemplateSaveHooks,
  ): Promise<PromptTemplate> {
    this.options?.assertWritable?.()
    if (!isValidTemplateId(id)) {
      throwValidation(`illegal template id: ${id} (must match /^[a-z0-9][a-z0-9_-]{0,63}$/)`)
    }
    if (!isJsonObject(input)) {
      throwValidation('template body must be a JSON object')
    }
    const obj = input as Record<string, unknown>
    if (Object.hasOwn(obj, 'id') && obj['id'] !== id) {
      throwValidation('body.id (when provided) must match the path parameter')
    }
    const template = validatePromptTemplate(obj, { idOverride: id })
    assertTemplateModelEnabled(template.model, hooks?.assertModelEnabled)

    const saved = await this.enqueue(async () => {
      const current = normalizeTemplatesFile(await readJsonFileOptional(this.path))
      const idx = current.findIndex((item) => item.id === id)
      let next: PromptTemplate[]
      if (idx !== -1) {
        next = current.map((item, i) => (i === idx ? template : item))
      } else {
        if (current.length >= GLOBAL_TEMPLATES_MAX_ITEMS) {
          throwValidation(
            `global templates limit reached (at most ${GLOBAL_TEMPLATES_MAX_ITEMS} items)`,
          )
        }
        next = [...current, template]
      }
      await atomicWriteJson(this.path, { templates: next })
      return template
    })

    this.events?.publish('templates.changed', {
      type: 'templates.changed',
      template: saved,
    } satisfies TemplatesChangedEvent)
    return saved
  }

  /** Delete a global prompt template by ID (`404 not_found` when absent). */
  async delete(id: string): Promise<void> {
    this.options?.assertWritable?.()
    if (!isValidTemplateId(id)) {
      throwValidation(`illegal template id: ${id} (must match /^[a-z0-9][a-z0-9_-]{0,63}$/)`)
    }
    const removed = await this.enqueue(async () => {
      const current = normalizeTemplatesFile(await readJsonFileOptional(this.path))
      const existing = current.find((item) => item.id === id)
      if (existing === undefined) {
        throw new HelmxError('not_found', `template not found: ${id}`, 404, { templateId: id })
      }
      const next = current.filter((item) => item.id !== id)
      await atomicWriteJson(this.path, { templates: next })
      return existing
    })

    this.events?.publish('templates.changed', {
      type: 'templates.changed',
      template: removed,
      removed: true,
    } satisfies TemplatesChangedEvent)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }
}
