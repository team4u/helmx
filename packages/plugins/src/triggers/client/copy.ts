/**
 * Display copy for the builtin:triggers client (pure copy table + builders, Fast Refresh friendly).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'

export const TRIGGERS_COPY = {
  screenTitle: { en: 'Triggers', 'zh-CN': '触发器管理' },
  cronSection: { en: 'Cron jobs', 'zh-CN': 'Cron 定时任务' },
  webhookSection: { en: 'Webhook endpoints', 'zh-CN': 'Webhook 端点' },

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

  newCron: { en: 'New workflow cron job', 'zh-CN': '新建工作流定时任务' },
  newWebhook: { en: 'New workflow webhook', 'zh-CN': '新建工作流 Webhook' },
  edit: { en: 'Edit binding', 'zh-CN': '编辑绑定' },
  create: { en: 'Authorize and create', 'zh-CN': '授权并创建' },
  save: { en: 'Save', 'zh-CN': '保存' },
  authorizeAndSave: { en: 'Authorize and save', 'zh-CN': '授权并保存' },
  created: { en: 'Workflow trigger created.', 'zh-CN': '已创建工作流触发器。' },
  enableCron: { en: 'Enable schedule', 'zh-CN': '启用调度' },
  disableCron: { en: 'Pause schedule', 'zh-CN': '暂停调度' },
  idField: { en: 'Trigger ID', 'zh-CN': '触发器 ID' },
  idHint: { en: '1–64 letters (A–Z), digits, underscores, or hyphens.', 'zh-CN': '1–64 个字符，可用英文字母、数字、下划线或连字符。' },
  webhookPath: { en: 'Endpoint', 'zh-CN': '端点' },
  secretField: { en: 'Signing secret', 'zh-CN': '签名密钥' },
  webhookCreateFailed: { en: 'Could not create the webhook. Check that the ID is available and the selected binding is valid, then try again.', 'zh-CN': '无法创建 Webhook。请检查 ID 是否可用、所选绑定是否有效，再重试。' },
  workflowPreset: { en: 'Workflow preset', 'zh-CN': '工作流快捷预设' },
  choosePreset: { en: 'Select a preset', 'zh-CN': '选择快捷预设' },
  presetsLoading: { en: 'Loading workflow presets…', 'zh-CN': '正在读取工作流快捷预设…' },
  presetsEmpty: { en: 'No saved workflow presets. Create one in Workflows.', 'zh-CN': '暂无工作流快捷预设，请先在工作流页面创建。' },
  presetMissing: { en: 'The bound preset is missing. Select a new preset to rebind.', 'zh-CN': '绑定的预设已不存在。请选择新的预设重新绑定。' },
  presetRequiresConfirmation: { en: 'Requires run confirmation', 'zh-CN': '运行前需要确认' },
  presetConfirmationHint: { en: 'Choose a preset with a working directory and no launch confirmation.', 'zh-CN': '选择已指定工作目录、无需启动确认的预设。' },
  presetNeedsDirectory: { en: 'Working directory required', 'zh-CN': '需指定工作目录' },
  presetUnavailable: { en: 'Preset unavailable', 'zh-CN': '快捷预设不可用' },
  discardTitle: { en: 'Discard unsaved changes?', 'zh-CN': '放弃未保存的修改？' },
  discard: { en: 'Discard', 'zh-CN': '放弃修改' },
  editConflict: { en: 'This trigger changed while you were editing. Reopen it before saving.', 'zh-CN': '编辑期间触发器已变更，请重新打开后再保存。' },
  reauthorize: { en: 'Rebind to the current version', 'zh-CN': '重新绑定当前版本' },
  authorizationHint: { en: 'Authorizing lets this trigger run the current workflow definition and preset automatically. Rebind after changes to the code, inputs or target.', 'zh-CN': '授权后，触发器可自动运行当前版本的工作流定义和预设。源码、参数或运行目标变更后需重新绑定。' },
  settingsOnlyHint: { en: 'Save applies only to trigger settings and keeps the existing authorization.', 'zh-CN': '本次仅保存触发器设置，沿用已有授权。' },
  notifyField: { en: 'Run notifications', 'zh-CN': '运行通知' },
  notifyInherit: { en: 'Use preset', 'zh-CN': '跟随预设' },
  notifyInheritHint: { en: 'Follow the preset. If unset, use Auto.', 'zh-CN': '跟随预设，未设置时按需通知。' },
  notifyAuto: { en: 'Auto', 'zh-CN': '按需' },
  notifyAlways: { en: 'All results', 'zh-CN': '全部' },
  notifyNever: { en: 'Silent', 'zh-CN': '静默' },
  notifyAutoHint: { en: 'Notify on failure, abort, or when the result sets notify: true.', 'zh-CN': '失败、中止或结果包含 notify: true 时通知。' },
  notifyAlwaysHint: { en: 'Notify whenever a run ends.', 'zh-CN': '每次运行结束时通知。' },
  notifyNeverHint: { en: 'Skip result notifications. Approval requests still appear.', 'zh-CN': '关闭结果通知。审批请求仍会显示。' },
  passPayload: { en: 'Pass signed JSON', 'zh-CN': '传入签名 JSON' },
  passPayloadHint: { en: 'Pass the signed JSON body as args.webhook. The workflow must explicitly declare webhook in its input schema. Changing this setting requires authorization.', 'zh-CN': '将签名 JSON 请求体作为 args.webhook 传入。工作流输入 Schema 必须显式声明 webhook 字段。更改此设置需重新授权。' },
  payloadNotDeclared: { en: 'The selected workflow does not declare a webhook input.', 'zh-CN': '所选工作流未声明 webhook 输入字段。' },
  workflowUnavailable: { en: 'The Workflows plugin is unavailable. Enable it to manage bindings and view runs.', 'zh-CN': '工作流插件不可用。启用后可管理绑定并查看运行记录。' },
  presetsError: { en: 'Could not load workflow presets.', 'zh-CN': '无法读取工作流快捷预设。' },
  payloadCheckError: { en: 'Could not check the workflow input schema.', 'zh-CN': '无法检查工作流输入 Schema。' },
  summariesError: { en: 'Could not load trigger run summaries.', 'zh-CN': '无法读取触发器运行摘要。' },
  runsError: { en: 'Could not load runs for this trigger.', 'zh-CN': '无法读取此触发器的运行记录。' },
  runsLoading: { en: 'Loading workflow runs…', 'zh-CN': '正在读取工作流运行记录…' },
  openWorkflowRun: { en: 'Open workflow run', 'zh-CN': '打开工作流运行详情' },
  previousPage: { en: 'Previous', 'zh-CN': '上一页' },
  nextPage: { en: 'Next', 'zh-CN': '下一页' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  statusAborted: { en: 'Aborted', 'zh-CN': '已中止' },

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
  peekConversation: { en: 'Preview conversation', 'zh-CN': '预览会话' },
  targetConversationSection: { en: 'Target conversation', 'zh-CN': '目标会话' },

  statusWorking: { en: 'Running', 'zh-CN': '运行中' },
  statusBlocked: { en: 'Waiting for approval', 'zh-CN': '等待处理' },
  statusError: { en: 'Error', 'zh-CN': '失败' },
  statusDone: { en: 'Completed', 'zh-CN': '已完成' },
  statusIdle: { en: 'Idle', 'zh-CN': '空闲' },

  secretConfigured: { en: 'Configured (plaintext protected, never delivered)', 'zh-CN': '已配置（明文受保护不下发）' },
  secretMissing: { en: 'Not configured', 'zh-CN': '未配置' },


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
  resolveLocalizedText({ en: `Trigger submitted for cron job "${id}".`, 'zh-CN': `已提交定时任务「${id}」的触发请求。` }, locale)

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
