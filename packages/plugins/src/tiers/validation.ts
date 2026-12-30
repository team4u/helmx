/** Pure validation, reference checks, state sanitization, and prompt catalog rendering for builtin:tiers. */
import {
  HelmxError, MODEL_TIER_DESCRIPTION_MAX_LENGTH, MODEL_TIER_PREFIX, escapeXml, isValidModelTierId, parseModelTierRef,
  type ModelCatalog, type ModelTierCatalogEntry, type ModelTierSpec, type PluginInUseItem, type Profile,
} from '@helmx/protocol'
import {
  MAX_TEMPLATES_COUNT, MAX_TIERS_COUNT, TIER_TEMPLATE_DESCRIPTION_MAX_LENGTH, TIER_TEMPLATE_ID_PATTERN,
  TIER_TEMPLATE_NAME_MAX_LENGTH, TIER_THINKING_LEVELS, type TierTemplate, type TiersStateDoc,
} from './contracts.js'

const VALID_THINKING_SET: ReadonlySet<string> = new Set(TIER_THINKING_LEVELS)
const ALLOWED_SPEC_KEYS: ReadonlySet<string> = new Set(['model', 'thinkingLevel', 'description'])
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

function assertSlugId(raw: unknown, label: string, test: (id: string) => boolean): string {
  if (typeof raw !== 'string') throw new HelmxError('validation_error', `${label} ID must be a string`, 400)
  const id = raw.trim()
  if (!test(id)) {
    throw new HelmxError('validation_error', `Invalid ${label.toLowerCase()} ID '${raw}': use 1-63 lowercase letters, digits, '-' or '_'`, 400, { id: raw })
  }
  return id
}

function normalizeOptionalText(raw: unknown, field: string, maxLength: number): string | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new HelmxError('validation_error', `${field} must be a string`, 400)
  const trimmed = raw.trim()
  if (trimmed.length > maxLength) {
    throw new HelmxError('validation_error', `${field} exceeds maximum length of ${maxLength} characters`, 400, { maxLength })
  }
  return trimmed || undefined
}

export const assertTierId = (raw: unknown): string => assertSlugId(raw, 'Tier', isValidModelTierId)
export const assertTemplateId = (raw: unknown): string => assertSlugId(raw, 'Template', (id) => TIER_TEMPLATE_ID_PATTERN.test(id))

export function assertConcreteModelRef(raw: unknown, field = 'model'): string {
  if (typeof raw !== 'string') throw new HelmxError('validation_error', `${field} must be a 'provider/model' string`, 400)
  const model = raw.trim()
  const slash = model.indexOf('/')
  if (slash <= 0 || slash >= model.length - 1 || /\s/.test(model)) {
    throw new HelmxError('validation_error', `${field} must be in 'provider/model' format: ${raw}`, 400, { model: raw })
  }
  if (model.slice(0, slash) === MODEL_TIER_PREFIX) {
    throw new HelmxError('validation_error', `Tier target cannot reference another tier ('${model}'); choose a concrete 'provider/model'`, 400, { model })
  }
  return model
}

export function normalizeTierSpec(raw: unknown, tierId?: string): ModelTierSpec {
  if (!isRecord(raw)) throw new HelmxError('validation_error', `Tier '${tierId ?? ''}' definition must be an object`, 400)
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_SPEC_KEYS.has(key)) throw new HelmxError('validation_error', `Unsupported property '${key}' on model tier specification`, 400, { field: key })
  }
  const model = assertConcreteModelRef(raw.model, tierId ? `tiers.${tierId}.model` : 'model')
  const thinkingLevel = normalizeOptionalText(raw.thinkingLevel, 'thinkingLevel', 32)
  if (thinkingLevel !== undefined && !VALID_THINKING_SET.has(thinkingLevel)) {
    throw new HelmxError('validation_error', `Invalid thinkingLevel '${thinkingLevel}'; valid values: ${TIER_THINKING_LEVELS.join(' | ')}`, 400, { thinkingLevel })
  }
  const description = normalizeOptionalText(raw.description, 'description', MODEL_TIER_DESCRIPTION_MAX_LENGTH)
  return { model, ...(thinkingLevel ? { thinkingLevel } : {}), ...(description ? { description } : {}) }
}

