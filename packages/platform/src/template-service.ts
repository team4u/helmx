/**
 * TemplateService (`@helmx/platform`): manages `<dataDir>/templates.json` for global cross-profile prompt templates.
 * Satisfies the kernel's `TemplateStorePort` contract structurally (the port lives on the kernel consumer side).
 *
 * Storage contract:
 * - Single JSON file `{ templates: PromptTemplate[] }` written atomically with serialized enqueue;
 * - Strict boundary validation via the shared `validatePromptTemplate` contract (`@helmx/protocol`);
 * - Emits `templates.changed` on successful save/delete so connected Web clients refresh immediately.
 */
import { join } from 'node:path'
import { GLOBAL_TEMPLATES_MAX_ITEMS, HelmxError, isJsonObject, isValidTemplateId, validatePromptTemplate } from '@helmx/protocol'
import type { PromptTemplate, TemplatesChangedEvent } from '@helmx/protocol'
import { atomicWriteJson, readJsonFileOptional } from '@helmx/env-io'
import type { PlatformWriteOptions } from './providers.js'

export type { PromptTemplate }

/** Host-provided policy hook for template saves (kernel supplies the disabled-model check). */
export interface TemplateSaveHooks {
  /** Reject disabled models before saving (`409 model_disabled`). */
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
}

/** Optional narrow EventHub publish port for emitting `templates.changed`. */
export interface TemplateServiceEvents {
  publish(type: 'templates.changed', payload: TemplatesChangedEvent): unknown
}

function throwValidation(message: string): never {
  throw new HelmxError('validation_error', message, 400)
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
    private readonly options?: PlatformWriteOptions,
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
      // Re-check inside the queue: the host may have turned closed/fatal while this write waited its turn.
      this.options?.assertWritable?.()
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
      // Final re-check after the read/compute, immediately before the atomic write.
      this.options?.assertWritable?.()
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
      // Re-check inside the queue: the host may have turned closed/fatal while this write waited its turn.
      this.options?.assertWritable?.()
      const current = normalizeTemplatesFile(await readJsonFileOptional(this.path))
      const existing = current.find((item) => item.id === id)
      if (existing === undefined) {
        throw new HelmxError('not_found', `template not found: ${id}`, 404, { templateId: id })
      }
      const next = current.filter((item) => item.id !== id)
      // Final re-check after the read/compute, immediately before the atomic write.
      this.options?.assertWritable?.()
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
