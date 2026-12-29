/**
 * Localized copy dictionary for builtin:workflow UI surfaces (en / zh-CN).
 * Zero Emoji; concise engineering language.
 */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { WorkflowNonResumableCode, WorkflowNotifyPolicy } from '../../contracts-types.js'
import type { ExecutionStatus } from '../execution-status.js'
import type { DateRuleDraftIssue, WorkflowDateRulePreset } from './date-rule-model.js'

const L = (en: string, zhCN: string): LocalizedText => ({ en, 'zh-CN': zhCN })
const loc = (l: HelmxLocale, en: string, zhCN: string): string => (l === 'zh-CN' ? zhCN : en)
const D = DEFAULT_HELMX_LOCALE

export const WORKFLOW_NOTIFY_COPY = {
  always: {
    label: L('Always', '全部通知'),
    hint: L('Notify on manual starts and whenever a run ends.', '手动启动时通知，所有运行结束时都通知。'),
  },
  auto: {
    label: L('Auto', '按需通知'),
    hint: L('Notify on failure or abort, or when a successful result includes notify: true.', '仅在失败、中止或成功结果包含 notify: true 时通知。'),
  },
  never: {
    label: L('Silent', '静默运行'),
    hint: L('No start or result notifications or unread badges. Approval requests still appear.', '启动和结束时不通知，不留未读。等待审批时仍会提醒。'),
  },
} satisfies Record<WorkflowNotifyPolicy, { label: LocalizedText; hint: LocalizedText }>
export const WORKFLOW_NOTIFY_CHOICES = Object.keys(WORKFLOW_NOTIFY_COPY) as WorkflowNotifyPolicy[]

export const SPIN_CLASS = 'spin-slow'
export const STATUS_COPY: Record<ExecutionStatus, LocalizedText> = {
  blocked: L('Awaiting approval', '等待审批'),
  working: L('Running', '运行中'),
  aborted: L('Aborted', '已中止'),
  error: L('Failed', '失败'),
  done: L('Completed', '已完成'),
  pending: L('Queued', '排队中'),
}

const RUN_STATUS_TO_KEY = { running: 'working', completed: 'done', aborted: 'aborted', failed: 'error' } as const
export const statusLabel = (status: ExecutionStatus, l: HelmxLocale = D): string => resolveLocalizedText(STATUS_COPY[status], l)
export const runStatusLabel = (status: keyof typeof RUN_STATUS_TO_KEY, l: HelmxLocale = D): string => statusLabel(RUN_STATUS_TO_KEY[status], l)