export function normalizeTiersRecord(raw: unknown): Record<string, ModelTierSpec> {
  if (!isRecord(raw)) throw new HelmxError('validation_error', 'tiers must be an object mapping tierId -> { model, thinkingLevel?, description? }', 400)
  const entries = Object.entries(raw)
  if (entries.length > MAX_TIERS_COUNT) {
    throw new HelmxError('validation_error', `At most ${MAX_TIERS_COUNT} model tiers are allowed`, 400, { maxTiers: MAX_TIERS_COUNT })
  }
  const out: Record<string, ModelTierSpec> = {}
  for (const [rawId, spec] of entries) {
    const id = assertTierId(rawId)
    out[id] = normalizeTierSpec(spec, id)
  }
  return out
}

export function normalizeTemplateMeta(input: { name: unknown; description?: unknown }): { name: string; description?: string } {
  const name = normalizeOptionalText(input.name, 'Template name', TIER_TEMPLATE_NAME_MAX_LENGTH)
  if (!name) throw new HelmxError('validation_error', 'Template name must be a non-empty string', 400)
  const description = normalizeOptionalText(input.description, 'Template description', TIER_TEMPLATE_DESCRIPTION_MAX_LENGTH)
  return { name, ...(description ? { description } : {}) }
}

export function sanitizeStateDoc(raw: unknown): TiersStateDoc {
  if (!isRecord(raw)) return { tiers: {}, templates: {} }
  const tiers: Record<string, ModelTierSpec> = {}
  if (isRecord(raw.tiers)) {
    for (const [id, spec] of Object.entries(raw.tiers)) {
      if (!isValidModelTierId(id)) continue
      try { tiers[id] = normalizeTierSpec(spec, id) } catch { /* skip corrupted entry */ }
    }
  }
  const templates: Record<string, TierTemplate> = {}
  if (isRecord(raw.templates)) {
    for (const [id, tpl] of Object.entries(raw.templates)) {
      if (!TIER_TEMPLATE_ID_PATTERN.test(id) || !isRecord(tpl) || typeof tpl.name !== 'string' || !tpl.name.trim()) continue
      try {
        const desc = typeof tpl.description === 'string' ? tpl.description.trim().slice(0, TIER_TEMPLATE_DESCRIPTION_MAX_LENGTH) : ''
        templates[id] = {
          id,
          name: tpl.name.trim().slice(0, TIER_TEMPLATE_NAME_MAX_LENGTH),
          ...(desc ? { description: desc } : {}),
          tiers: normalizeTiersRecord(tpl.tiers ?? {}),
          updatedAt: typeof tpl.updatedAt === 'number' && Number.isFinite(tpl.updatedAt) ? tpl.updatedAt : 0,
        }
      } catch { /* skip corrupted template */ }
    }
  }
  const activeTemplate = typeof raw.activeTemplate === 'string' && Object.hasOwn(templates, raw.activeTemplate) ? raw.activeTemplate : undefined
  return { tiers, templates, ...(activeTemplate ? { activeTemplate } : {}) }
}

export function assertTemplateCapacity(templates: Readonly<Record<string, TierTemplate>>, incomingId: string): void {
  if (!Object.hasOwn(templates, incomingId) && Object.keys(templates).length >= MAX_TEMPLATES_COUNT) {
    throw new HelmxError('validation_error', `At most ${MAX_TEMPLATES_COUNT} saved templates are allowed`, 400, { maxTemplates: MAX_TEMPLATES_COUNT })
  }
}

export function assertTargetModelNotDisabled(catalog: ModelCatalog, modelRef: string): void {
  const slash = modelRef.indexOf('/')
  if (slash <= 0 || slash >= modelRef.length - 1) return
  const entry = catalog.models.find((m) => m.provider === modelRef.slice(0, slash) && m.modelId === modelRef.slice(slash + 1))
  if (entry?.disabled === true) {
    throw new HelmxError('model_disabled', `Target model '${modelRef}' is disabled; re-enable it before binding a tier to it`, 409, { model: modelRef })
  }
}

export const assertTierSpecModelsNotDisabled = (catalog: ModelCatalog, spec: ModelTierSpec): void =>
  assertTargetModelNotDisabled(catalog, spec.model)

