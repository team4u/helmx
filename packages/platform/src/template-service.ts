/**
 * TemplateService (`@helmx/platform`): manages `<dataDir>/templates.json` for global prompt templates.
 */
import { join } from 'node:path'
import {
  assertTemplateId,
  GLOBAL_TEMPLATES_MAX_ITEMS,
  HelmxError,
  isJsonObject,
  validatePromptTemplate,
  type PromptTemplate,
  type TemplatesChangedEvent,
} from '@helmx/protocol'
import { assertModelPresetEnabled, LockedJsonStore, WriteGuard, type PlatformWriteOptions } from './write-guard.js'

export type { PromptTemplate }

export interface TemplateSaveHooks {
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
}

export interface TemplateServiceEvents {
  publish(type: 'templates.changed', payload: TemplatesChangedEvent): unknown
}

function normalizeTemplatesFile(raw: unknown): PromptTemplate[] {
  if (raw === undefined) return []
  if (!isJsonObject(raw)) throw new Error('templates.json structure is invalid (expected an object)')
  const list = raw['templates']
  if (list === undefined) return []
  if (!Array.isArray(list)) throw new Error('templates.json templates field must be an array')
  if (list.length > GLOBAL_TEMPLATES_MAX_ITEMS) {
    throw new Error(`templates.json exceeds maximum capacity of ${GLOBAL_TEMPLATES_MAX_ITEMS} items`)
  }
  const seen = new Set<string>()
  return list.map((item) => {
    const tpl = validatePromptTemplate(item, { fail: (msg) => { throw new Error(msg) } })
    if (seen.has(tpl.id)) throw new Error(`templates.json contains duplicate template id '${tpl.id}'`)
    seen.add(tpl.id)
    return tpl
  })
}

export class TemplateService {
  private readonly store: LockedJsonStore<PromptTemplate[]>
  private readonly guard: WriteGuard

  constructor(dataDir: string, private readonly events?: TemplateServiceEvents, options: PlatformWriteOptions = {}) {
    this.guard = new WriteGuard(options)
    this.store = new LockedJsonStore({
      path: join(dataDir, 'templates.json'),
      guard: this.guard,
      normalize: normalizeTemplatesFile,
    })
  }

  list(): Promise<PromptTemplate[]> {
    return this.store.read()
  }

  async get(id: string): Promise<PromptTemplate | undefined> {
    assertTemplateId(id)
    return (await this.list()).find((tpl) => tpl.id === id)
  }

  async save(id: string, input: unknown, hooks?: TemplateSaveHooks): Promise<PromptTemplate> {
    this.guard.check()
    assertTemplateId(id)
    if (!isJsonObject(input)) throw new HelmxError('validation_error', 'template body must be a JSON object', 400)
    if (Object.hasOwn(input, 'id') && input['id'] !== id) {
      throw new HelmxError('validation_error', 'body.id (when provided) must match the path parameter', 400)
    }
    const template = validatePromptTemplate(input, { idOverride: id })
    assertModelPresetEnabled(template.model, hooks?.assertModelEnabled)

    const saved = await this.store.mutate((current) => {
      const idx = current.findIndex((item) => item.id === id)
      if (idx === -1 && current.length >= GLOBAL_TEMPLATES_MAX_ITEMS) {
        throw new HelmxError('validation_error', `global templates limit reached (at most ${GLOBAL_TEMPLATES_MAX_ITEMS} items)`, 400)
      }
      const next = idx !== -1 ? current.map((item, i) => (i === idx ? template : item)) : [...current, template]
      return { next: { templates: next }, result: template }
    })

    this.events?.publish('templates.changed', { type: 'templates.changed', template: saved } satisfies TemplatesChangedEvent)
    return saved
  }

  async delete(id: string): Promise<void> {
    this.guard.check()
    assertTemplateId(id)
    const removed = await this.store.mutate((current) => {
      const existing = current.find((item) => item.id === id)
      if (existing === undefined) {
        throw new HelmxError('not_found', `template not found: ${id}`, 404, { templateId: id })
      }
      return { next: { templates: current.filter((item) => item.id !== id) }, result: existing }
    })

    this.events?.publish('templates.changed', { type: 'templates.changed', template: removed, removed: true } satisfies TemplatesChangedEvent)
  }
}