export const COPY = {
  abort: L('Abort', '中止'),
  resume: L('Resume', '续跑'),
  replay: L('Checkpoint replay', '断点重放'),
  replayMenu: L('Checkpoint replay…', '断点重放…'),
  rerun: L('Re-run', '重跑'),
  moreActions: L('More actions', '更多操作'),
  save: L('Save', '保存'),
  saving: L('Saving…', '保存中…'),
  refresh: L('Refresh', '刷新'),
  retry: L('Retry', '重试'),
  close: L('Close', '关闭'),
  cancel: L('Cancel', '取消'),
  delete: L('Delete', '删除'),
  deleting: L('Deleting…', '删除中…'),
  run: L('Run', '运行'),
  loading: L('Loading…', '加载中…'),
  subagentLabel: L('Subagent', '子代理'),
  workflowLabel: L('Workflow', '工作流'),
  actionLabel: L('Action', '动作'),
  expandDetails: L('Expand call details', '展开调用详情'),
  collapseDetails: L('Collapse call details', '收起调用详情'),
  switchModelTitle: L('Switch subagent model', '切换子代理模型'),
  switchModelAppliedLive: L('Takes effect on the next model request', '下次模型请求生效'),
  switchModelAppliedRestarted: L('Restarted in place', '已原地重启'),
  switchModelAppliedIdle: L('Saved for the next turn', '已保存，下轮生效'),
  toolCallStatus: L('Tool call', '工具调用'),
  toolCallDuration: L('Call duration', '调用耗时'),
  toolDispatchStatus: L('Dispatch status', '派工状态'),
  toolDispatching: L('Dispatching', '派工中'),
  toolDispatched: L('Dispatched', '已派工'),
  toolDispatchDuration: L('Dispatch duration', '派工耗时'),
  toolExecutionStatus: L('Execution status', '实际运行状态'),
  toolExecutionDuration: L('Execution duration', '实际运行耗时'),
  toolDataUnavailable: L('No record available', '无可用记录'),
  childLinksLoadError: L('Failed to read child conversation links.', '子会话关联读取失败。'),
  childLinksAmbiguous: L('This tool call matches multiple child conversations.', '该工具调用关联多个子会话。'),
  taskScopeDeleted: L('This conversation was deleted.', '该会话已删除。'),
  toolPromptUnavailable: L('The prompt was not recorded.', '未记录指令。'),
  toolRequestedModel: L('Requested model', '请求模型'),
  toolRequestedIsolation: L('Requested isolation', '请求隔离方式'),
  toolWorktreeBranch: L('Branch', '分支'),
  toolWorktreePath: L('Path', '路径'),
  toolNodeProgress: L('Recorded nodes', '已记录节点'),
  toolNodeList: L('Workflow nodes', '工作流节点'),
  toolSwitchMode: L('How it takes effect', '生效方式'),
  toolSwitchConversation: L('Target conversation', '目标会话'),
  toolSwitchNode: L('Target node', '目标节点'),
  toolSwitchAttempt: L('Attempt', '执行尝试'),
  toolOpenRun: L('Open run record', '打开运行记录'),
  abortWorkflowTitle: L('Abort workflow run?', '中止工作流运行？'),
  abortWorkflowConfirm: L('Abort run', '确认中止'),
  abortSubagentTitle: L('Abort subagent task?', '中止子代理任务？'),
  abortSubagentConfirm: L('Abort task', '确认中止'),
  tagOutput: L('Output', '输出'),
  tagError: L('Error', '错误'),
  snippetExecFailed: L('Execution failed', '执行失败'),
  snippetAborted: L('Aborted', '已中止'),
  corruptedBadge: L('Corrupted', '数据损坏'),
  kvRunId: L('Run ID', '运行 ID'),
  reportSubagentTitle: L('Subagent Report', '子代理汇报'),
  reportWorkflowTitle: L('Workflow Report', '工作流汇报'),
  reportInvalidTitle: L('Invalid Background Report', '无效后台汇报'),
  reportInvalidPreview: L('Unrecognized report payload', '无法解析汇报载荷'),
  reportInvalidCallout: L('The background report metadata is incomplete or corrupted. Raw message content is shown below.', '后台汇报元数据缺失或损坏，以下保留原始消息内容。'),
  reportKvName: L('Task', '任务'),
  reportKvDeliveredAt: L('Delivered', '送达时间'),
  reportKvKind: L('Type', '类型'),
  reportCopy: L('Copy original', '复制原文'),
  reportResultSection: L('Result', '返回结果'),
  reportNoResult: L('No result payload.', '无返回内容。'),
  reportOtherTasks: L('Other running tasks', '其余运行中任务'),
  steerCardTitle: L('Guidance', '纠偏'),
  steerInvalidTitle: L('Invalid Parent Steer', '无效父会话插话'),
  steerInvalidPreview: L('Unrecognized steer payload', '无法解析插话载荷'),
  steerInvalidCallout: L('The steer metadata is incomplete or corrupted. Raw message content is shown below.', '父会话插话元数据缺失或损坏，以下保留原始消息内容。'),
  steerCopy: L('Copy guidance', '复制纠偏内容'),
  steerKvDeliveredAt: L('Sent', '发送时间'),
  steerGuidanceSection: L('Guidance', '纠偏内容'),
  workbenchTitle: L('Workflows & Subagents', '工作流与子代理'),
  workbenchLibrary: L('Library', '工作流库'),
  workbenchNoConversation: L('Select a conversation to view tasks.', '请选择一个会话以查看任务。'),
  loadMoreRuns: L('Load more', '加载更多'),
  runPageChanged: L('The task list changed while loading. Try again.', '加载期间任务列表发生变化，请重试。'),
  workbenchNoRuns: L('No workflows or subagents in this conversation yet.', '当前会话暂无工作流或子代理任务。'),
  workbenchLoadError: L('Failed to sync task state.', '任务状态同步失败。'),
  workbenchResumeTitle: L('Resume all resumable failed runs in this conversation', '恢复当前会话下所有可续跑的失败任务'),
  workbenchResumeNone: L('No failed runs to resume.', '没有需要恢复的失败任务。'),
  workbenchResumeSkipped: L('Skipped', '已跳过'),
  workbenchResumeFailed: L('Resume failed', '续跑失败'),
  defaultPhaseTitle: L('Other Steps', '其他步骤'),
  runNoNodes: L('No steps recorded yet.', '暂无执行步骤。'),
  runResultSection: L('Result', '执行结果'),
  runExpandResult: L('Expand', '展开'),
  runCollapseResult: L('Collapse', '收起'),
  runLogsSection: L('Logs', '日志'),
  runtimeNodeBadge: L('Node script', '节点脚本'),
  runLiveOutputSection: L('Output log', '输出日志'),
  runLiveOutputEmpty: L('Waiting for output…', '等待输出…'),
  runCopyOutput: L('Copy log', '复制日志'),
  runCachedBadge: L('Cached', '缓存命中'),
  runSavedBadge: L('Saved', '已保存'),
  runGatePassed: L('Gate passed', '门禁通过'),
  runGateFailed: L('Gate failed', '门禁失败'),
  runKvStatus: L('Status', '状态'),
  runKvCreatedAt: L('Created', '创建时间'),
  runKvSettledAt: L('Settled', '结束时间'),
  runKvSavedDef: L('Definition', '定义名'),
  runKvPreset: L('Preset', '快捷预设'),
  runKvTrigger: L('Trigger', '触发来源'),
  runKvSkillSource: L('Skill script', '技能脚本'),
  runArgsSection: L('Arguments', '运行参数'),
  runArgsRedactedBadge: L('Redacted', '已脱敏'),
  runArgsCopy: L('Copy args', '复制参数'),
  runArgsRedactedNotice: L('Arguments contained secrets that were redacted on disk; enter values manually before re-running or saving.', '参数包含已脱敏的敏感字段，请手动补填后再重跑或存为预设。'),
  runKvSourceRun: L('Replayed from', '重放来源'),
  runKvResumedBy: L('Resumed by', '已被续跑'),
  runKvResumability: L('Resumability', '续跑状态'),
  nodeKvBackend: L('Agent', '代理类型'),
  nodeKvNode: L('Node', '节点'),
  nodeKvExecution: L('Execution', '执行句柄'),
  nodeKvCwd: L('CWD', '工作目录'),
  nodeKvWorktree: L('Worktree', '工作树'),
  nodeKvModel: L('Model', '模型'),
  nodeKvDuration: L('Duration', '耗时'),
  nodeKvTokens: L('Tokens', 'Token'),
  nodeSectionPrompt: L('Prompt', '指令'),
  nodeSectionOutput: L('Output', '输出'),
  nodeSectionGate: L('Gate', '门禁'),
  replayHint: L('Leave blank to reuse original arguments, or enter JSON to override.', '留空沿用原参数，或输入 JSON 覆盖参数。'),
  replayArgsPlaceholder: L('Optional JSON args, e.g. {"target":"api"}', '可选 JSON 参数，例如 {"target":"api"}'),
  replaySubmit: L('Start replay', '开始重放'),
  trayRegionAria: L('Active workflows and subagents', '运行中的工作流与子代理'),
  trayWorkbench: L('Tasks', '任务面板'),
  trayExpand: L('Expand active tasks', '展开运行中任务'),
  trayCollapse: L('Collapse active tasks', '收起运行中任务'),
  libTitle: L('Workflow Library', '工作流库'),
  libImportScript: L('Import script', '导入脚本'),
  libImporting: L('Importing…', '导入中…'),
  libImportInputAria: L('Import local workflow script file (.js or .mjs)', '选择本地工作流脚本文件（.js 或 .mjs）'),
  libSearchPlaceholder: L('Search workflows by name or description…', '按名称或描述检索工作流…'),
  libSearchAria: L('Search workflow library', '检索工作流库'),
  libEmptyTitle: L('No saved workflows', '暂无已保存工作流'),
  libEmptyHint: L('Import a local .js/.mjs workflow script, or ask the assistant to save reusable workflows via the workflow save action.', '可点击顶栏「导入脚本」导入本地 .js/.mjs 文件，或让助手通过工作流保存动作入库。'),
  libNoDescription: L('No description', '暂无描述'),
  libMetadataBadge: L('Metadata issue', '元数据异常'),
  libKvDescription: L('Description', '描述'),
  libKvWhenToUse: L('When to use', '适用场景'),
  libKvPhases: L('Phases', '阶段'),
  libPhasesUndeclared: L('Not declared', '未声明'),
  libSourceSection: L('Script Source (Read-only)', '脚本源码（只读）'),
  libCopySource: L('Copy source', '复制源码'),
  libTabDefinitions: L('Definitions', '工作流定义'),
  libTabRuns: L('Runs', '运行记录'),
  libDrawerTabSource: L('Source', '定义与源码'),
  libModeLabel: L('Execution mode', '运行模式'),
  libModeStandalone: L('Standalone', '独立运行'),
  libModeConversation: L('Bind to new conversation', '绑定新会话'),
  libBindConversationHint: L('Open a new conversation draft with this workflow attached. Send it with a question or a request to run.', '打开新会话草稿并附上此工作流。可以发送问题，也可以请求运行。'),
  libBindConversationAction: L('Continue in new conversation', '在新会话中继续'),
  runNotifyLabel: L('Run notifications', '运行通知'),
  runNotifyDefault: L('Default', '默认'),
  runNotifyDefaultHint: L('Notify always for manual runs and as needed for automated runs.', '手动运行时全部通知，自动触发时按需通知。'),
  libTargetNodeLabel: L('Compute node', '执行节点'),
  libTargetCwdLabel: L('Working directory', '工作目录'),
  libTargetCwdPlaceholder: L('Optional absolute path, e.g. /path/to/repo', '可选绝对路径，例如 /path/to/repo'),
  libTargetProfileLabel: L('Profile (optional)', '角色预设（可选）'),
  libProfileDefaultOption: L('Default profile', '默认角色预设'),
  libNodeLoadingPlaceholder: L('Loading nodes…', '正在加载节点…'),
  libNodeLocalDefault: L('local (Hub host)', 'local（本机）'),
  libArgsSection: L('Arguments', '输入参数'),
  libArgsModeForm: L('Form', '表单'),
  libArgsModeJson: L('JSON', 'JSON'),
  libArgsNoSchemaHint: L('Enter arguments as JSON. The workflow validates them when it starts.', '用 JSON 输入参数。工作流会在启动时校验。'),
  libArgsCannotSwitchToJson: L('Correct the highlighted values before switching to JSON. Your draft is kept.', '请先更正标出的字段再切换到 JSON。草稿已保留。'),
  dateRulesSection: L('Date range rules', '日期范围规则'),
  dateRulesAdd: L('Add rule', '添加规则'),
  dateRuleRange: L('Date range', '日期范围'),
  dateRuleDays: L('Days', '天数'),
  dateRuleDaysSuffix: L('days', '天'),
  dateRuleStart: L('Start date field', '开始日期字段'),
  dateRuleEnd: L('End date field', '结束日期字段'),
  dateRulePickField: L('Select a date field…', '选择日期字段…'),
  dateRuleTimezone: L('Time zone', '时区'),
  dateRuleRemove: L('Remove date rule', '移除日期规则'),
  dateRuleMissing: L('[missing]', '[已失效]'),
  libArgsEnumUnset: L('(unset)', '（不指定）'),
  libRunsAllModes: L('All', '全部'),
  libRunsStatusAll: L('All statuses', '全部状态'),
  libRunsStatusAria: L('Filter by run status', '按运行状态筛选'),
  libRunsEmptyTitle: L('No workflow runs yet', '暂无工作流运行记录'),
  libRunsEmptyHint: L('Run any workflow in standalone or conversation mode from the Definitions tab or CLI.', '可在“工作流定义”页或通过 CLI 发起独立或绑定会话的工作流运行。'),
  libRunsNoDefRuns: L('No runs recorded for this workflow yet.', '该工作流暂无运行记录。'),
  libRunsLoadError: L('Failed to load runs', '加载运行记录失败'),
  libRunsStandaloneBadge: L('Standalone', '独立'),
  libRunsSearchPlaceholder: L('Search runs by id, name, path, or node…', '按运行 ID、名称、路径或节点筛选…'),
  libRunSelectPlaceholder: L('Select a target conversation…', '选择目标会话…'),
  libRunSelectAria: L('Target conversation', '目标会话'),
  libNoConversations: L('No top-level conversations available.', '当前没有可用的顶层会话。'),
  libEditSection: L('Edit via Assistant', '交由助手修改'),
  libEditHint: L('Copy this request into a conversation to let the assistant update the workflow definition.', '复制以下提示发给助手，即可修改并重新校验工作流定义。'),
  libCopyEdit: L('Copy request', '复制修改提示'),
  libDeleteTitle: L('Delete workflow', '删除工作流'),
  libDeleteConfirmBtn: L('Delete', '确认删除'),
  libQuickRunAria: L('Quick run standalone', '一键独立运行'),
  libSaveAsPreset: L('Save as preset', '存为预设'),
  libImportOverwriteTitle: L('Overwrite existing workflow?', '覆盖已有工作流？'),
  libImportOverwriteBtn: L('Overwrite', '确认覆盖'),
  presetsSectionTitle: L('Quick Presets', '快捷预设'),
  presetsNewButton: L('New preset', '新建预设'),
  presetsNewTitle: L('New Preset', '新建快捷预设'),
  discardTitle: L('Discard unsaved changes?', '放弃未保存的修改？'),
  discard: L('Discard', '放弃修改'),
  presetConflict: L('This preset changed or was deleted. Reopen it to review.', '预设已更新或删除，请重新打开核对。'),
  presetsNeedWorkflowHint: L('Save or import a workflow definition before creating presets.', '请先导入或保存工作流定义，再创建快捷预设。'),
  presetsTabConfig: L('Configuration', '预设配置'),
  presetsFieldName: L('Preset name', '预设名称'),
  presetsFieldNamePlaceholder: L('e.g. Deploy staging API', '例如：发布测试环境 API'),
  presetsFieldDesc: L('Description', '备注'),
  presetsFieldDescPlaceholder: L('Short note about what this preset runs', '简要说明该预设的用途'),
  presetsFieldWorkflow: L('Workflow', '关联工作流'),
  presetsFieldWorkflowPlaceholder: L('Select a saved workflow…', '选择已保存的工作流…'),
  presetsFieldConfirm: L('Confirm before running', '运行前二次确认'),
  presetsFieldConfirmHint: L('Ask before launching production or destructive scripts.', '运行前请用户确认，适合生产任务和高风险脚本。'),
  presetsFieldPinned: L('Pin to top', '置顶预设'),
  presetsFieldPinnedHint: L('Keep this preset pinned at the top of Quick Presets and Omnibox suggestions.', '将该预设固定在快捷预设列表与全局搜索推荐顶部。'),
  presetsBadgeConfirm: L('Confirm', '需确认'),
  presetsBadgePinned: L('Pinned', '置顶'),
  presetsBadgeUnhealthy: L('Needs attention', '配置异常'),
  presetsNeverRun: L('Never run', '尚未运行'),
  presetsNoRuns: L('No runs launched from this preset yet.', '该预设暂无运行记录。'),
  presetsDeleteTitle: L('Delete preset', '删除快捷预设'),
  presetsDeleteConfirmBtn: L('Delete preset', '确认删除'),
  presetsRunConfirmTitle: L('Run preset?', '确认运行预设？'),
  presetsRunConfirmBtn: L('Run preset', '确认运行'),
  presetsNameRequired: L('Preset name is required.', '请输入预设名称。'),
  presetsWorkflowRequired: L('Select a workflow definition first.', '请先选择关联的工作流定义。'),
  presetsListInvalid: L('Invalid workflow presets payload', '快捷预设列表返回格式无效'),
  presetsSaveInvalid: L('Invalid preset save response payload', '快捷预设保存返回格式无效'),
  presetsArgsObjectOnly: L('Preset arguments must be a JSON object ({ ... }).', '快捷预设参数必须是 JSON 对象（{ ... }）。'),
  runDrawerMode: L('Mode', '模式'),
  runDrawerProfile: L('Profile', '角色预设'),
  runDrawerCarrier: L('Carrier session', '内部载体会话'),
  runDrawerCopyResult: L('Copy result', '复制结果'),
  runDrawerDiscuss: L('Discuss result', '带结果进对话'),
  runDrawerEditRerun: L('Edit args & rerun', '改参重跑'),
  runDrawerPendingAskTitle: L('Approval required in child agent', '子代理存在待审批请求'),
  runDrawerApproveAsk: L('Review & approve', '查看并审批'),
  runDrawerNotFound: L('Workflow run not found or still loading.', '未找到该运行记录或仍在加载。'),
  runDrawerPhases: L('Execution steps', '执行步骤'),
} as const

