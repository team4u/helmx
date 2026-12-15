/**
 * builtin:triggers: cron and webhook inbound connector with isolated/dedicated automated
 * conversations, guarded retention pruning, omnibox search, and management UI.
 */
import {
  HELMX_SEARCH_CAPABILITY_ID, PROFILE_DETAIL_SECTION_SLOT,
  type PluginDefinition, type PluginSearchItem, type PluginSearchProvider,
} from '@helmx/protocol'
import { loadManagedSkillAsset, resolvePluginClientAssets } from './asset-paths.js'
import { compactOneLine, descendingSuggestScore, normalizeSearchLimit, rankSearchCandidates } from './search-utils.js'
import {
  DEFAULT_TRIGGER_KEEP_LAST, TRIGGERS_PLUGIN_ID, TRIGGERS_SKILL_ID, TRIGGER_ISOLATED_TAG, TRIGGER_TAG,
  parseTriggerSourceTag, type WebhookMeta,
} from './triggers/contracts.js'
import { createDeliveryDispatch, findActiveTriggerRun, pruneIsolatedRuns } from './triggers/delivery.js'
import { registerWebhook } from './triggers/webhook.js'
import { registerCron, type CronJob } from './triggers/cron.js'

const TRIGGERS_SCREEN_ID = 'manager'
const MANAGER_LABEL = { en: 'Trigger Manager', 'zh-CN': '触发器管理' } as const
export { TRIGGERS_PLUGIN_ID, TRIGGERS_SKILL_ID }

