/**
 * Localized copy dictionary for builtin:workflow UI surfaces (en / zh-CN).
 * Zero Emoji; concise engineering language.
 */
import {
  DEFAULT_HELMX_LOCALE,
  resolveLocalizedText,
  type HelmxLocale,
  type LocalizedText,
} from '@helmx/ui'
import type { WorkflowNonResumableCode } from '../../contracts-types.js'

const zh = (locale: HelmxLocale): boolean => locale === 'zh-CN'

export const SPIN_CLASS = 'spin-slow'

// ---------------------------------------------------------------------------
// Status & badge labels
// ---------------------------------------------------------------------------

export type ExecutionStatusKey = 'blocked' | 'working' | 'aborted' | 'error' | 'done' | 'pending'

export const STATUS_COPY: Record<ExecutionStatusKey, LocalizedText> = {
  blocked: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
  working: { en: 'Running', 'zh-CN': '运行中' },
  aborted: { en: 'Aborted', 'zh-CN': '已中止' },
  error: { en: 'Failed', 'zh-CN': '失败' },
  done: { en: 'Completed', 'zh-CN': '已完成' },
  pending: { en: 'Queued', 'zh-CN': '排队中' },
}

export function statusLabel(status: ExecutionStatusKey, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return resolveLocalizedText(STATUS_COPY[status], locale)
}

export function runStatusLabel(
  status: 'running' | 'completed' | 'failed' | 'aborted',
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  if (status === 'running') return statusLabel('working', locale)
  if (status === 'completed') return statusLabel('done', locale)
  if (status === 'aborted') return statusLabel('aborted', locale)
  return statusLabel('error', locale)
}