export const DATE_RULE_PRESET_COPY: Record<WorkflowDateRulePreset, LocalizedText> = {
  today: L('Today', '今天'),
  yesterday: L('Yesterday', '昨天'),
  thisWeek: L('This week', '本周'),
  lastWeek: L('Last week', '上周'),
  thisMonth: L('This month', '本月'),
  lastMonth: L('Last month', '上月'),
  lastNDays: L('Last N days', '最近 N 天'),
}
export function dateRuleIssueMessage(reason: DateRuleDraftIssue, index: number, l: HelmxLocale = D): string {
  switch (reason) {
    case 'missing_endpoint': return loc(l, `Select the start and end date fields for date rule ${index}.`, `请为第 ${index} 条日期规则选择开始与结束日期字段。`)
    case 'duplicate_endpoint': return loc(l, `Date rule ${index}: select two date fields that are not already in use.`, `请为第 ${index} 条日期规则选择两个未被占用的日期字段。`)
    case 'invalid_timezone': return loc(l, `Select a valid time zone for date rule ${index}.`, `请为第 ${index} 条日期规则选择有效时区。`)
    case 'invalid_days': return loc(l, `Date rule ${index}: days must be a positive integer.`, `第 ${index} 条日期规则的天数必须是正整数。`)
  }
}

