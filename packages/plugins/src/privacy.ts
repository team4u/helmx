import {
  CONTENT_PROTECTION_CAPABILITY_ID, HelmxError, MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  checkSchema, isConversationArchived, s, type ContentProtection, type PluginDefinition, type ModelProviderSummary,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { CONTEXT_RECEIPT_DETAIL_SLOT } from './context-receipt/detail-slot.js'
import { fixedResource } from './resource-access.js'
import { historyChain, privacyAccess, rules } from './privacy/access.js'
import { asConversationEntryEvent, asDeletedConversationId, createSerialQueue, resolveConversationTarget } from './shared-helpers.js'
import { confirmUse } from './privacy/approval.js'
import {
  PRIVACY_PLUGIN_ID, configSchema, defaults, historySchema, previewSchema, settingsSchema, savedSchema, type PrivacyRecord,
} from './privacy/contracts.js'
import { compilePolicy, endpointPin, preview, PrivacyProtection, type StoredPrivacyValues } from './privacy/protection.js'

export { PRIVACY_PLUGIN_ID }
const configKey = 'rules'
const label = { en: 'Privacy masking', 'zh-CN': '隐私掩码' }

export function createPrivacyPlugin(): PluginDefinition {
  return {
    id: PRIVACY_PLUGIN_ID, name: label, icon: 'shield', version: '0.1.0', protectsContent: true, enabledByDefault: false,
    description: {
      en: 'Mask sensitive text in conversations and control what each model provider receives.',
      'zh-CN': '保护会话中的敏感文本，按供应商控制模型收到的内容。',
    },
    ...resolvePluginClientAssets(PRIVACY_PLUGIN_ID, 'privacy', 'privacy_client_missing'),
    definePlugin(ctx) {
      const history = ctx.sessionDoc<PrivacyRecord[]>('requests', [], { durable: false, public: false })
      const values = ctx.sessionDoc<StoredPrivacyValues | null>('values', null, { encrypted: true })
      const redact = (text: string) => ctx.host.redact(text)
      const protection = new PrivacyProtection({
        access: privacyAccess(ctx.host), redact,
        load: values.get,
        save: values.set,
        contextId: values.contextId,
        stageReset: values.stageReset,
        isArchived: id => isConversationArchived(ctx.host.getConversation(id)),
        approve: (use, refs) => confirmUse(ctx, use, refs),
        record(id, record) {
          history.update(id, rows => [record, ...rows.filter(r => r.taskId !== record.taskId || r.attempt !== record.attempt)].slice(0, 10))
        },
      })
      const writes = createSerialQueue()
      ctx.provide<ContentProtection>(CONTENT_PROTECTION_CAPABILITY_ID, protection)
      ctx.host.onEvent('conversation.deleted', raw => {
        const id = asDeletedConversationId(raw)
        if (id !== undefined) protection.forget(id)
      })
      ctx.host.onEvent('conversation.upsert', ({ conversation }) => {
        if (isConversationArchived(conversation)) protection.revokeGrants(conversation.id)
      })
      ctx.host.onEvent('conversation.entry', raw => {
        const entry = asConversationEntryEvent(raw)
        if (entry?.kind !== 'pi.reset') return
        protection.clearPreviousContext(entry.conversationId)
        history.delete(entry.conversationId)
      })
      ctx.service({
        id: 'privacy',
        async prepare() {
          const saved = await ctx.host.secrets.get(configKey)
          let config: unknown
          try { config = saved === undefined ? { config: defaults(), pins: {} } : JSON.parse(saved) }
          catch { throw new HelmxError('privacy_config_invalid', 'Cannot read saved privacy rules.', 500) }
          if (!checkSchema(savedSchema, config)) throw new HelmxError('privacy_config_invalid', 'Invalid saved privacy rules.', 500)
          protection.configure(compilePolicy(config.config, config.pins))
        },
        start() {},
        async stop() { await writes.drain(); protection.stop() },
        liveTasks() {
          const tasks = [...protection.pending]
          for (const id of protection.conversationIds()) if (ctx.host.isConversationBusy(id)) tasks.push(`conversation:${id}`)
          return tasks
        },
      })
      ctx.hook.onBeforeTurn(turn => ({
        action: 'transform', value: { ...turn, sections: [...turn.sections, {
          id: 'privacy.references',
          text: 'Protected values appear as {{HX_KIND_id}}. Keep them intact. For authorized file writes or shell commands the host asks for permission and supplies the value at execution. Use references only in file content or literal arguments of one simple shell command. Use double quotes for shell arguments. Edit protected lines by original line number and revision. Do not look up or guess original values. If a reference expired, ask the user to supply the value again.',
        }] },
      }))
      const query = { idempotent: true, readOnly: true, exposeToPrompt: false } as const
      const readRules = fixedResource(PRIVACY_PLUGIN_ID, 'rules', 'read')
      ctx.action({
        ...query, id: 'get', description: 'Read privacy rules', resource: readRules,
        inputSchema: s.object({}), outputSchema: settingsSchema,
        handler: () => {
          ctx.host.assertResourceAccess(rules, 'read')
          return { config: protection.current.config, revision: protection.revision }
        },
      })
      ctx.action({
        id: 'save', description: 'Validate and save privacy rules', exposeToPrompt: false,
        resource: fixedResource(PRIVACY_PLUGIN_ID, 'rules', 'manage'),
        inputSchema: settingsSchema, outputSchema: settingsSchema,
        handler: ({ config, revision }) => writes.enqueue(async () => {
          ctx.host.assertResourceAccess(rules, 'manage')
          if (revision !== protection.revision) throw new HelmxError('privacy_policy_changed', 'Privacy rules changed. Reload before saving.', 409)
          if ([...config.words, ...config.allow, ...config.prefixes, ...config.patterns].some(item => redact(item) !== item)) {
            throw new HelmxError('privacy_config_invalid', 'Managed credentials cannot be used in privacy rules.', 400)
          }
          const pins: Record<string, string> = Object.create(null)
          const policy = compilePolicy(config, pins)
          if (config.skipProviders.length) {
            const providers = await ctx.host.invokeAction('core:models', 'providers', {}) as ModelProviderSummary[]
            for (const id of config.skipProviders) {
              const previous = protection.current.pins[id]
              const url = providers.find(p => p.id === id)?.baseUrl
              if (!previous && !url) throw new HelmxError('privacy_destination_unknown', 'The provider must have a known endpoint to skip masking.', 400)
              // Changing an unrelated rule never refreshes consent to a different endpoint.
              pins[id] = previous ?? endpointPin(url!)
            }
          }
          ctx.host.assertResourceAccess(rules, 'manage')
          await ctx.host.secrets.set(configKey, JSON.stringify({ config, pins }))
          protection.configure(policy)
          return { config, revision: protection.revision }
        }),
      })
      ctx.action({
        ...query, id: 'preview', resource: readRules, description: 'Test masking on text without saving it or issuing reusable references',
        inputSchema: s.object({ text: s.string({ maxLength: 65536 }), config: s.optional(configSchema) }), outputSchema: previewSchema,
        handler: ({ text, config }) => {
          ctx.host.assertResourceAccess(rules, 'read')
          return preview(config ? compilePolicy(config) : protection.current, text, redact)
        },
      })
      ctx.action({
        ...query, id: 'history', description: 'List recent privacy hit counts for a conversation',
        inputSchema: s.object({ conversationId: s.optional(s.integer({ minimum: 1 })) }), outputSchema: historySchema,
        resource: {
          kind: 'history', tick: 'read',
          resolve: ({ conversationId }, context) => {
            const id = resolveConversationTarget(conversationId, context)
            ctx.host.guardConversationAccess(id, 'read')
            return historyChain(id)
          },
          assertCurrent: resources => { ctx.host.guardConversationAccess(Number(resources[0]!.id), 'read') },
        },
        handler: ({ conversationId }, context) => {
          const id = resolveConversationTarget(conversationId, context)
          ctx.host.assertResourceAccess(historyChain(id), 'read')
          return { records: history.get(id) }
        },
      })
      ctx.ui.settingsPanel({
        id: 'privacy-settings', label, order: 30, keywords: ['privacy', 'masking', '隐私', '脱敏'],
        client: { module: 'index.tsx', export: 'PrivacySettings' },
      })
      ctx.ui.slot({ id: 'privacy-provider', target: MODEL_PROVIDER_DETAIL_SECTION_SLOT, order: 40, client: { module: 'index.tsx', export: 'PrivacyProviderSection' } })
      ctx.ui.slot({ id: 'privacy-receipt', target: CONTEXT_RECEIPT_DETAIL_SLOT, order: 10, client: { module: 'index.tsx', export: 'PrivacyReceipt' } })
    },
  }
}
