/**
 * Display copy for the builtin:triggers client (pure copy table + builders, Fast Refresh friendly).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const TRIGGERS_COPY = {
  screenTitle: { en: 'Triggers', 'zh-CN': '触发器管理' },
  cronSection: { en: 'Cron jobs', 'zh-CN': 'Cron 定时任务' },
  webhookSection: { en: 'Webhook endpoints', 'zh-CN': 'Webhook 端点' },
  settingsSection: { en: 'Triggers', 'zh-CN': '触发器' },

  cronLoading: { en: 'Loading cron jobs…', 'zh-CN': 'Cron 任务读取中...' },
  webhookLoading: { en: 'Loading webhooks…', 'zh-CN': 'Webhook 端点读取中...' },
  settingsLoading: { en: 'Loading trigger state…', 'zh-CN': '触发器状态读取中...' },
  cronEmpty: { en: 'No cron jobs yet', 'zh-CN': '暂无 Cron 定时任务' },
  webhookEmpty: { en: 'No webhook endpoints yet', 'zh-CN': '暂无 Webhook 端点' },
  searchPlaceholder: { en: 'Filter triggers…', 'zh-CN': '筛选触发器...' },
  filterEmpty: { en: 'No matching triggers', 'zh-CN': '没有匹配的触发器' },
  resetFilters: { en: 'Reset filters', 'zh-CN': '重置筛选' },

  enabled: { en: 'Enabled', 'zh-CN': '启用' },
  disabled: { en: 'Disabled', 'zh-CN': '停用' },
  on: { en: 'On', 'zh-CN': '开启' },
  off: { en: 'Off', 'zh-CN': '关闭' },

  triggerNow: { en: 'Trigger now', 'zh-CN': '立即触发' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  confirmDeleteCronTitle: { en: 'Delete cron job', 'zh-CN': '确认删除定时任务' },
  confirmDeleteWebhookTitle: { en: 'Delete webhook endpoint', 'zh-CN': '确认删除 Webhook 端点' },
  close: { en: 'Close', 'zh-CN': '关闭' },

  detailTitle: { en: 'Trigger details', 'zh-CN': '触发器详情' },
  cronDetailSubtitle: { en: 'Cron trigger details', 'zh-CN': 'Cron 定时触发器详情' },
  webhookDetailSubtitle: { en: 'Webhook endpoint details', 'zh-CN': 'Webhook 触发端点详情' },

  kvDescription: { en: 'Description', 'zh-CN': '描述' },
  kvCronExpression: { en: 'Cron expression', 'zh-CN': 'Cron 表达式' },
  kvTimezone: { en: 'Timezone', 'zh-CN': '时区' },
  kvCatchUp: { en: 'Catch-up', 'zh-CN': '错过补跑' },
  kvDeliveryTarget: { en: 'Session mode & target', 'zh-CN': '会话模式与目标' },
  kvLastRun: { en: 'Last run', 'zh-CN': '上次运行' },
  kvNextRun: { en: 'Next run', 'zh-CN': '下次运行' },
  kvLastSkipped: { en: 'Last skipped', 'zh-CN': '最近跳过' },
  kvSecretState: { en: 'Secret state', 'zh-CN': 'Secret 状态' },
  kvCreated: { en: 'Created', 'zh-CN': '创建时间' },
  commandSection: { en: 'Trigger command', 'zh-CN': '触发指令' },
  runsSection: { en: 'Recent runs', 'zh-CN': '最近运行' },
  runsEmpty: { en: 'No runs recorded yet', 'zh-CN': '暂无运行记录' },
  openConversation: { en: 'Open conversation', 'zh-CN': '主屏打开' },
  peekConversation: { en: 'Peek in drawer', 'zh-CN': '抽屉速览' },
  targetConversationSection: { en: 'Target conversation', 'zh-CN': '目标会话' },

  statusWorking: { en: 'Running', 'zh-CN': '运行中' },
  statusBlocked: { en: 'Waiting for approval', 'zh-CN': '等待处理' },
  statusError: { en: 'Error', 'zh-CN': '失败' },
  statusDone: { en: 'Completed', 'zh-CN': '已完成' },
  statusIdle: { en: 'Idle', 'zh-CN': '空闲' },

  secretConfigured: { en: 'Configured (plaintext protected, never delivered)', 'zh-CN': '已配置（明文受保护不下发）' },
  secretMissing: { en: 'Not configured', 'zh-CN': '未配置' },

  kvCronCount: { en: 'Cron jobs', 'zh-CN': 'Cron 任务数' },
  kvWebhookCount: { en: 'Webhook endpoints', 'zh-CN': 'Webhook 端点数' },

  managerNote: {
    en: 'Secrets are never shown in docs; create and delete via the helmx cron / helmx webhook commands or the matching action endpoints.',
    'zh-CN': 'secret 不在文档中展示；创建与删除请使用 helmx cron / helmx webhook 命令或对应动作端点。',
  },
  settingsNote: {
    en: 'Manage cron schedules and webhook signing secrets in the trigger manager view or via the helmx CLI.',
    'zh-CN': 'cron 调度细节与 webhook 验签 secret 的管理请前往触发器管理视图或使用 helmx CLI。',
  },
  openManager: { en: 'Open trigger manager', 'zh-CN': '打开触发器管理' },

  profileSection: { en: 'Triggers', 'zh-CN': '触发器' },
  profileOpenManager: { en: 'Open in Triggers', 'zh-CN': '打开管理' },
  profileTriggerShort: { en: 'Trigger', 'zh-CN': '触发' },
  profileEmpty: {
    en: 'No cron jobs or webhooks bound to this profile yet.',
    'zh-CN': '暂未绑定到此角色的 Cron 定时任务或 Webhook 端点。',
  },
  modeDedicated: { en: 'Dedicated session', 'zh-CN': '专用会话' },
} as const satisfies Record<string, LocalizedText>

export const triggersConfirmDeleteBody = (kind: 'cron' | 'webhook', id: string, locale: HelmxLocale): string =>
  resolveLocalizedText(
    kind === 'cron'
      ? {
          en: `Delete cron job "${id}"? Scheduled runs will stop immediately and this cannot be undone.`,
          'zh-CN': `确定删除定时任务「${id}」吗？删除后调度将立即停止且无法撤销。`,
        }
      : {
          en: `Delete webhook endpoint "${id}"? Incoming requests to this endpoint will be rejected and this cannot be undone.`,
          'zh-CN': `确定删除 Webhook 端点「${id}」吗？删除后发往该端点的请求将被拒绝且无法撤销。`,
        },
    locale,
  )

export const triggersProfileLastRun = (formattedTime: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Last run ${formattedTime}`, 'zh-CN': `上次运行 ${formattedTime}` }, locale)

export const triggersActionFailed = (actionId: string, message: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `${actionId} failed: ${message}`, 'zh-CN': `${actionId} 失败：${message}` }, locale)

export const triggersCronTriggeredNotice = (id: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Triggered cron job "${id}".`, 'zh-CN': `已触发定时任务「${id}」。` }, locale)

export const triggersCronDeletedNotice = (id: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Deleted cron job "${id}".`, 'zh-CN': `已删除定时任务「${id}」。` }, locale)

export const triggersWebhookDeletedNotice = (id: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Deleted webhook endpoint "${id}".`, 'zh-CN': `已删除 Webhook 端点「${id}」。` }, locale)

export const triggerTargetConversation = (conversationId: number, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Conversation #${conversationId}`, 'zh-CN': `会话 #${conversationId}` }, locale)

export const triggerTargetProfile = (profileId: string, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Profile ${profileId}`, 'zh-CN': `角色 ${profileId}` }, locale)

export const triggerModeIsolated = (keepLast: number | undefined, locale: HelmxLocale): string =>
  resolveLocalizedText(
    keepLast !== undefined
      ? { en: `Isolated (keep ${keepLast})`, 'zh-CN': `隔离运行（保留 ${keepLast} 条）` }
      : { en: 'Isolated', 'zh-CN': '隔离运行' },
    locale,
  )