export const fallbackConversationTitle = (id: number, l: HelmxLocale = D) => loc(l, `Subagent #${id}`, `子代理 #${id}`)
export const SWITCH_MODEL_APPLIED_COPY = {
  live: COPY.switchModelAppliedLive,
  restarted: COPY.switchModelAppliedRestarted,
  idle: COPY.switchModelAppliedIdle,
} as const

export const toolNodeProgressLabel = (done: number, total: number, l: HelmxLocale = D): string =>
  loc(l, `${done}/${total} completed`, `${done}/${total} 已完成`)

export const traceOpenChildLabel = (id: number, l: HelmxLocale = D) => loc(l, `Preview subagent conversation #${id}`, `预览子会话 #${id}`)
export const reportNodeCount = (count: number, l: HelmxLocale = D) => loc(l, `${count} ${count === 1 ? 'node' : 'nodes'}`, `${count} 个节点`)
export const steerSource = (id: number, l: HelmxLocale = D) => loc(l, `From #${id}`, `来自 #${id}`)
export const traceOpenSourceLabel = (id: number, l: HelmxLocale = D) => loc(l, `Preview source conversation #${id}`, `预览来源会话 #${id}`)
export const traceOpenParentLabel = (id: number, l: HelmxLocale = D) => loc(l, `Preview parent conversation #${id}`, `预览父会话 #${id}`)
export const traceOpenWorkbenchRunLabel = (runId: string, l: HelmxLocale = D) => loc(l, `Inspect ${runId} in Tasks`, `在任务面板查看 ${runId}`)
export const reportToggleLabel = (title: string, open: boolean, l: HelmxLocale = D) => (open ? loc(l, `Collapse ${title}`, `收起 ${title}`) : loc(l, `Expand ${title}`, `展开 ${title}`))
export const traceResumeFallbackLabel = (runId: string, l: HelmxLocale = D) => loc(l, `Resume ${runId}`, `续跑 ${runId}`)
export const attemptBadge = (n: number, l: HelmxLocale = D) => loc(l, `Try #${n}`, `第 ${n} 次`)
export const worktreeBadgeTitle = (branch: string, path: string | undefined, l: HelmxLocale = D) => {
  const detail = path ? `${branch} (${path})` : branch
  return loc(l, `Isolated worktree: ${detail}`, `隔离工作树：${detail}`)
}
export const workbenchResumeFailedButton = (n: number, l: HelmxLocale = D) => loc(l, `Resume failed (${n})`, `恢复失败 (${n})`)
export const workbenchResumeOutcome = (resumed: number, skipped: number, failed: number, l: HelmxLocale = D) => {
  const parts: string[] = []
  if (resumed > 0) parts.push(loc(l, `Resume submitted for ${resumed} ${resumed === 1 ? 'run' : 'runs'}`, `已提交 ${resumed} 个续跑任务`))
  if (skipped > 0) parts.push(loc(l, `Skipped ${skipped}`, `已跳过 ${skipped} 个任务`))
  if (failed > 0) parts.push(loc(l, `Resume failed for ${failed} ${failed === 1 ? 'run' : 'runs'}`, `${failed} 个任务续跑失败`))
  return parts.join(' · ')
}
export const workbenchResumeInvalidResult = (l: HelmxLocale = D) => loc(l, 'Invalid resume_failed response payload', '批量恢复返回结果格式无效')
export const trayCountLabel = (blocked: number, running: number, total: number, l: HelmxLocale = D) =>
  blocked > 0 && running > 0
    ? loc(l, `${blocked} awaiting approval · ${running} running`, `${blocked} 待审批 · ${running} 运行中`)
    : blocked > 0
      ? loc(l, `${blocked} awaiting approval`, `${blocked} 个任务待审批`)
      : loc(l, `${total} running`, `${total} 个任务运行中`)