export function findTierReferences(
  catalog: Pick<ModelCatalog, 'defaultModel' | 'defaultCompactionModel'>,
  profiles: ReadonlyArray<Pick<Profile, 'id' | 'name' | 'model'>>,
  targetTierIds?: ReadonlySet<string>,
): PluginInUseItem[] {
  const refs: PluginInUseItem[] = []
  const check = (model: string | undefined, kind: string, idOf: (tid: string) => string, labelOf: (tid: string) => string): void => {
    const tid = model !== undefined ? parseModelTierRef(model) : undefined
    if (tid !== undefined && (targetTierIds === undefined || targetTierIds.has(tid))) refs.push({ kind, id: idOf(tid), label: labelOf(tid) })
  }
  check(catalog.defaultModel, 'model_default', (t) => `${MODEL_TIER_PREFIX}/${t}`, (t) => `Global defaultModel references ${MODEL_TIER_PREFIX}/${t}`)
  check(catalog.defaultCompactionModel, 'compaction_model', (t) => `${MODEL_TIER_PREFIX}/${t}`, (t) => `Global defaultCompactionModel references ${MODEL_TIER_PREFIX}/${t}`)
  for (const p of profiles) check(p.model, 'profile', () => p.id, (t) => `Profile '${p.id}' references ${MODEL_TIER_PREFIX}/${t}`)
  return refs
}

export function assertRemovedTiersNotInUse(
  removedTierIds: ReadonlySet<string>,
  catalog: Pick<ModelCatalog, 'defaultModel' | 'defaultCompactionModel'>,
  profiles: ReadonlyArray<Pick<Profile, 'id' | 'name' | 'model'>>,
  checkProfile: (id: string) => void,
  force?: boolean,
): void {
  if (force === true || removedTierIds.size === 0) return
  const refs = findTierReferences(catalog, profiles, removedTierIds)
  if (refs.length > 0) {
    for (const ref of refs) if (ref.kind === 'profile') checkProfile(ref.id)
    throw new HelmxError('model_tier_in_use', `Cannot remove model tier(s) still referenced by active settings: ${refs.map((r) => r.label).join('; ')}`, 409, { references: refs })
  }
}

export function projectTierEntries(tiers: Readonly<Record<string, ModelTierSpec>>, catalog: ModelCatalog): ModelTierCatalogEntry[] {
  const modelMap = new Map(catalog.models.map((m) => [`${m.provider}/${m.modelId}`, m]))
  return Object.entries(tiers).map(([id, spec]) => {
    const entry = modelMap.get(spec.model)
    const thinkingLevels = catalog.thinkingLevels[spec.model]
    const disabled = entry?.disabled === true
    return {
      id,
      model: spec.model,
      ...(spec.thinkingLevel ? { thinkingLevel: spec.thinkingLevel } : {}),
      ...(spec.description ? { description: spec.description } : {}),
      available: entry !== undefined && entry.available === true && !disabled,
      ...(disabled ? { disabled: true } : {}),
      ...(thinkingLevels ? { thinkingLevels } : {}),
      ...(entry?.executionMode === 'agent_turn' ? { executionMode: entry.executionMode } : {}),
      ...(entry?.defaultNodeId !== undefined ? { defaultNodeId: entry.defaultNodeId } : {}),
      ...(entry?.defaultCwd !== undefined ? { defaultCwd: entry.defaultCwd } : {}),
      ...(entry?.turnTrace !== undefined ? { turnTrace: entry.turnTrace } : {}),
    }
  })
}

export function renderModelTiersCatalogSection(entries: ReadonlyArray<ModelTierCatalogEntry>): string | undefined {
  const usable = entries.filter((e) => e.available && e.disabled !== true)
  if (usable.length === 0) return undefined
  return [
    '<available_model_tiers>',
    'Configured model tiers (pass model="tier/<id>", never agentType or profileId; omit effort to inherit preset):',
    'Tiers describe model capability and cost, not task ownership. Choose a tier that fits the task; decide whether to delegate independently. Do not delegate solely because another tier is a better fit.',
    ...usable.map((t) => `<tier id="${escapeXml(`${MODEL_TIER_PREFIX}/${t.id}`)}"${t.thinkingLevel ? ` effort="${escapeXml(t.thinkingLevel)}"` : ''}>${escapeXml(t.description || t.model)}</tier>`),
    'Load the "model-tiers" skill on demand for tier selection or collaboration that has a clear benefit.',
    '</available_model_tiers>',
  ].join('\n')
}