export function createTriggersPlugin(): PluginDefinition {
  return {
    id: TRIGGERS_PLUGIN_ID,
    name: { en: 'Triggers (cron + webhook)', 'zh-CN': '触发器（cron + webhook）' },
    description: {
      en: 'Inbound connector: cron timers and webhook inbound triggers, running in isolated or dedicated automated sessions (or explicit conversations) via escape-proof envelopes.',
      'zh-CN': '入站连接器：cron 定时与 webhook 入站触发，默认在隔离或专用自动化会话中运行（或显式投递到指定会话），经防逃逸信封投递。',
    },
    icon: 'webhook',
    version: '0.1.0',
    ...resolvePluginClientAssets(TRIGGERS_PLUGIN_ID, 'triggers', 'triggers_plugin_client_missing'),
    definePlugin(ctx) {
      const dispatch = createDeliveryDispatch({ host: ctx.host, profiles: ctx.host.profiles, isClosing: () => ctx.host.isClosing })
      const webhooks = registerWebhook(ctx, { dispatch })
      const crons = registerCron(ctx, {
        dispatchTrigger: dispatch,
        findActiveRun: (jobId) => findActiveTriggerRun(ctx.host, 'cron', jobId),
        profiles: ctx.host.profiles,
      })

      ctx.hook.onTurnSettled(async ({ outcome, conversation: conv }) => {
        if (
          outcome !== 'completed' || ctx.host.isClosing ||
          conv.parentConversationId !== undefined || (conv.ownedBy ?? 'human') !== 'helmx' ||
          !conv.tags.includes(TRIGGER_TAG) || !conv.tags.includes(TRIGGER_ISOLATED_TAG)
        ) return
        const parsed = parseTriggerSourceTag(conv.tags)
        if (!parsed) return
        let keepLast: number | undefined
        try {
          const item = parsed.kind === 'cron' ? crons.getJob(parsed.id) : webhooks.getWebhook(parsed.id)
          if (item?.mode === 'isolated') keepLast = item.keepLast ?? DEFAULT_TRIGGER_KEEP_LAST
        } catch {
          return
        }
        if (keepLast !== undefined) await pruneIsolatedRuns(ctx.host, parsed.kind, parsed.id, keepLast)
      })

      ctx.service({
        id: 'triggers-skill',
        async start() {
          await ctx.host.skills.ensureSkill(
            loadManagedSkillAsset({
              pluginId: TRIGGERS_PLUGIN_ID, skillId: TRIGGERS_SKILL_ID,
              relativeDir: 'triggers/skill', missingErrorCode: 'triggers_skill_missing',
            }),
          )
        },
        async stop() {},
      })

      type Candidate =
        | { kind: 'cron'; job: CronJob; description?: string; text?: string }
        | { kind: 'webhook'; hook: WebhookMeta; description?: string; endpointPath: string }

      const redactLine = (value: string | undefined): string | undefined =>
        value !== undefined ? compactOneLine(ctx.host.redact(value)) : undefined
      const collectCandidates = (signal: AbortSignal): Candidate[] => {
        if (signal.aborted) return []
        const list: Candidate[] = []
        for (const job of crons.listJobs()) {
          if (signal.aborted) return []
          list.push({ kind: 'cron', job, description: redactLine(job.description), text: redactLine(job.text) })
        }
        for (const hook of webhooks.listWebhooks().webhooks) {
          if (signal.aborted) return []
          list.push({ kind: 'webhook', hook, description: redactLine(hook.description), endpointPath: `/webhook/${hook.id}` })
        }
        return list
      }
      const keyOf = (e: Candidate): string => `${e.kind}:${e.kind === 'cron' ? e.job.id : e.hook.id}`
      const hasCronError = (job: CronJob): boolean => typeof job.lastError === 'string' && job.lastError.trim().length > 0
      const suggestPriority = (e: Candidate): number =>
        e.kind === 'webhook' ? 3 : hasCronError(e.job) ? (e.job.enabled ? 0 : 1) : e.job.enabled ? 2 : 4

      const toSearchItem = (entry: Candidate, score: number): PluginSearchItem => {
        if (entry.kind === 'cron') {
          const { job, description, text } = entry
          const summary = description ?? text
          const subtitle = summary !== undefined ? compactOneLine(`${job.schedule} · ${summary}`) : job.schedule
          const badge = hasCronError(job) ? { en: 'Error', 'zh-CN': '异常' } : job.enabled ? { en: 'Enabled', 'zh-CN': '启用' } : { en: 'Disabled', 'zh-CN': '停用' }
          return {
            id: `cron:${job.id}`, kind: 'resource', title: job.id, ...(subtitle !== undefined ? { subtitle } : {}),
            breadcrumb: [MANAGER_LABEL, { en: 'Cron jobs', 'zh-CN': 'Cron 定时任务' }], icon: 'clock', badge,
            target: `screen:${TRIGGERS_PLUGIN_ID}/${TRIGGERS_SCREEN_ID}?tab=cron&trigger=${encodeURIComponent(`cron:${job.id}`)}`,
            score,
          }
        }
        const { hook, description, endpointPath } = entry
        const subtitle = description !== undefined ? compactOneLine(`${description} · ${endpointPath}`) : `POST ${endpointPath}`
        return {
          id: `webhook:${hook.id}`, kind: 'resource', title: hook.id, ...(subtitle !== undefined ? { subtitle } : {}),
          breadcrumb: [MANAGER_LABEL, { en: 'Webhook endpoints', 'zh-CN': 'Webhook 端点' }], icon: 'webhook',
          badge: { en: 'Webhook', 'zh-CN': 'Webhook' },
          target: `screen:${TRIGGERS_PLUGIN_ID}/${TRIGGERS_SCREEN_ID}?tab=webhook&trigger=${encodeURIComponent(`webhook:${hook.id}`)}`,
          score,
        }
      }

      ctx.provide<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID, {
        meta: { label: { en: 'Triggers', 'zh-CN': '触发器' }, icon: 'clock' },
        search(input, signal) {
          const items = collectCandidates(signal)
          if (signal.aborted) return []
          return rankSearchCandidates<Candidate, PluginSearchItem>({
            query: input.query, limit: input.limit, signal, items,
            fields: (e) =>
              e.kind === 'cron'
                ? { primary: [e.job.id], secondary: [e.description, e.job.schedule, e.job.timezone, e.job.profileId, e.text], keywords: ['cron', 'schedule', 'timer', 'trigger', '定时', '触发器'] }
                : { primary: [e.hook.id], secondary: [e.description, e.endpointPath, e.hook.profileId, e.hook.mode], keywords: ['webhook', 'webhooks', 'hook', 'trigger', 'inbound', '触发器', '端点'] },
            tieBreaker: keyOf,
            toResult: toSearchItem,
          })
        },
        suggest(input, signal) {
          const maxResults = signal.aborted ? 0 : normalizeSearchLimit(input.limit)
          if (maxResults === 0) return []
          const ordered = collectCandidates(signal).sort((a, b) => suggestPriority(a) - suggestPriority(b) || keyOf(a).localeCompare(keyOf(b)))
          return signal.aborted ? [] : ordered.slice(0, maxResults).map((item, idx) => toSearchItem(item, descendingSuggestScore(idx)))
        },
      })

      ctx.ui.sidebarItem({ id: 'triggers-manager', label: MANAGER_LABEL, icon: 'clock', target: `screen:${TRIGGERS_PLUGIN_ID}/${TRIGGERS_SCREEN_ID}`, order: 15 })
      ctx.ui.screen({
        id: TRIGGERS_SCREEN_ID, label: MANAGER_LABEL,
        description: { en: 'Inspect and manage cron schedules, inbound webhooks, and recent automated runs.', 'zh-CN': '查看与管理 Cron 定时任务、入站 Webhook 端点与近期自动化运行记录。' },
        keywords: ['trigger', 'triggers', 'cron', 'schedule', 'timer', 'webhook', 'hook', '定时', '触发器', '计划任务'],
        icon: 'clock', client: { module: 'manager.tsx', export: 'TriggersManagerScreen' },
      })
      ctx.ui.settingsPanel({
        id: 'triggers-settings', label: { en: 'Triggers', 'zh-CN': '触发器' },
        description: { en: 'Overview of configured cron jobs and webhook endpoints with quick entry to the manager.', 'zh-CN': '查看已配置的定时任务与 Webhook 端点概览，并快速进入触发器管理页。' },
        keywords: ['trigger', 'triggers', 'cron', 'schedule', 'webhook', '定时', '触发器'],
        order: 40, client: { module: 'settings.tsx', export: 'TriggersSettingsPanel' },
      })
      ctx.ui.command({
        id: 'triggers-open-webhooks', title: { en: 'Open Webhook Endpoints', 'zh-CN': '打开 Webhook 端点管理' },
        description: { en: 'Jump directly to the Webhook endpoints tab in Trigger Manager.', 'zh-CN': '直接跳转到触发器管理页面的 Webhook 端点标签页。' },
        icon: 'webhook', target: `screen:${TRIGGERS_PLUGIN_ID}/${TRIGGERS_SCREEN_ID}?tab=webhook`,
        keywords: ['webhook', 'webhooks', 'hook', 'trigger', 'inbound', '触发器', '入站', '端点'],
      })
      ctx.ui.slot({ id: 'profile-triggers-section', target: PROFILE_DETAIL_SECTION_SLOT, order: 20, client: { module: 'profile-section.tsx', export: 'ProfileTriggersSection' } })
    },
  }
}