export const trayAwaitingElapsed = (s: string, l: HelmxLocale = D) => loc(l, `waiting ${s}`, `等待 ${s}`)
export const replayMetaText = (runId: string, convId: number | undefined, savedName: string | undefined, l: HelmxLocale = D) => {
  const base = savedName !== undefined ? `${savedName} (${runId})` : runId
  return convId === undefined ? loc(l, `Replay ${base} standalone`, `独立重放 ${base}（无绑定会话）`) : loc(l, `Replay ${base} in conversation #${convId}`, `从 ${base} 重放到会话 #${convId}`)
}
export const abortRequestedNotice = (id: string, l: HelmxLocale = D) => loc(l, `Abort requested (${id})`, `已请求中止 ${id}`)
export const runDiscussionStartedNotice = (id: number, l: HelmxLocale = D) => loc(l, `Started discussion in conversation #${id}`, `已在会话 #${id} 发起讨论`)
export const replayAcceptedNotice = (id: string | undefined, l: HelmxLocale = D) => (id ? loc(l, `Checkpoint replay started (${id})`, `已启动断点重放 ${id}`) : loc(l, 'Checkpoint replay started', '已启动断点重放'))
export const rerunAcceptedNotice = (id: string | undefined, l: HelmxLocale = D) => (id ? loc(l, `Fresh re-run started (${id})`, `已发起全新重跑 ${id}`) : loc(l, 'Fresh re-run started', '已发起全新重跑'))
export const presetSavedNotice = (name: string, created: boolean, l: HelmxLocale = D) => (created ? loc(l, `Created preset "${name}"`, `已创建快捷预设「${name}」`) : loc(l, `Updated preset "${name}"`, `已更新快捷预设「${name}」`))
export const presetDeletedNotice = (name: string, l: HelmxLocale = D) => loc(l, `Deleted preset "${name}"`, `已删除快捷预设「${name}」`)
export const presetDeleteConfirmDesc = (name: string, l: HelmxLocale = D) => loc(l, `Delete preset "${name}"? The linked workflow definition and run history will remain intact.`, `确定删除快捷预设“${name}”吗？关联的工作流脚本与历史运行记录不会受影响。`)
export const presetRunConfirmDesc = (name: string, wf: string, nodeId: string | undefined, cwd: string | undefined, l: HelmxLocale = D) => {
  const target = [nodeId ?? 'local', cwd].filter((v): v is string => Boolean(v)).join(' · ')
  return loc(l, `Launch preset "${name}" (${wf} on ${target})?`, `确定运行快捷预设“${name}”（${wf}，目标：${target}）吗？`)
}
export const libImportOverwriteDesc = (name: string, l: HelmxLocale = D) => loc(l, `Workflow "${name}" already exists. Overwrite its saved definition? Run history and preset bindings will be kept.`, `工作流「${name}」已存在。确认覆盖更新其源码定义吗？历史运行记录与预设绑定会保留。`)
export const resumeInitiatedNotice = (id: string | undefined, l: HelmxLocale = D) => (id ? loc(l, `Resume initiated (${id})`, `已发起续跑任务 ${id}`) : loc(l, 'Resume initiated', '已发起续跑任务'))
export const selfVsSubtreeAriaLabel = (self: ExecutionStatus, eff: ExecutionStatus, l: HelmxLocale = D) => loc(l, `Self: ${statusLabel(self, l)}; subtree aggregate: ${statusLabel(eff, l)}`, `自身：${statusLabel(self, l)}；子树聚合：${statusLabel(eff, l)}`)
export const timingWallLine = (s: string, l: HelmxLocale = D) => loc(l, `Wall time: ${s}`, `总墙钟耗时：${s}`)
export const timingNodeTotalLine = (s: string, l: HelmxLocale = D) => loc(l, `Cumulative node time: ${s}`, `节点累计耗时：${s}`)
export const timingStartedLine = (s: string, l: HelmxLocale = D) => loc(l, `Started: ${s}`, `开始时间：${s}`)
export const timingSettledLine = (s: string, l: HelmxLocale = D) => loc(l, `Settled: ${s}`, `结束时间：${s}`)
export const libSubtitle = (n: number, l: HelmxLocale = D) => loc(l, `${n} saved workflow${n === 1 ? '' : 's'}`, `共 ${n} 个已保存工作流`)
export const libNoMatch = (q: string, l: HelmxLocale = D) => loc(l, `No workflows matching "${q}"`, `未找到匹配 “${q}” 的工作流`)
export const libPhasesSummary = (n: number, titles: string, l: HelmxLocale = D) => loc(l, `${n} phases: ${titles}`, `${n} 阶段：${titles}`)
export const libMetadataErrorText = (err: string, l: HelmxLocale = D) => loc(l, `Metadata error: ${err}`, `元数据错误：${err}`)
export const libArgsInvalidJson = (err: string, l: HelmxLocale = D) => loc(l, `Invalid JSON arguments: ${err}`, `参数 JSON 格式无效：${err}`)
export const libRunsSubtitle = (n: number, running: number, l: HelmxLocale = D) =>
  running > 0 ? loc(l, `${n} run${n === 1 ? '' : 's'} (${running} running)`, `共 ${n} 条运行（${running} 运行中）`) : loc(l, `${n} run${n === 1 ? '' : 's'}`, `共 ${n} 条运行记录`)
