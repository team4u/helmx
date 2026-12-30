/** builtin:tiers: semantic model tiers (`tier/<id>`) and reusable preset templates. */
import {
  HELMX_SEARCH_CAPABILITY_ID, HelmxError, MODEL_EXECUTION_MODES, MODEL_TIERS_CAPABILITY_ID, MODEL_TIER_DESCRIPTION_MAX_LENGTH,
  SCHEMA_PRIMITIVES, s, type ModelCatalog, type ModelTiersCapability, type ModelTierSpec,
  type PluginActionSpec, type PluginDefinition, type PluginSearchItem, type PluginSearchProvider,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import type { ActionFields } from './tiers/actions.js'
import { sortTemplates } from './tiers/templates.js'
import { canAccess } from './resource-access.js'
import { catalogManage, catalogRead, checkTier, templateManage, tierManage } from './tiers/access.js'
import { createSerialQueue } from './shared-helpers.js'
import {
  MAX_TIERS_COUNT, MODEL_TIERS_SKILL_ID, TIERS_PLUGIN_ID, TIERS_SCREEN_ID, TIERS_STATE_DOC,
  TIER_TEMPLATE_DESCRIPTION_MAX_LENGTH, TIER_TEMPLATE_NAME_MAX_LENGTH, TIER_THINKING_LEVELS,
  createEmptyTiersState, type TierTemplate, type TierThinkingLevel, type TiersPluginConfig, type TiersStateDoc,
} from './tiers/contracts.js'
import {
  assertRemovedTiersNotInUse, assertTemplateCapacity, assertTemplateId, assertTierId,
  assertTierSpecModelsNotDisabled, findTierReferences, normalizeTemplateMeta, normalizeTierSpec, normalizeTiersRecord,
  projectTierEntries, renderModelTiersCatalogSection, sanitizeStateDoc,
} from './tiers/validation.js'

export {
  TIERS_PLUGIN_ID, TIERS_STATE_DOC, TIERS_SCREEN_ID, MODEL_TIERS_SKILL_ID, TIER_THINKING_LEVELS,
  type TierTemplate, type TiersStateDoc, type TiersPluginConfig, type TierThinkingLevel,
}

const TIER_LABEL = { en: 'Model Tiers', 'zh-CN': '模型档位' } as const
const TIER_SCREEN_TARGET = `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}`
const ID_PROP = s.string({ minLength: 1, maxLength: 63 })
const TIER_SPEC_FIELDS = {
  model: SCHEMA_PRIMITIVES.nonEmptyString,
  thinkingLevel: s.optional(s.string()),
  description: s.optional(s.string({ maxLength: MODEL_TIER_DESCRIPTION_MAX_LENGTH })),
}
const TIER_SPEC_SCHEMA = s.object(TIER_SPEC_FIELDS)
const TIER_ENTRY_SCHEMA = s.object({
  id: s.string(), model: s.string(), thinkingLevel: s.optional(s.string()), description: s.optional(s.string()),
  available: s.boolean(), disabled: s.optional(s.boolean()), thinkingLevels: s.optional(s.array(s.string())),
  executionMode: s.optional(s.enum(MODEL_EXECUTION_MODES)), defaultNodeId: s.optional(s.string()), defaultCwd: s.optional(s.string()),
  turnTrace: s.optional(s.object({ pluginId: SCHEMA_PRIMITIVES.nonEmptyString, liveDoc: SCHEMA_PRIMITIVES.nonEmptyString, archiveDoc: SCHEMA_PRIMITIVES.nonEmptyString })),
})
const TEMPLATE_SCHEMA = s.object({
  id: s.string(), name: s.string(), description: s.optional(s.string()), tiers: s.record(TIER_SPEC_SCHEMA), updatedAt: s.number(),
})
const LIST_OUTPUT_SCHEMA = s.object({
  tiers: s.array(TIER_ENTRY_SCHEMA), templates: s.array(TEMPLATE_SCHEMA), activeTemplate: s.optional(s.string()), autoInjectCatalog: s.boolean(),
})
const SET_INPUT_SCHEMA = s.object({ id: ID_PROP, ...TIER_SPEC_FIELDS })
const ID_FORCE_INPUT_SCHEMA = s.object({ id: ID_PROP, force: s.optional(s.boolean()) })
const REPLACE_INPUT_SCHEMA = s.object({ tiers: s.record(TIER_SPEC_SCHEMA), force: s.optional(s.boolean()) })
const SAVE_TEMPLATE_INPUT_SCHEMA = s.object({
  id: ID_PROP, name: s.string({ minLength: 1, maxLength: TIER_TEMPLATE_NAME_MAX_LENGTH }),
  description: s.optional(s.string({ maxLength: TIER_TEMPLATE_DESCRIPTION_MAX_LENGTH })), tiers: s.optional(s.record(TIER_SPEC_SCHEMA)),
})
const DELETE_TEMPLATE_INPUT_SCHEMA = s.object({ id: ID_PROP })

type TierSearchCandidate =
  | { kind: 'tier'; id: string; spec: ModelTierSpec; description?: string }
  | { kind: 'template'; template: TierTemplate; name: string; active: boolean; description?: string }

export function createTiersPlugin(): PluginDefinition {
  return {
    id: TIERS_PLUGIN_ID,
    name: TIER_LABEL,
    description: {
      en: 'Semantic model tiers (tier/<id>) and reusable preset templates for multi-model collaboration across subagents, workflows, and swarm.',
      'zh-CN': '语义模型档位（tier/<id>）与可复用编制模板：一次定义模型定位，自动服务子代理、工作流与 Swarm 协同。',
    },
    icon: 'layers',
    version: '0.1.0',
    ...resolvePluginClientAssets(TIERS_PLUGIN_ID, 'tiers', 'tiers_plugin_client_missing'),
    definePlugin(ctx) {
      ctx.configSchema(s.object({
        autoInjectCatalog: s.optional(s.boolean({
          default: true,
          'x-helmx': {
            title: { en: 'Auto-inject tier catalog', 'zh-CN': '自动注入档位目录' },
            description: {
              en: 'Inject a concise <available_model_tiers> directory into every turn when usable tiers exist. Disable to rely purely on the model-tiers skill.',
              'zh-CN': '配置了可用档位时在每回合注入精炼的 <available_model_tiers> 目录；关闭后仅通过 model-tiers 技能按需查询。',
            },
          },
        })),
      }))

      const stateDoc = ctx.doc<TiersStateDoc>(TIERS_STATE_DOC, createEmptyTiersState())
      const meta = ctx.doc('meta', { rev: 0 }, { public: true, durable: false })
      const tierChangeListeners = new Set<() => Promise<void> | void>()
      const writeQueue = createSerialQueue()
      let snapshot: TiersStateDoc | undefined
      const readState = (): TiersStateDoc => (snapshot ??= sanitizeStateDoc(stateDoc.get()))
      const visibleTiers = (tiers: TiersStateDoc['tiers'], conversationId?: number) => Object.fromEntries(
        Object.entries(tiers).filter(([id]) => canAccess(() => checkTier(ctx.host, id, 'read', conversationId))),
      )
      const checkTemplate = (tpl: TierTemplate, conversationId?: number) => {
        ctx.host.assertResourceAccess(templateManage.resolve(tpl, {}), 'read', conversationId)
        for (const id of Object.keys(tpl.tiers)) checkTier(ctx.host, id, 'read', conversationId)
      }
      const visibleState = (conversationId?: number) => {
        const { tiers, templates, activeTemplate } = readState()
        const visible = Object.fromEntries(Object.entries(templates).filter(([, tpl]) => canAccess(() => checkTemplate(tpl, conversationId))))
        return { tiers: visibleTiers(tiers, conversationId), templates: visible,
          activeTemplate: activeTemplate && Object.hasOwn(visible, activeTemplate) ? activeTemplate : undefined }
      }
      const autoInjectEnabled = (): boolean => (ctx.getConfig() as Partial<TiersPluginConfig>).autoInjectCatalog !== false
      const notifyTiersChanged = async (): Promise<void> => { for (const listener of [...tierChangeListeners]) await listener() }
      const persist = async (next: TiersStateDoc, check: () => void, notifyTiers = true): Promise<void> => {
        check()
        stateDoc.set(next)
        snapshot = next
        try { await stateDoc.flush() } catch (err) { snapshot = undefined; throw err }
        meta.update(({ rev }) => ({ rev: rev + 1 }))
        if (notifyTiers) await notifyTiersChanged()
      }

      ctx.provide<ModelTiersCapability>(MODEL_TIERS_CAPABILITY_ID, {
        getTiers: () => visibleTiers(readState().tiers),
        onChanged: (listener) => { tierChangeListeners.add(listener); return () => { tierChangeListeners.delete(listener) } },
      })

      const buildListPayload = (catalog: ModelCatalog) => {
        const state = visibleState()
        return {
          tiers: projectTierEntries(state.tiers, catalog),
          templates: sortTemplates(state.templates),
          ...(state.activeTemplate ? { activeTemplate: state.activeTemplate } : {}),
          autoInjectCatalog: autoInjectEnabled(),
        }
      }

      function mutate<I, O>(spec: ActionFields<I, O> & { resource: NonNullable<PluginActionSpec<NoInfer<I>, O>['resource']> },
        run: (input: I, current: TiersStateDoc, check: () => void) => Promise<NoInfer<O>>) {
        ctx.action<I, O>({ ...spec, exposeToPrompt: false, handler(input, caller) {
          const delegation = ctx.host.captureDelegation()
          const target = spec.resource.resolve(input, caller)
          const check = () => ctx.host.assertResourceAccess(target, 'manage')
          return writeQueue.enqueue(() => ctx.host.withDelegation(delegation, async () => {
            check()
            const result = await run(input, readState(), check)
            ctx.host.assertResourceAccess(target, 'read')
            return result
          }))
        } })
      }

      const saveTemplates = async (templates: TiersStateDoc['templates'], check: () => void, activeTemplate?: string) => {
        await persist({ tiers: readState().tiers, templates, ...(activeTemplate ? { activeTemplate } : {}) }, check, false)
        return sortTemplates(visibleState().templates)
      }
      const checkProfile = (id: string) => ctx.host.assertResourceAccess([{ provider: 'core:profiles', kind: 'profile', id }], 'read')
      const loadReferences = () => Promise.all([ctx.host.listModels(), ctx.host.profiles.list()])
      const applyRoster = async (current: TiersStateDoc, nextTiers: Record<string, ModelTierSpec>, check: () => void, force?: boolean, activeTemplate?: string) => {
        const removed = new Set(Object.keys(current.tiers).filter((id) => !Object.hasOwn(nextTiers, id)))
        const checkRoster = () => {
          check()
          if (activeTemplate) ctx.host.assertResourceAccess(catalogManage.resolve(), 'manage')
          for (const id of [...removed, ...Object.keys(nextTiers)]) checkTier(ctx.host, id, 'manage')
        }
        checkRoster()
        const [catalog, profiles] = await loadReferences()
        checkRoster()
        for (const spec of Object.values(nextTiers)) assertTierSpecModelsNotDisabled(catalog, spec)
        assertRemovedTiersNotInUse(removed, catalog, profiles, checkProfile, force)
        await persist({ tiers: nextTiers, templates: current.templates, ...(activeTemplate ? { activeTemplate } : {}) }, checkRoster)
        return buildListPayload(catalog)
      }

      ctx.service({
        id: 'tiers-runtime',
        async start() {
          snapshot = sanitizeStateDoc(stateDoc.get())
          await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
            pluginId: TIERS_PLUGIN_ID, skillId: MODEL_TIERS_SKILL_ID, relativeDir: 'tiers/skill', missingErrorCode: 'tiers_skill_asset_missing',
          }))
          if (Object.keys(readState().tiers).length > 0) await notifyTiersChanged()
        },
        async stop() { await writeQueue.drain(); snapshot = undefined },
        async inUse() {
          if (Object.keys(readState().tiers).length === 0) return []
          return findTierReferences(...await loadReferences())
        },
      })

      ctx.hook.onBeforeTurn(async (turn) => {
        if (!autoInjectEnabled()) return { action: 'continue' }
        const id = turn.conversation.id
        if (!Object.keys(readState().tiers).length || !canAccess(() => ctx.host.assertResourceAccess(catalogRead.resolve(), 'read', id))) return { action: 'continue' }
        const catalog = await ctx.host.listModels()
        const text = renderModelTiersCatalogSection(projectTierEntries(visibleTiers(readState().tiers, id), catalog))
        return text ? { action: 'transform', value: { ...turn, sections: [...turn.sections, { id: 'tiers.catalog', text }] } } : { action: 'continue' }
      })

      ctx.action({
        resource: catalogRead, exposeToPrompt: false,
        id: 'list', description: 'List active semantic model tiers (with live availability) and saved preset templates',
        idempotent: true, inputSchema: SCHEMA_PRIMITIVES.emptyObject, outputSchema: LIST_OUTPUT_SCHEMA,
        handler: async () => {
          ctx.host.assertResourceAccess(catalogRead.resolve(), 'read')
          const catalog = await ctx.host.listModels()
          ctx.host.assertResourceAccess(catalogRead.resolve(), 'read')
          return buildListPayload(catalog)
        },
      })

      mutate({
        resource: tierManage, id: 'set', description: 'Create or update one semantic model tier binding (e.g. fast -> anthropic/claude-haiku)',
        inputSchema: SET_INPUT_SCHEMA, outputSchema: s.object({ tier: TIER_ENTRY_SCHEMA, tiers: s.array(TIER_ENTRY_SCHEMA) }),
      }, async ({ id: rawId, ...binding }, cur, check) => {
        const id = assertTierId(rawId)
        const spec = normalizeTierSpec(binding)
        const catalog = await ctx.host.listModels()
        check()
        assertTierSpecModelsNotDisabled(catalog, spec)
        if (!Object.hasOwn(cur.tiers, id) && Object.keys(cur.tiers).length >= MAX_TIERS_COUNT) {
          throw new HelmxError('validation_error', `At most ${MAX_TIERS_COUNT} model tiers are allowed`, 400, { maxTiers: MAX_TIERS_COUNT })
        }
        const nextTiers = { ...cur.tiers, [id]: spec }
        await persist({ tiers: nextTiers, templates: cur.templates }, check)
        const tiers = projectTierEntries(visibleTiers(nextTiers), catalog)
        return { tier: tiers.find((e) => e.id === id)!, tiers }
      })

      mutate({
        resource: tierManage, id: 'remove', description: 'Delete a model tier binding (rejects with 409 model_tier_in_use if referenced unless force: true)',
        inputSchema: ID_FORCE_INPUT_SCHEMA, outputSchema: s.object({ removed: s.string(), tiers: s.array(TIER_ENTRY_SCHEMA) }),
      }, async (input, cur, check) => {
        const id = assertTierId(input.id)
        if (!Object.hasOwn(cur.tiers, id)) throw new HelmxError('model_tier_not_found', `Model tier '${id}' does not exist`, 404, { id })
        const [catalog, profiles] = await loadReferences()
        check()
        assertRemovedTiersNotInUse(new Set([id]), catalog, profiles, checkProfile, input.force)
        const nextTiers = { ...cur.tiers }
        delete nextTiers[id]
        await persist({ tiers: nextTiers, templates: cur.templates }, check)
        return { removed: id, tiers: projectTierEntries(visibleTiers(nextTiers), catalog) }
      })

      mutate({
        resource: catalogManage, id: 'replace', description: 'Atomically replace the entire active model tiers table',
        inputSchema: REPLACE_INPUT_SCHEMA, outputSchema: LIST_OUTPUT_SCHEMA,
      }, (input, cur, check) => applyRoster(cur, normalizeTiersRecord(input.tiers), check, input.force))

      mutate({
        resource: templateManage, id: 'save_template', cli: { command: ['tiers', 'save-template'] },
        description: 'Save a reusable tier preset template (defaults to snapshotting active tiers when tiers is omitted)',
        inputSchema: SAVE_TEMPLATE_INPUT_SCHEMA,
        outputSchema: s.object({ template: TEMPLATE_SCHEMA, templates: s.array(TEMPLATE_SCHEMA) }),
      }, async (input, cur, check) => {
        const id = assertTemplateId(input.id)
        const meta = normalizeTemplateMeta(input)
        assertTemplateCapacity(cur.templates, id)
        const sourceTiers = input.tiers !== undefined ? normalizeTiersRecord(input.tiers) : cur.tiers
        if (Object.keys(sourceTiers).length === 0) {
          throw new HelmxError('validation_error', 'Cannot save an empty tier template: configure at least one tier first or pass tiers explicitly', 400)
        }
        const template: TierTemplate = { id, ...meta, tiers: sourceTiers, updatedAt: Date.now() }
        if (Object.hasOwn(cur.templates, id)) checkTemplate(cur.templates[id]!)
        const nextTemplates = { ...cur.templates, [id]: template }
        const activeTemplate = input.tiers === undefined ? id : cur.activeTemplate
        checkTemplate(template)
        const templates = await saveTemplates(nextTemplates, check, activeTemplate)
        checkTemplate(template)
        return { template, templates }
      })

      mutate({
        resource: templateManage, id: 'apply_template', cli: { command: ['tiers', 'apply-template'] },
        description: 'Switch the active model tiers roster to a saved preset template in one step',
        inputSchema: ID_FORCE_INPUT_SCHEMA, outputSchema: LIST_OUTPUT_SCHEMA,
      }, async (input, cur, check) => {
        const id = assertTemplateId(input.id)
        const tpl = Object.hasOwn(cur.templates, id) ? cur.templates[id] : undefined
        if (!tpl) throw new HelmxError('tier_template_not_found', `Tier template '${id}' does not exist`, 404, { id })
        return applyRoster(cur, normalizeTiersRecord(tpl.tiers), check, input.force, id)
      })

      mutate({
        resource: templateManage, id: 'delete_template', cli: { command: ['tiers', 'delete-template'] },
        description: 'Delete a saved tier preset template (does not affect currently active tiers)',
        inputSchema: DELETE_TEMPLATE_INPUT_SCHEMA,
        outputSchema: s.object({ deleted: s.string(), templates: s.array(TEMPLATE_SCHEMA) }),
      }, async (input, cur, check) => {
        const id = assertTemplateId(input.id)
        if (!Object.hasOwn(cur.templates, id)) throw new HelmxError('tier_template_not_found', `Tier template '${id}' does not exist`, 404, { id })
        checkTemplate(cur.templates[id]!)
        const nextTemplates = { ...cur.templates }
        delete nextTemplates[id]
        return { deleted: id, templates: await saveTemplates(nextTemplates, check, cur.activeTemplate === id ? undefined : cur.activeTemplate) }
      })

      const redactLine = (v: string | undefined): string | undefined => (v !== undefined ? compactOneLine(ctx.host.redact(v)) : undefined)
      const tierCand = (id: string, spec: ModelTierSpec): TierSearchCandidate => ({ kind: 'tier', id, spec, description: redactLine(spec.description) })
      const tplCand = (template: TierTemplate, active: boolean): TierSearchCandidate => ({
        kind: 'template', template, name: redactLine(template.name) ?? template.id, active, description: redactLine(template.description),
      })
      const toSearchItem = (entry: TierSearchCandidate, score: number): PluginSearchItem => {
        if (entry.kind === 'tier') {
          const model = ctx.host.redact(entry.spec.model)
          const subtitle = entry.description !== undefined ? compactOneLine(`${model} · ${entry.description}`) : model
          return {
            id: `tier:${entry.id}`, kind: 'resource', title: `tier/${entry.id}`, ...(subtitle !== undefined ? { subtitle } : {}),
            breadcrumb: [TIER_LABEL], icon: 'layers', target: `${TIER_SCREEN_TARGET}?edit=${encodeURIComponent(entry.id)}`, score,
          }
        }
        const { template, name, active, description } = entry
        const detail = description ?? (Object.keys(template.tiers).map((tid) => `tier/${tid}`).join(', ') || undefined)
        const subtitle = detail !== undefined ? compactOneLine(`${template.id} · ${detail}`) : template.id
        return {
          id: `template:${template.id}`, kind: 'resource', title: name, ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [TIER_LABEL, { en: 'Templates', 'zh-CN': '模板' }], icon: 'layers',
          badge: active ? { en: 'Active', 'zh-CN': '当前生效' } : { en: 'Template', 'zh-CN': '模板' },
          target: `${TIER_SCREEN_TARGET}?tab=templates`, score,
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: TIER_LABEL, icon: 'layers', surfaces: ['models'] },
        search(input, signal) {
          if (signal.aborted) return []
          const state = visibleState(input.conversationId)
          return rankSearchCandidates<TierSearchCandidate, PluginSearchItem>({
            query: input.query, limit: input.limit, signal,
            items: [
              ...Object.entries(state.tiers).map(([id, spec]) => tierCand(id, spec)),
              ...sortTemplates(state.templates).map((tpl) => tplCand(tpl, state.activeTemplate === tpl.id)),
            ],
            fields: (entry) => entry.kind === 'tier'
              ? { primary: [`tier/${entry.id}`, entry.id], secondary: [ctx.host.redact(entry.spec.model), entry.description, entry.spec.thinkingLevel], keywords: ['tier', 'tiers', 'model', 'routing', 'fallback', '档位', '模型档位', '模型分级'] }
              : {
                  primary: [entry.name, entry.template.id],
                  secondary: [entry.description, ...Object.keys(entry.template.tiers), ...Object.keys(entry.template.tiers).map((tid) => `tier/${tid}`), ...Object.values(entry.template.tiers).map((spec) => ctx.host.redact(spec.model))],
                  keywords: ['template', 'preset', 'tier', 'tiers', '模板', '档位模板'],
                },
            tieBreaker: (entry) => `${entry.kind}:${entry.kind === 'tier' ? entry.id : entry.template.id}`,
            toResult: toSearchItem,
          })
        },
        suggest(input, signal) {
          const maxResults = signal.aborted ? 0 : normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const state = visibleState(input.conversationId)
          const ordered: TierSearchCandidate[] = []
          if (state.activeTemplate !== undefined && Object.hasOwn(state.templates, state.activeTemplate)) {
            ordered.push(tplCand(state.templates[state.activeTemplate]!, true))
          }
          for (const [id, spec] of Object.entries(state.tiers).sort(([a], [b]) => a.localeCompare(b))) {
            if (signal.aborted) return []
            ordered.push(tierCand(id, spec))
          }
          return ordered.slice(0, maxResults).map((item, idx) => toSearchItem(item, descendingSuggestScore(idx)))
        },
      })

      ctx.ui.sidebarItem({ id: 'tiers-manager', label: TIER_LABEL, icon: 'layers', target: TIER_SCREEN_TARGET, order: 18 })
      ctx.ui.screen({
        id: TIERS_SCREEN_ID, label: TIER_LABEL, icon: 'layers',
        description: { en: 'Configure semantic model tiers (tier/<id>) and reusable preset templates.', 'zh-CN': '配置语义模型档位（tier/<id>）与可一键切换的编制模板。' },
        keywords: ['tier', 'tiers', 'model', 'models', 'routing', 'fallback', 'template', '档位', '模型分级', '模型档位', '编制模板'],
        client: { module: 'manager.tsx', export: 'TiersManagerScreen' },
      })
      ctx.ui.command({
        id: 'tiers-create', icon: 'layers', target: `${TIER_SCREEN_TARGET}?create=1`,
        title: { en: 'Create Model Tier', 'zh-CN': '新建模型档位' },
        description: { en: 'Open the drawer to bind a new semantic model tier (tier/<id>).', 'zh-CN': '打开抽屉新建语义模型档位（tier/<id>）绑定。' },
        keywords: ['tier', 'create', 'new', 'add', 'model', 'routing', 'fallback', '档位', '新建档位', '模型分级'],
      })
    },
  }
}
