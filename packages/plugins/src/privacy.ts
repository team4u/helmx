import {
  CONTENT_PROTECTION_CAPABILITY_ID, HelmxError, MODEL_PROVIDER_DETAIL_SECTION_SLOT,
  checkSchema, s, type ContentProtection, type PluginActionContext, type PluginDefinition,
} from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { CONTEXT_RECEIPT_DETAIL_SLOT } from './context-receipt/detail-slot.js'
import { managementActions } from './tiers/actions.js'
import { asConversationEntryEvent, asDeletedConversationId, createSerialQueue, resolveTargetConversationId } from './shared-helpers.js'
import { confirmUse } from './privacy/approval.js'
import {
  PRIVACY_PLUGIN_ID, configSchema, defaults, historySchema, previewSchema, settingsSchema, type PrivacyRecord,
} from './privacy/contracts.js'
import { compilePolicy, preview, PrivacyProtection } from './privacy/protection.js'

export { PRIVACY_PLUGIN_ID }
const configKey = 'rules'
const label = { en: 'Privacy masking', 'zh-CN': '隐私掩码' }

// These settings contain user-specified literal values and can turn disclosure on. Never put them into a model tool result.
function requireSettingsAccess(context: PluginActionContext) {
  if (context.authKind !== 'user') throw new HelmxError('privacy_settings_forbidden', 'Privacy rules require user authentication.', 403)
}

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
      const redact = (text: string) => ctx.host.redact(text)
      const protection = new PrivacyProtection({
        redact,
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
      ctx.host.onEvent('conversation.entry', raw => {
        const entry = asConversationEntryEvent(raw)
        if (entry?.kind !== 'pi.reset') return
        protection.forget(entry.conversationId)
        history.delete(entry.conversationId)
      })
      ctx.service({
        id: 'privacy',
        async prepare() {
          const saved = await ctx.host.secrets.get(configKey)
          let config: unknown
          try { config = saved === undefined ? defaults() : JSON.parse(saved) }
          catch { throw new HelmxError('privacy_config_invalid', 'Cannot read saved privacy rules.', 500) }
          if (!checkSchema(configSchema, config)) throw new HelmxError('privacy_config_invalid', 'Invalid saved privacy rules.', 500)
          protection.configure(compilePolicy(config))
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
          text: 'Protected values appear as {{HX_KIND_id}}. Keep them intact. For authorized file writes or shell commands the host asks for permission and supplies the value at execution. Use double quotes for shell arguments. Do not look up or guess original values. If a reference expired, ask the user to supply the value again.',
        }] },
      }))
      const action = managementActions(ctx)
      const query = { idempotent: true, readOnly: true } as const
      action({
        ...query, id: 'get', description: 'Read privacy rules with user authentication',
        inputSchema: s.object({}), outputSchema: settingsSchema,
        handler: (_, context) => {
          requireSettingsAccess(context)
          return { config: protection.current.config }
        },
      })
      action({
        id: 'save', description: 'Validate and save privacy rules with user authentication',
        inputSchema: settingsSchema, outputSchema: settingsSchema,
        handler: ({ config }, context) => writes.enqueue(async () => {
          requireSettingsAccess(context)
          const policy = compilePolicy(config)
          const raw = JSON.stringify(config)
          if (raw === JSON.stringify(protection.current.config)) return { config }
          if ([...config.words, ...config.allow, ...config.prefixes, ...config.patterns].some(item => redact(item) !== item)) throw new HelmxError('privacy_config_invalid', 'Managed credentials cannot be used in privacy rules.', 400)
          await ctx.host.secrets.set(configKey, raw)
          protection.configure(policy)
          return { config }
        }),
      })
      action({
        ...query, id: 'preview', description: 'Test masking on text without saving it or issuing reusable references',
        inputSchema: s.object({ text: s.string({ maxLength: 65536 }), config: s.optional(configSchema) }), outputSchema: previewSchema,
        handler: ({ text, config }) => preview(config ? compilePolicy(config) : protection.current, text, redact),
      })
      action({
        ...query, id: 'history', description: 'List recent privacy hit counts for a conversation',
        inputSchema: s.object({ conversationId: s.optional(s.integer({ minimum: 1 })) }), outputSchema: historySchema,
        handler: ({ conversationId }, context) => ({ records: history.get(resolveTargetConversationId(conversationId, context)) }),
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