export const libRunsNoMatch = (q: string, l: HelmxLocale = D) => loc(l, `No runs matching "${q}"`, `未找到匹配 “${q}” 的运行记录`)
export const libRunsConvBadge = (id: number, l: HelmxLocale = D) => loc(l, `Conv #${id}`, `会话 #${id}`)
export const libSchemaFieldsBadge = (n: number, l: HelmxLocale = D) => loc(l, `${n} param${n === 1 ? '' : 's'}`, `${n} 个参数`)
export const libRunsResumeFailedStandaloneLabel = (n: number, l: HelmxLocale = D) => loc(l, `Resume failed (${n})`, `恢复独立失败 (${n})`)
export const formHydrateError = (reason: 'invalid_json' | 'not_object' | 'unknown_keys' | 'incompatible_value', detail: string | undefined, l: HelmxLocale = D): string =>
  reason === 'invalid_json'
    ? loc(l, 'Cannot switch to Form: invalid JSON syntax. Fix or clear it first.', '无法切换到表单：JSON 语法无效，请先修正或清空后切换。')
    : reason === 'not_object'
      ? loc(l, 'Cannot switch to Form: root JSON value must be an object.', '无法切换到表单：根级 JSON 必须是对象（{ ... }）。')
      : reason === 'unknown_keys'
        ? loc(l, `Cannot switch to Form: contains undeclared field(s) (${detail ?? ''}). Keep JSON mode or remove them first.`, `无法切换到表单：包含 Schema 未定义的字段（${detail ?? ''}），请保留在 JSON 模式或移除后再切换。`)
        : loc(l, `Cannot switch to Form: value for "${detail ?? ''}" is incompatible with its form control.`, `无法切换到表单：字段“${detail ?? ''}”的值类型与表单控件不兼容，请修正或保留在 JSON 模式。`)