export const COPY = {
  // Common actions
  abort: { en: 'Abort', 'zh-CN': '中止' },
  resume: { en: 'Resume', 'zh-CN': '续跑' },
  replay: { en: 'Checkpoint replay', 'zh-CN': '断点重放' },
  replayMenu: { en: 'Checkpoint replay…', 'zh-CN': '断点重放…' },
  rerun: { en: 'Re-run', 'zh-CN': '重跑' },
  moreActions: { en: 'More actions', 'zh-CN': '更多操作' },
  save: { en: 'Save', 'zh-CN': '保存' },
  saving: { en: 'Saving…', 'zh-CN': '保存中…' },
  refresh: { en: 'Refresh', 'zh-CN': '刷新' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  close: { en: 'Close', 'zh-CN': '关闭' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  deleting: { en: 'Deleting…', 'zh-CN': '删除中…' },
  run: { en: 'Run', 'zh-CN': '运行' },
  loading: { en: 'Loading…', 'zh-CN': '加载中…' },

  // Trace rows
  subagentLabel: { en: 'Subagent', 'zh-CN': '子代理' },
  workflowLabel: { en: 'Workflow', 'zh-CN': '工作流' },
  actionLabel: { en: 'Action', 'zh-CN': '动作' },
  backgroundRunning: { en: 'Running in background', 'zh-CN': '后台运行中' },
  backgroundDispatched: { en: 'Dispatched in background', 'zh-CN': '已转后台执行' },
  resumedBelow: { en: 'Resumed below', 'zh-CN': '已在下方续接' },
  expandDetails: { en: 'Expand call details', 'zh-CN': '展开调用详情' },
  collapseDetails: { en: 'Collapse call details', 'zh-CN': '收起调用详情' },
  switchModelTitle: { en: 'Switch subagent model', 'zh-CN': '切换子代理模型' },
  switchModelAppliedLive: { en: 'next LLM request', 'zh-CN': '下次请求生效' },
  switchModelAppliedRestarted: { en: 'restarted in place', 'zh-CN': '已原地重启' },
  switchModelAppliedIdle: { en: 'saved for next turn', 'zh-CN': '已更新配置' },
  abortWorkflowTitle: { en: 'Abort workflow run?', 'zh-CN': '中止工作流运行？' },
  abortWorkflowConfirm: { en: 'Abort run', 'zh-CN': '确认中止' },
  abortSubagentTitle: { en: 'Abort subagent task?', 'zh-CN': '中止子代理任务？' },
  abortSubagentConfirm: { en: 'Abort task', 'zh-CN': '确认中止' },

  // Live snippet tags
  tagTool: { en: 'Tool', 'zh-CN': '工具' },
  tagThinking: { en: 'Thinking', 'zh-CN': '思考' },
  tagOutput: { en: 'Output', 'zh-CN': '输出' },
  tagError: { en: 'Error', 'zh-CN': '错误' },
  tagApproval: { en: 'Approval', 'zh-CN': '审批' },
  snippetThinking: { en: 'Thinking…', 'zh-CN': '思考中…' },
  snippetStarting: { en: 'Starting…', 'zh-CN': '启动中…' },
  snippetGateFailed: { en: 'Gate failed', 'zh-CN': '门禁未通过' },
  snippetExecFailed: { en: 'Execution failed', 'zh-CN': '执行失败' },
  snippetAborted: { en: 'Aborted', 'zh-CN': '已中止' },
  snippetLoadFailed: { en: 'Failed to load details', 'zh-CN': '详情加载失败' },

  // Background report
  reportSubagentTitle: { en: 'Subagent Report', 'zh-CN': '子代理汇报' },
  reportWorkflowTitle: { en: 'Workflow Report', 'zh-CN': '工作流汇报' },
  reportInvalidTitle: { en: 'Invalid Background Report', 'zh-CN': '无效后台汇报' },
  reportInvalidBadge: { en: 'Corrupted', 'zh-CN': '数据损坏' },
  reportInvalidPreview: { en: 'Unrecognized report payload', 'zh-CN': '无法解析汇报载荷' },
  reportInvalidCallout: {
    en: 'The background report metadata is incomplete or corrupted. Raw message content is shown below.',
    'zh-CN': '后台汇报元数据缺失或损坏，以下保留原始消息内容。',
  },
  reportKvName: { en: 'Task', 'zh-CN': '任务' },
  reportKvRunId: { en: 'Run ID', 'zh-CN': '运行 ID' },
  reportKvDeliveredAt: { en: 'Delivered', 'zh-CN': '送达时间' },
  reportKvKind: { en: 'Type', 'zh-CN': '类型' },
  reportKvSubagent: { en: 'Subagent', 'zh-CN': '子代理' },
  reportResultSection: { en: 'Result', 'zh-CN': '返回结果' },
  reportNoResult: { en: 'No result payload.', 'zh-CN': '无返回内容。' },
  reportOtherTasks: { en: 'Other running tasks', 'zh-CN': '其余运行中任务' },

  // Subagent steer
  steerCardTitle: { en: 'Parent Steer', 'zh-CN': '父会话插话引导' },
  steerInvalidTitle: { en: 'Invalid Parent Steer', 'zh-CN': '无效父会话插话' },
  steerInvalidBadge: { en: 'Corrupted', 'zh-CN': '数据损坏' },
  steerInvalidPreview: { en: 'Unrecognized steer payload', 'zh-CN': '无法解析插话载荷' },
  steerInvalidCallout: {
    en: 'The steer metadata is incomplete or corrupted. Raw message content is shown below.',
    'zh-CN': '父会话插话元数据缺失或损坏，以下保留原始消息内容。',
  },
  steerKvRunId: { en: 'Run ID', 'zh-CN': '运行 ID' },
  steerKvParent: { en: 'From session', 'zh-CN': '来源会话' },
  steerKvDeliveredAt: { en: 'Sent', 'zh-CN': '发送时间' },
  steerGuidanceSection: { en: 'Guidance', 'zh-CN': '纠偏内容' },

  // Workbench & Run card
  workbenchTitle: { en: 'Workflows & Subagents', 'zh-CN': '工作流与子代理' },
  workbenchLibrary: { en: 'Library', 'zh-CN': '工作流库' },
  workbenchNoConversation: { en: 'Select a conversation to view tasks.', 'zh-CN': '请选择一个会话以查看任务。' },
  workbenchNoRuns: { en: 'No workflows or subagents in this conversation yet.', 'zh-CN': '当前会话暂无工作流或子代理任务。' },
  workbenchLoadError: { en: 'Failed to sync task state.', 'zh-CN': '任务状态同步失败。' },
  workbenchResumeTitle: { en: 'Resume all resumable failed runs in this conversation', 'zh-CN': '恢复当前会话下所有可续跑的失败任务' },
  workbenchResumeNone: { en: 'No failed runs to resume.', 'zh-CN': '没有需要恢复的失败任务。' },
  defaultPhaseTitle: { en: 'Other Steps', 'zh-CN': '其他步骤' },
  runNoNodes: { en: 'No steps recorded yet.', 'zh-CN': '暂无执行步骤。' },
  runResultSection: { en: 'Result', 'zh-CN': '执行结果' },
  runExpandResult: { en: 'Expand', 'zh-CN': '展开' },
  runCollapseResult: { en: 'Collapse', 'zh-CN': '收起' },
  runLogsSection: { en: 'Logs', 'zh-CN': '日志' },
  runtimeNodeBadge: { en: 'Node script', 'zh-CN': '节点脚本' },
  runLiveOutputSection: { en: 'Output log', 'zh-CN': '输出日志' },
  runLiveOutputEmpty: { en: 'Waiting for output…', 'zh-CN': '等待输出…' },
  runCopyOutput: { en: 'Copy log', 'zh-CN': '复制日志' },
  runCachedBadge: { en: 'Cached', 'zh-CN': '缓存命中' },
  runSavedBadge: { en: 'Saved', 'zh-CN': '已保存' },
  runGatePassed: { en: 'Gate passed', 'zh-CN': '门禁通过' },
  runGateFailed: { en: 'Gate failed', 'zh-CN': '门禁失败' },
  runKvRunId: { en: 'Run ID', 'zh-CN': '运行 ID' },
  runKvStatus: { en: 'Status', 'zh-CN': '状态' },
  runKvCreatedAt: { en: 'Created', 'zh-CN': '创建时间' },
  runKvSettledAt: { en: 'Settled', 'zh-CN': '结束时间' },
  runKvSavedDef: { en: 'Definition', 'zh-CN': '定义名' },
  runKvPreset: { en: 'Preset', 'zh-CN': '快捷预设' },
  runKvSkillSource: { en: 'Skill script', 'zh-CN': '技能脚本' },
  runArgsSection: { en: 'Arguments', 'zh-CN': '运行参数' },
  runArgsRedactedBadge: { en: 'Redacted', 'zh-CN': '已脱敏' },
  runArgsCopy: { en: 'Copy args', 'zh-CN': '复制参数' },
  runArgsRedactedNotice: {
    en: 'Arguments contained secrets that were redacted on disk; enter values manually before re-running or saving.',
    'zh-CN': '参数包含已脱敏的敏感字段，请手动补填后再重跑或存为预设。',
  },
  runKvSourceRun: { en: 'Replayed from', 'zh-CN': '重放来源' },
  runKvResumedBy: { en: 'Resumed by', 'zh-CN': '已被续跑' },
  runKvResumability: { en: 'Resumability', 'zh-CN': '续跑状态' },
  nodeKvBackend: { en: 'Agent', 'zh-CN': '代理类型' },
  nodeKvNode: { en: 'Node', 'zh-CN': '节点' },
  nodeKvExecution: { en: 'Execution', 'zh-CN': '执行句柄' },
  nodeKvCwd: { en: 'CWD', 'zh-CN': '工作目录' },
  nodeKvWorktree: { en: 'Worktree', 'zh-CN': '工作树' },
  nodeKvModel: { en: 'Model', 'zh-CN': '模型' },
  nodeKvDuration: { en: 'Duration', 'zh-CN': '耗时' },
  nodeKvTokens: { en: 'Tokens', 'zh-CN': 'Token' },
  nodeSectionPrompt: { en: 'Prompt', 'zh-CN': '指令' },
  nodeSectionOutput: { en: 'Output', 'zh-CN': '输出' },
  nodeSectionError: { en: 'Error', 'zh-CN': '错误' },
  nodeSectionGate: { en: 'Gate', 'zh-CN': '门禁' },
  replayHint: { en: 'Leave blank to reuse original arguments, or enter JSON to override.', 'zh-CN': '留空沿用原参数，或输入 JSON 覆盖参数。' },
  replayArgsPlaceholder: { en: 'Optional JSON args, e.g. {"target":"api"}', 'zh-CN': '可选 JSON 参数，例如 {"target":"api"}' },
  replaySubmit: { en: 'Start replay', 'zh-CN': '开始重放' },

  // Active tray
  trayRegionAria: { en: 'Active workflows and subagents', 'zh-CN': '运行中的工作流与子代理' },
  trayWorkbench: { en: 'Tasks', 'zh-CN': '任务面板' },
  trayExpand: { en: 'Expand active tasks', 'zh-CN': '展开运行中任务' },
  trayCollapse: { en: 'Collapse active tasks', 'zh-CN': '收起运行中任务' },

  // Library screen
  libTitle: { en: 'Workflow Library', 'zh-CN': '工作流库' },
  libImportScript: { en: 'Import script', 'zh-CN': '导入脚本' },
  libImporting: { en: 'Importing…', 'zh-CN': '导入中…' },
  libImportInputAria: { en: 'Import local workflow script file (.js or .mjs)', 'zh-CN': '选择本地工作流脚本文件（.js 或 .mjs）' },
  libSearchPlaceholder: { en: 'Search workflows by name or description…', 'zh-CN': '按名称或描述检索工作流…' },
  libSearchAria: { en: 'Search workflow library', 'zh-CN': '检索工作流库' },
  libEmptyTitle: { en: 'No saved workflows', 'zh-CN': '暂无已保存工作流' },
  libEmptyHint: {
    en: 'Import a local .js/.mjs workflow script, or ask the assistant to save reusable workflows via the workflow save action.',
    'zh-CN': '可点击顶栏「导入脚本」导入本地 .js/.mjs 文件，或让助手通过工作流保存动作入库。',
  },
  libNoDescription: { en: 'No description', 'zh-CN': '暂无描述' },
  libMetadataBadge: { en: 'Metadata issue', 'zh-CN': '元数据异常' },
  libKvDescription: { en: 'Description', 'zh-CN': '描述' },
  libKvWhenToUse: { en: 'When to use', 'zh-CN': '适用场景' },
  libKvPhases: { en: 'Phases', 'zh-CN': '阶段' },
  libPhasesUndeclared: { en: 'Not declared', 'zh-CN': '未声明' },
  libSourceSection: { en: 'Script Source (Read-only)', 'zh-CN': '脚本源码（只读）' },
  libCopySource: { en: 'Copy source', 'zh-CN': '复制源码' },
  libTabDefinitions: { en: 'Definitions', 'zh-CN': '工作流定义' },
  libTabRuns: { en: 'Runs', 'zh-CN': '运行记录' },
  libDrawerTabRun: { en: 'Run', 'zh-CN': '运行' },
  libDrawerTabRuns: { en: 'Runs', 'zh-CN': '运行记录' },
  libDrawerTabSource: { en: 'Source', 'zh-CN': '定义与源码' },
  libModeLabel: { en: 'Execution mode', 'zh-CN': '运行模式' },
  libModeStandalone: { en: 'Standalone', 'zh-CN': '独立运行' },
  libModeConversation: { en: 'Bind to conversation', 'zh-CN': '绑定会话' },
  libTargetNodeLabel: { en: 'Compute node', 'zh-CN': '执行节点' },
  libTargetCwdLabel: { en: 'Working directory', 'zh-CN': '工作目录' },
  libTargetCwdPlaceholder: { en: 'Optional absolute path, e.g. /path/to/repo', 'zh-CN': '可选绝对路径，例如 /path/to/repo' },
  libTargetProfileLabel: { en: 'Profile (optional)', 'zh-CN': '角色预设（可选）' },
  libProfileDefaultOption: { en: 'Default profile', 'zh-CN': '默认角色预设' },
  libNodeLoadingPlaceholder: { en: 'Loading nodes…', 'zh-CN': '正在加载节点…' },
  libNodeLocalDefault: { en: 'local (Hub host)', 'zh-CN': 'local（本机）' },
  libArgsSection: { en: 'Arguments', 'zh-CN': '输入参数' },
  libArgsModeForm: { en: 'Form', 'zh-CN': '表单' },
  libArgsModeJson: { en: 'JSON', 'zh-CN': 'JSON' },
  libArgsNoSchemaHint: {
    en: 'This workflow has no declared inputSchema; enter optional JSON arguments.',
    'zh-CN': '该工作流未声明 inputSchema，可输入可选 JSON 参数。',
  },
  libArgsEnumUnset: { en: '(unset)', 'zh-CN': '（不指定）' },
  libRunsAllModes: { en: 'All', 'zh-CN': '全部' },
  libRunsStatusAll: { en: 'All statuses', 'zh-CN': '全部状态' },
  libRunsStatusAria: { en: 'Filter by run status', 'zh-CN': '按运行状态筛选' },
  libRunsEmptyTitle: { en: 'No workflow runs yet', 'zh-CN': '暂无工作流运行记录' },
  libRunsEmptyHint: {
    en: 'Run any workflow in standalone or conversation mode from the Definitions tab or CLI.',
    'zh-CN': '可在“工作流定义”页或通过 CLI 发起独立或绑定会话的工作流运行。',
  },
  libRunsNoDefRuns: { en: 'No runs recorded for this workflow yet.', 'zh-CN': '该工作流暂无运行记录。' },
  libRunsLoadError: { en: 'Failed to load runs', 'zh-CN': '加载运行记录失败' },
  libRunsStandaloneBadge: { en: 'Standalone', 'zh-CN': '独立' },
  libRunsSearchPlaceholder: { en: 'Search runs by id, name, path, or node…', 'zh-CN': '按运行 ID、名称、路径或节点筛选…' },
  libRunSection: { en: 'Launch Workflow', 'zh-CN': '启动运行' },
  libRunSelectPlaceholder: { en: 'Select a target conversation…', 'zh-CN': '选择目标会话…' },
  libRunSelectAria: { en: 'Target conversation', 'zh-CN': '目标会话' },
  libArgsPlaceholder: { en: 'Optional JSON args, e.g. {"target":"api"}', 'zh-CN': '可选 JSON 参数，例如 {"target":"api"}' },
  libNoConversations: { en: 'No top-level conversations available.', 'zh-CN': '当前没有可用的顶层会话。' },
  libEditSection: { en: 'Edit via Assistant', 'zh-CN': '交由助手修改' },
  libEditHint: {
    en: 'Copy this request into a conversation to let the assistant update the workflow definition.',
    'zh-CN': '复制以下提示发给助手，即可修改并重新校验工作流定义。',
  },
  libCopyEdit: { en: 'Copy request', 'zh-CN': '复制修改提示' },
  libDeleteTitle: { en: 'Delete workflow', 'zh-CN': '删除工作流' },
  libDeleteConfirmBtn: { en: 'Delete', 'zh-CN': '确认删除' },
  libQuickRunAria: { en: 'Quick run standalone', 'zh-CN': '一键独立运行' },
  libSaveAsPreset: { en: 'Save as preset', 'zh-CN': '存为预设' },

  // Quick presets
  presetsSectionTitle: { en: 'Quick Presets', 'zh-CN': '快捷预设' },
  presetsNewButton: { en: 'New preset', 'zh-CN': '新建预设' },
  presetsNewTitle: { en: 'New Preset', 'zh-CN': '新建快捷预设' },
  presetsNeedWorkflowHint: {
    en: 'Save or import a workflow definition before creating presets.',
    'zh-CN': '请先导入或保存工作流定义，再创建快捷预设。',
  },
  presetsTabConfig: { en: 'Configuration', 'zh-CN': '预设配置' },
  presetsTabRuns: { en: 'Runs', 'zh-CN': '运行记录' },
  presetsFieldName: { en: 'Preset name', 'zh-CN': '预设名称' },
  presetsFieldNamePlaceholder: { en: 'e.g. Deploy staging API', 'zh-CN': '例如：发布测试环境 API' },
  presetsFieldDesc: { en: 'Description (optional)', 'zh-CN': '备注（可选）' },
  presetsFieldDescPlaceholder: { en: 'Short note about what this preset runs', 'zh-CN': '简要说明该预设的用途' },
  presetsFieldWorkflow: { en: 'Workflow', 'zh-CN': '关联工作流' },
  presetsFieldWorkflowPlaceholder: { en: 'Select a saved workflow…', 'zh-CN': '选择已保存的工作流…' },
  presetsFieldConfirm: { en: 'Confirm before running', 'zh-CN': '运行前二次确认' },
  presetsFieldConfirmHint: {
    en: 'Prompt for confirmation before launching (recommended for production or destructive scripts on mobile).',
    'zh-CN': '点击运行前弹出确认框，防止在手机端误触高危脚本。',
  },
  presetsFieldPinned: { en: 'Pin to top', 'zh-CN': '置顶预设' },
  presetsFieldPinnedHint: {
    en: 'Keep this preset pinned at the top of Quick Presets and Omnibox suggestions.',
    'zh-CN': '将该预设固定在快捷预设列表与全局搜索推荐顶部。',
  },
  presetsBadgeConfirm: { en: 'Confirm', 'zh-CN': '需确认' },
  presetsBadgePinned: { en: 'Pinned', 'zh-CN': '置顶' },
  presetsPinAction: { en: 'Pin preset', 'zh-CN': '置顶预设' },
  presetsUnpinAction: { en: 'Unpin preset', 'zh-CN': '取消置顶' },
  presetsBadgeUnhealthy: { en: 'Needs attention', 'zh-CN': '配置异常' },
  presetsBadgeLocal: { en: 'local', 'zh-CN': '本机' },
  presetsNeverRun: { en: 'Never run', 'zh-CN': '尚未运行' },
  presetsNoRuns: { en: 'No runs launched from this preset yet.', 'zh-CN': '该预设暂无运行记录。' },
  presetsRunNow: { en: 'Run now', 'zh-CN': '立即运行' },
  presetsDeleteTitle: { en: 'Delete preset', 'zh-CN': '删除快捷预设' },
  presetsDeleteConfirmBtn: { en: 'Delete preset', 'zh-CN': '确认删除' },
  presetsRunConfirmTitle: { en: 'Run preset?', 'zh-CN': '确认运行预设？' },
  presetsRunConfirmBtn: { en: 'Run preset', 'zh-CN': '确认运行' },
  presetsNameRequired: { en: 'Preset name is required.', 'zh-CN': '请输入预设名称。' },
  presetsWorkflowRequired: { en: 'Select a workflow definition first.', 'zh-CN': '请先选择关联的工作流定义。' },
  presetsListInvalid: { en: 'Invalid workflow presets payload', 'zh-CN': '快捷预设列表返回格式无效' },
  presetsSaveInvalid: { en: 'Invalid preset save response payload', 'zh-CN': '快捷预设保存返回格式无效' },
  presetsArgsObjectOnly: {
    en: 'Preset arguments must be a JSON object ({ ... }).',
    'zh-CN': '快捷预设参数必须是 JSON 对象（{ ... }）。',
  },

  // Run detail drawer
  runDrawerMode: { en: 'Mode', 'zh-CN': '模式' },
  runDrawerNode: { en: 'Node', 'zh-CN': '节点' },
  runDrawerCwd: { en: 'CWD', 'zh-CN': '工作目录' },
  runDrawerProfile: { en: 'Profile', 'zh-CN': '角色预设' },
  runDrawerCarrier: { en: 'Carrier session', 'zh-CN': '内部载体会话' },
  runDrawerCopyResult: { en: 'Copy result', 'zh-CN': '复制结果' },
  runDrawerOpenConv: { en: 'Open conversation', 'zh-CN': '打开所属会话' },
  runDrawerDiscuss: { en: 'Discuss result', 'zh-CN': '带结果进对话' },
  runDrawerEditRerun: { en: 'Edit args & rerun', 'zh-CN': '改参重跑' },
  runDrawerReplayTitle: { en: 'Checkpoint replay', 'zh-CN': '断点重放' },
  libImportOverwriteTitle: { en: 'Overwrite existing workflow?', 'zh-CN': '覆盖已有工作流？' },
  libImportOverwriteBtn: { en: 'Overwrite', 'zh-CN': '确认覆盖' },
  runDrawerPendingAskTitle: {
    en: 'Approval required in child agent',
    'zh-CN': '子代理存在待审批请求',
  },
  runDrawerApproveAsk: { en: 'Review & approve', 'zh-CN': '查看并审批' },
  runDrawerNotFound: { en: 'Workflow run not found or still loading.', 'zh-CN': '未找到该运行记录或仍在加载。' },
  runDrawerPhases: { en: 'Execution steps', 'zh-CN': '执行步骤' },
} as const

// ---------------------------------------------------------------------------
// Parameterized copy helpers
// ---------------------------------------------------------------------------

export function fallbackConversationTitle(id: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `子代理 #${id}` : `Subagent #${id}`
}

export function traceOpenChildLabel(id: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `打开子会话 #${id}` : `Open subagent conversation #${id}`
}

export function traceOpenParentLabel(id: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `打开父会话 #${id}` : `Open parent conversation #${id}`
}

export function traceOpenWorkbenchRunLabel(runId: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `在任务面板查看 ${runId}` : `Inspect ${runId} in Tasks`
}

export function reportToggleLabel(title: string, open: boolean, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (zh(locale)) return open ? `收起 ${title}` : `展开 ${title}`
  return open ? `Collapse ${title}` : `Expand ${title}`
}

export function traceResumeFallbackLabel(runId: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `续跑 ${runId}` : `Resume ${runId}`
}

export function attemptBadge(attempt: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `第 ${attempt} 次` : `Try #${attempt}`
}

export function worktreeBadgeTitle(
  branch: string,
  path: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const detail = path ? `${branch} (${path})` : branch
  return zh(locale) ? `隔离工作树：${detail}` : `Isolated worktree: ${detail}`
}

export function workbenchResumeFailedButton(count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `恢复失败 (${count})` : `Resume failed (${count})`
}

export function workbenchResumeStarted(resumed: number, skipped: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (zh(locale)) return skipped > 0 ? `已拉起 ${resumed} 个失败任务，跳过 ${skipped} 个` : `已拉起 ${resumed} 个失败任务`
  return skipped > 0 ? `Resumed ${resumed} failed run(s), skipped ${skipped}` : `Resumed ${resumed} failed run(s)`
}

export function workbenchResumeAllSkipped(skipped: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `无可恢复任务（已跳过 ${skipped} 个）` : `No resumable runs (skipped ${skipped})`
}

export function workbenchResumeInvalidResult(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? '批量恢复返回结果格式无效' : 'Invalid resume_failed response payload'
}

export function trayCountLabel(blocked: number, running: number, total: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (zh(locale)) {
    if (blocked > 0 && running > 0) return `${blocked} 待审批 · ${running} 运行中`
    if (blocked > 0) return `${blocked} 个任务待审批`
    return `${total} 个任务运行中`
  }
  if (blocked > 0 && running > 0) return `${blocked} awaiting approval · ${running} running`
  if (blocked > 0) return `${blocked} awaiting approval`
  return `${total} running`
}

export function trayAwaitingElapsed(elapsed: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `等待 ${elapsed}` : `waiting ${elapsed}`
}

export function replayMetaText(
  runId: string,
  conversationId: number | undefined,
  savedName: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const base = savedName !== undefined ? `${savedName} (${runId})` : runId
  if (conversationId === undefined) {
    return zh(locale) ? `独立重放 ${base}（无绑定会话）` : `Replay ${base} standalone`
  }
  return zh(locale) ? `从 ${base} 重放到会话 #${conversationId}` : `Replay ${base} in conversation #${conversationId}`
}

export function replayAcceptedNotice(newRunId: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `已启动断点重放 ${newRunId}` : `Checkpoint replay started (${newRunId})`
}

export function rerunAcceptedNotice(newRunId: string | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (newRunId) return zh(locale) ? `已发起全新重跑 ${newRunId}` : `Fresh re-run started (${newRunId})`
  return zh(locale) ? '已发起全新重跑' : 'Fresh re-run started'
}

export function presetSavedNotice(name: string, created: boolean, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (zh(locale)) return created ? `已创建快捷预设「${name}」` : `已更新快捷预设「${name}」`
  return created ? `Created preset "${name}"` : `Updated preset "${name}"`
}

export function presetDeletedNotice(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `已删除快捷预设「${name}」` : `Deleted preset "${name}"`
}

export function presetDeleteConfirmDesc(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `确定删除快捷预设“${name}”吗？关联的工作流脚本与历史运行记录不会受影响。`
    : `Delete preset "${name}"? The linked workflow definition and run history will remain intact.`
}

export function presetRunConfirmDesc(
  name: string,
  workflowName: string,
  nodeId: string | undefined,
  cwd: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const target = [nodeId ?? 'local', cwd].filter((v): v is string => v !== undefined && v !== '').join(' · ')
  return zh(locale)
    ? `确定运行快捷预设“${name}”（${workflowName}，目标：${target}）吗？`
    : `Launch preset "${name}" (${workflowName} on ${target})?`
}

export function presetRunStartedNotice(
  name: string,
  runId: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const suffix = runId !== undefined ? ` (${runId})` : ''
  return zh(locale) ? `已启动预设「${name}」${suffix}` : `Started preset "${name}"${suffix}`
}

export function libImportOverwriteDesc(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `工作流「${name}」已存在。确认覆盖更新其源码定义吗？历史运行记录与预设绑定会保留。`
    : `Workflow "${name}" already exists. Overwrite its saved definition? Run history and preset bindings will be kept.`
}

export function libAutorunBlockedNotice(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `工作流「${name}」需要填写必填参数或存在元数据异常，已为你打开运行表单。`
    : `Workflow "${name}" requires arguments or has a metadata issue; opened the launch form instead.`
}

export function resumeInitiatedNotice(newRunId: string | undefined, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  if (newRunId) return zh(locale) ? `已发起续跑任务 ${newRunId}` : `Resume initiated (${newRunId})`
  return zh(locale) ? '已发起续跑任务' : 'Resume initiated'
}

export function selfVsSubtreeAriaLabel(
  selfStatus: ExecutionStatusKey,
  effectiveStatus: ExecutionStatusKey,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const selfText = statusLabel(selfStatus, locale)
  const subText = statusLabel(effectiveStatus, locale)
  return zh(locale)
    ? `自身：${selfText}；子树聚合：${subText}`
    : `Self: ${selfText}; subtree aggregate: ${subText}`
}

export function timingWallLine(text: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `总墙钟耗时：${text}` : `Wall time: ${text}`
}

export function timingNodeTotalLine(text: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `节点累计耗时：${text}` : `Cumulative node time: ${text}`
}

export function timingStartedLine(text: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `开始时间：${text}` : `Started: ${text}`
}

export function timingSettledLine(text: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `结束时间：${text}` : `Settled: ${text}`
}

export function libSubtitle(count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `共 ${count} 个已保存工作流` : `${count} saved workflow${count === 1 ? '' : 's'}`
}

export function libNoMatch(query: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `未找到匹配 “${query}” 的工作流` : `No workflows matching "${query}"`
}

export function libPhasesSummary(count: number, titles: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `${count} 阶段：${titles}` : `${count} phases: ${titles}`
}

export function libMetadataErrorText(err: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `元数据错误：${err}` : `Metadata error: ${err}`
}

export function libArgsInvalidJson(err: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `参数 JSON 格式无效：${err}` : `Invalid JSON arguments: ${err}`
}

export function libPickConversationFirst(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? '请先选择一个目标会话' : 'Select a target conversation first'
}

export function libRunStarted(name: string, convId: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `已在会话 #${convId} 启动工作流 ${name}` : `Started workflow ${name} in conversation #${convId}`
}

export function libRunStartedStandalone(
  name: string,
  runId: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const suffix = runId !== undefined ? ` (${runId})` : ''
  return zh(locale) ? `已独立启动工作流 ${name}${suffix}` : `Started standalone workflow ${name}${suffix}`
}

export function libRunsSubtitle(
  count: number,
  runningCount: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  if (zh(locale)) {
    return runningCount > 0 ? `共 ${count} 条运行（${runningCount} 运行中）` : `共 ${count} 条运行记录`
  }
  return runningCount > 0
    ? `${count} run${count === 1 ? '' : 's'} (${runningCount} running)`
    : `${count} run${count === 1 ? '' : 's'}`
}

export function libRunsNoMatch(query: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `未找到匹配 “${query}” 的运行记录` : `No runs matching "${query}"`
}

export function libRunsConvBadge(convId: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `会话 #${convId}` : `Conv #${convId}`
}

export function libSchemaFieldsBadge(count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `${count} 个参数` : `${count} param${count === 1 ? '' : 's'}`
}

export function libRunsResumeFailedStandaloneLabel(
  count: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return zh(locale) ? `恢复独立失败 (${count})` : `Resume failed (${count})`
}

export function formHydrateError(
  reason: 'invalid_json' | 'not_object' | 'unknown_keys' | 'incompatible_value',
  detail: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  switch (reason) {
    case 'invalid_json':
      return zh(locale)
        ? '无法切换到表单：JSON 语法无效，请先修正或清空后切换。'
        : 'Cannot switch to Form: invalid JSON syntax. Fix or clear it first.'
    case 'not_object':
      return zh(locale)
        ? '无法切换到表单：根级 JSON 必须是对象（{ ... }）。'
        : 'Cannot switch to Form: root JSON value must be an object.'
    case 'unknown_keys':
      return zh(locale)
        ? `无法切换到表单：包含 Schema 未定义的字段（${detail ?? ''}），请保留在 JSON 模式或移除后再切换。`
        : `Cannot switch to Form: contains undeclared field(s) (${detail ?? ''}). Keep JSON mode or remove them first.`
    case 'incompatible_value':
      return zh(locale)
        ? `无法切换到表单：字段“${detail ?? ''}”的值类型与表单控件不兼容，请修正或保留在 JSON 模式。`
        : `Cannot switch to Form: value for "${detail ?? ''}" is incompatible with its form control.`
  }
}

export function runDrawerPendingAskItem(
  convId: number,
  title: string | undefined,
  count: number,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  const name = title && title !== '' ? `${title} (#${convId})` : `#${convId}`
  return zh(locale) ? `${name} 有 ${count} 条待审批` : `${name} (${count} pending)`
}

export function libDeletedNotice(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `已删除工作流 ${name}` : `Deleted workflow ${name}`
}

export function libImportSavedNotice(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `已导入工作流 ${name}` : `Imported workflow ${name}`
}

export function libImportEmptyFile(fileName: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `所选文件「${fileName}」内容为空` : `Selected file "${fileName}" is empty`
}

export function libImportTooLarge(fileName: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `所选文件「${fileName}」超过工作流脚本大小上限（512 KiB）`
    : `Selected file "${fileName}" exceeds the 512 KiB workflow script limit`
}

export function libImportReadFailed(
  fileName: string,
  message: string,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return zh(locale) ? `读取文件「${fileName}」失败：${message}` : `Failed to read "${fileName}": ${message}`
}

export function libImportInvalidResponse(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? '工作流保存返回格式无效' : 'Invalid workflow save response payload'
}

export function libDeleteConfirmDesc(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `确定删除已保存的工作流 “${name}” 吗？该操作不可撤销。`
    : `Delete saved workflow "${name}"? This action cannot be undone.`
}

export function libDetailInvalid(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? '工作流详情返回格式无效' : 'Invalid workflow detail payload'
}

export function libListInvalid(locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? '工作流列表返回格式无效' : 'Invalid workflow list payload'
}

export function actionFailedNotice(label: string, message: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale) ? `${label}失败：${message}` : `${label} failed: ${message}`
}

export function abortRunConfirmDesc(name: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string {
  return zh(locale)
    ? `确定要中止正在运行的“${name}”吗？进行中的步骤与子任务将被中断。`
    : `Abort running "${name}"? In-flight steps and child tasks will be stopped.`
}

const NON_RESUMABLE_COPY: Record<WorkflowNonResumableCode, LocalizedText> = {
  workflow_action_uncertain: {
    en: 'Not resumable (in-flight or failed non-idempotent step with uncertain side effects)',
    'zh-CN': '不可续跑（含未确认完成或失败的非幂等步骤，可能已产生外部副作用）',
  },
  journal_read_failed: {
    en: 'Not resumable (workflow journal is missing or unreadable)',
    'zh-CN': '不可续跑（工作流账本缺失或损坏）',
  },
  missing_script_source: {
    en: 'Not resumable (script source was not persisted)',
    'zh-CN': '不可续跑（未持久化脚本源）',
  },
  missing_subagent_spec: {
    en: 'Not resumable (subagent launch spec is missing)',
    'zh-CN': '不可续跑（缺少子代理持久化规格）',
  },
  missing_execution_handle: {
    en: 'Not resumable (child session was not established before stopping)',
    'zh-CN': '不可续跑（停止前尚未建立子会话，请直接重新发起）',
  },
  validation_error: {
    en: 'Not resumable (validation error)',
    'zh-CN': '不可续跑（参数或定义校验失败）',
  },
  syntax_error: {
    en: 'Not resumable (script syntax error)',
    'zh-CN': '不可续跑（脚本存在语法错误）',
  },
  crash_recovery_limit: {
    en: 'Not resumable (crash recovery limit reached)',
    'zh-CN': '不可续跑（连续崩溃恢复已达上限）',
  },
}

export function nonResumableReasonLabel(
  code: WorkflowNonResumableCode,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string {
  return resolveLocalizedText(NON_RESUMABLE_COPY[code], locale)
}

export function buildWorkflowEditRequestLines(
  name: string,
  description: string | undefined,
  locale: HelmxLocale = DEFAULT_HELMX_LOCALE,
): string[] {
  if (zh(locale)) {
    return [
      `请查看并更新已保存的工作流 "${name}"：`,
      ...(description !== undefined ? [`当前描述：${description}`] : []),
      '1. 先调用 builtin:workflow 的 get 动作读取当前源码；',
      '2. 根据我的需求修改并确保 export const meta 为纯字面量；',
      '3. 调用 builtin:workflow 的 save 动作写回。',
    ]
  }
  return [
    `Inspect and update the saved workflow "${name}":`,
    ...(description !== undefined ? [`Current description: ${description}`] : []),
    '1. Read the current source using builtin:workflow action `get`;',
    '2. Apply my requested edits while keeping `export const meta` a pure literal;',
    '3. Save the updated script with builtin:workflow action `save`.',
  ]
}
