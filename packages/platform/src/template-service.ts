/**
 * TemplateService (`@helmx/platform`): manages `<dataDir>/templates.json` for global prompt templates.
 */
import {
  assertTemplateId,
  GLOBAL_TEMPLATES_MAX_ITEMS,
  HelmxError,
  isJsonObject,
  validatePromptTemplate,
  type PromptTemplate,
  type TemplatesChangedEvent,
} from '@helmx/protocol'
import { assertModelPresetEnabled, CatalogStore, type PlatformWriteOptions } from './write-guard.js'

export type { PromptTemplate }

export interface TemplateSaveHooks {
  readonly assertModelEnabled?: (providerId: string, modelId: string) => void
}

export interface TemplateServiceEvents {
  publish(type: 'templates.changed', payload: TemplatesChangedEvent): unknown
}

function normalizeTemplatesFile(list: unknown[]): PromptTemplate[] {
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
  private readonly store: CatalogStore<PromptTemplate>

  constructor(dataDir: string, private readonly events?: TemplateServiceEvents, options: PlatformWriteOptions = {}) {
    this.store = new CatalogStore(dataDir, 'templates', options, normalizeTemplatesFile)
  }

  list(): Promise<PromptTemplate[]> {
    return this.store.read()
  }

  async get(id: string): Promise<PromptTemplate | undefined> {
    assertTemplateId(id)
    return (await this.list()).find((tpl) => tpl.id === id)
  }

  async save(id: string, input: unknown, hooks?: TemplateSaveHooks): Promise<PromptTemplate> {
    this.store.check()
    assertTemplateId(id)
    if (!isJsonObject(input)) throw new HelmxError('validation_error', 'template body must be a JSON object', 400)
    if (Object.hasOwn(input, 'id') && input['id'] !== id) {
      throw new HelmxError('validation_error', 'body.id (when provided) must match the path parameter', 400)
    }
    const template = validatePromptTemplate(input, { idOverride: id })
    assertModelPresetEnabled(template.model, hooks?.assertModelEnabled)

    await this.store.mutate((current) => {
      const idx = current.findIndex((item) => item.id === id)
      if (idx === -1 && current.length >= GLOBAL_TEMPLATES_MAX_ITEMS) {
        throw new HelmxError('validation_error', `global templates limit reached (at most ${GLOBAL_TEMPLATES_MAX_ITEMS} items)`, 400)
      }
      current[idx < 0 ? current.length : idx] = template
    })

    this.events?.publish('templates.changed', { type: 'templates.changed', template })
    return template
  }

  async delete(id: string): Promise<void> {
    this.store.check()
    assertTemplateId(id)
    const removed = await this.store.remove(id, () => new HelmxError('not_found', `template not found: ${id}`, 404, { templateId: id }))
    this.events?.publish('templates.changed', { type: 'templates.changed', template: removed, removed: true })
  }
}