export const runDrawerPendingAskItem = (id: number, title: string | undefined, n: number, l: HelmxLocale = D) => {
  const name = title ? `${title} (#${id})` : `#${id}`
  return loc(l, `${name} (${n} pending)`, `${name} 有 ${n} 条待审批`)
}
export const libDeletedNotice = (name: string, l: HelmxLocale = D) => loc(l, `Deleted workflow ${name}`, `已删除工作流 ${name}`)
export const libImportSavedNotice = (name: string, l: HelmxLocale = D) => loc(l, `Imported workflow ${name}`, `已导入工作流 ${name}`)
export const libImportEmptyFile = (f: string, l: HelmxLocale = D) => loc(l, `Selected file "${f}" is empty`, `所选文件「${f}」内容为空`)
export const libImportTooLarge = (f: string, l: HelmxLocale = D) => loc(l, `Selected file "${f}" exceeds the 512 KiB workflow script limit`, `所选文件「${f}」超过工作流脚本大小上限（512 KiB）`)
export const libImportReadFailed = (f: string, msg: string, l: HelmxLocale = D) => loc(l, `Failed to read "${f}": ${msg}`, `读取文件「${f}」失败：${msg}`)
export const libImportInvalidResponse = (l: HelmxLocale = D) => loc(l, 'Invalid workflow save response payload', '工作流保存返回格式无效')
export const libDeleteConfirmDesc = (name: string, l: HelmxLocale = D) => loc(l, `Delete saved workflow "${name}"? This action cannot be undone.`, `确定删除已保存的工作流 “${name}” 吗？该操作不可撤销。`)
export const libDetailInvalid = (l: HelmxLocale = D) => loc(l, 'Invalid workflow detail payload', '工作流详情返回格式无效')
export const libListInvalid = (l: HelmxLocale = D) => loc(l, 'Invalid workflow list payload', '工作流列表返回格式无效')
export const actionFailedNotice = (label: string, msg: string, l: HelmxLocale = D) => loc(l, `${label} failed: ${msg}`, `${label}失败：${msg}`)
export const abortRunConfirmDesc = (name: string, l: HelmxLocale = D) => loc(l, `Abort running "${name}"? In-flight steps and child tasks will be stopped.`, `确定要中止正在运行的“${name}”吗？进行中的步骤与子任务将被中断。`)

const NON_RESUMABLE_COPY: Record<WorkflowNonResumableCode, LocalizedText> = {
  workflow_action_uncertain: L('Not resumable (in-flight or failed non-idempotent step with uncertain side effects)', '不可续跑（含未确认完成或失败的非幂等步骤，可能已产生外部副作用）'),
  journal_read_failed: L('Not resumable (workflow journal is missing or unreadable)', '不可续跑（工作流账本缺失或损坏）'),
  missing_script_source: L('Not resumable (script source was not persisted)', '不可续跑（未持久化脚本源）'),
  missing_subagent_spec: L('Not resumable (subagent launch spec is missing)', '不可续跑（缺少子代理持久化规格）'),
  missing_execution_handle: L('Not resumable (child session was not established before stopping)', '不可续跑（停止前尚未建立子会话，请直接重新发起）'),
  validation_error: L('Not resumable (validation error)', '不可续跑（参数或定义校验失败）'),
  syntax_error: L('Not resumable (script syntax error)', '不可续跑（脚本存在语法错误）'),
  crash_recovery_limit: L('Not resumable (crash recovery limit reached)', '不可续跑（连续崩溃恢复已达上限）'),
}
export const nonResumableReasonLabel = (code: WorkflowNonResumableCode, l: HelmxLocale = D): string => resolveLocalizedText(NON_RESUMABLE_COPY[code], l)

export const buildWorkflowEditRequestLines = (name: string, description: string | undefined, l: HelmxLocale = D): string[] =>
  l === 'zh-CN'
    ? [`请查看并更新已保存的工作流 "${name}"：`, ...(description !== undefined ? [`当前描述：${description}`] : []), '1. 先调用 builtin:workflow 的 get 动作读取当前源码；', '2. 根据我的需求修改并确保 export const meta 为纯字面量；', '3. 调用 builtin:workflow 的 save 动作写回。']
    : [`Inspect and update the saved workflow "${name}":`, ...(description !== undefined ? [`Current description: ${description}`] : []), '1. Read the current source using builtin:workflow action `get`;', '2. Apply my requested edits while keeping `export const meta` a pure literal;', '3. Save the updated script with builtin:workflow action `save`.']

export const workflowLoadMoreLabel = (remaining: number, locale: HelmxLocale) => remaining > 0
  ? loc(locale, `Load more (${remaining} remaining)`, `加载更多（还有 ${remaining} 条）`)
  : resolveLocalizedText(COPY.loadMoreRuns, locale)
