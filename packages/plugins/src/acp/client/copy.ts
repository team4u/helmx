/**
 * Localized UI copy for `builtin:acp` (zero Emoji, strict Quiet Surface prose).
 */
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'

export const ACP_TITLE: LocalizedText = { en: 'ACP Agents', 'zh-CN': 'ACP 代理' }
export const ACP_LOADING: LocalizedText = { en: 'Loading ACP agents...', 'zh-CN': '正在加载 ACP 代理...' }
export const ACP_ADD_AGENT: LocalizedText = { en: 'Add Agent', 'zh-CN': '新建代理' }
export const ACP_PARK_IDLE: LocalizedText = { en: 'Park Idle', 'zh-CN': '回收空闲进程' }
export const ACP_SEARCH_PLACEHOLDER: LocalizedText = { en: 'Search agents, commands, nodes...', 'zh-CN': '搜索代理、命令、节点...' }

export const ACP_FILTER_ALL: LocalizedText = { en: 'All', 'zh-CN': '全部' }
export const ACP_FILTER_ENABLED: LocalizedText = { en: 'Enabled', 'zh-CN': '已启用' }
export const ACP_FILTER_DISABLED: LocalizedText = { en: 'Disabled', 'zh-CN': '已停用' }

export const ACP_EMPTY_TITLE: LocalizedText = { en: 'No external ACP agents configured', 'zh-CN': '尚未配置外部 ACP 代理' }
export const ACP_EMPTY_HINT: LocalizedText = {
  en: 'Pick a quick preset (Claude Code or Codex) or add any ACP CLI, probe available models on a node, and select a model whitelist to enable subagent delegation.',
  'zh-CN': '可直接使用 Claude Code / Codex 预设或添加任意 ACP CLI，在目标节点探测可用模型并勾选白名单后，即可通过 subagent 与工作流派工。',
}
export const ACP_FILTER_EMPTY: LocalizedText = { en: 'No agents match the current filter', 'zh-CN': '没有匹配当前筛选条件的代理' }
export const ACP_RESET_FILTERS: LocalizedText = { en: 'Reset filters', 'zh-CN': '重置筛选' }

export const ACP_DRAWER_CREATE_TITLE: LocalizedText = { en: 'New ACP Agent', 'zh-CN': '新建 ACP 代理' }
export const ACP_DRAWER_NOT_FOUND: LocalizedText = { en: 'Agent not found', 'zh-CN': '未找到对应代理' }
export const ACP_PRESETS_LABEL: LocalizedText = { en: 'Quick Presets', 'zh-CN': '快捷预设' }
export const ACP_PRESET_INSTALL_LABEL: LocalizedText = { en: 'Install', 'zh-CN': '安装命令' }

export const ACP_FIELD_ID: LocalizedText = { en: 'Agent ID', 'zh-CN': '代理 ID' }
export const ACP_FIELD_ID_HINT: LocalizedText = {
  en: 'Lowercase letters, digits, hyphen or underscore. Dispatched as agentType: acp:<id>.',
  'zh-CN': '小写字母、数字、连字符或下划线，派工时写为 agentType: acp:<id>。',
}
export const ACP_FIELD_NAME: LocalizedText = { en: 'Display Name', 'zh-CN': '显示名称' }
export const ACP_FIELD_NODE: LocalizedText = { en: 'Default Compute Node', 'zh-CN': '默认运行节点' }
export const ACP_FIELD_CWD: LocalizedText = { en: 'Default Working Directory (Optional)', 'zh-CN': '默认工作目录（可选）' }
export const ACP_FIELD_CWD_PLACEHOLDER: LocalizedText = {
  en: 'Absolute path on default node, e.g. /srv/repo',
  'zh-CN': '默认节点上的绝对路径，例如 /srv/repo',
}
export const ACP_FIELD_CWD_HINT: LocalizedText = {
  en: 'Used when callers omit cwd and target the default node. Explicit cwd always overrides.',
  'zh-CN': '调用方省略 cwd 且目标节点为默认节点时生效；显式传入 cwd 始终优先。',
}
export const ACP_FIELD_CWD_REMOTE_EMPTY_HINT: LocalizedText = {
  en: 'Optional, but leaving this empty on a remote node requires callers from other nodes to pass cwd explicitly.',
  'zh-CN': '可留空；远端节点未配置默认目录时，从其他节点派工必须显式传入 cwd。',
}
export const ACP_FIELD_COMMAND: LocalizedText = { en: 'CLI Command', 'zh-CN': '可执行命令' }
export const ACP_FIELD_ARGS: LocalizedText = { en: 'Arguments', 'zh-CN': '启动参数' }
export const ACP_FIELD_APPROVAL_MODE: LocalizedText = { en: 'Tool Approval Mode', 'zh-CN': '工具审批模式' }
export const ACP_APPROVAL_AUTO: LocalizedText = { en: 'Auto', 'zh-CN': '自动放行' }
export const ACP_APPROVAL_ASK: LocalizedText = { en: 'Ask', 'zh-CN': '逐项审批' }
export const ACP_FIELD_APPROVAL_HINT: LocalizedText = {
  en: 'Interactive questions (elicitation / interaction_*) always prompt via parent AskDoc regardless of mode.',
  'zh-CN': '交互提问（elicitation / interaction_*）无论模式为何始终通过父会话 AskDoc 询问用户。',
}
export const ACP_FIELD_IDLE_TIMEOUT: LocalizedText = { en: 'Idle Keep-Alive (s)', 'zh-CN': '空闲热保活（秒）' }
export const ACP_FIELD_MAX_SESSIONS: LocalizedText = { en: 'Max Concurrent Sessions', 'zh-CN': '最大并发会话数' }
export const ACP_FIELD_ENABLED: LocalizedText = { en: 'Enable for subagent dispatch', 'zh-CN': '启用该代理以供派工' }

export const ACP_SECTION_ENV: LocalizedText = { en: 'Environment Variables', 'zh-CN': '普通环境变量' }
export const ACP_ADD_ENV: LocalizedText = { en: 'Add Variable', 'zh-CN': '添加变量' }
export const ACP_SECTION_SECRETS: LocalizedText = { en: 'Secret Environment Variables (Write-Only)', 'zh-CN': '敏感环境变量（只写不回显）' }
export const ACP_SECRETS_HINT: LocalizedText = {
  en: 'Stored in 0600 credentials.json and redacted via SecretStash. Existing values are never echoed back.',
  'zh-CN': '明文仅存于 0600 权限的 credentials.json 并自动全链路脱敏，已保存的值永不回显。',
}
export const ACP_ADD_SECRET: LocalizedText = { en: 'Add Secret', 'zh-CN': '添加密钥' }
export const ACP_STORED_SECRETS_LABEL: LocalizedText = { en: 'Stored keys', 'zh-CN': '已存储密钥名' }

export const ACP_SECTION_MODELS: LocalizedText = { en: 'Model Whitelist & Defaults', 'zh-CN': '模型白名单与默认配置' }
export const ACP_PROBE_BTN: LocalizedText = { en: 'Probe Models', 'zh-CN': '探测模型' }
export const ACP_MANUAL_MODEL_PLACEHOLDER: LocalizedText = { en: 'Add model ID manually...', 'zh-CN': '手动输入模型 ID...' }
export const ACP_ADD_MODEL_BTN: LocalizedText = { en: 'Add', 'zh-CN': '添加' }
export const ACP_NO_MODELS_HINT: LocalizedText = {
  en: 'Run Probe Models to fetch real models from the target node, then check models to open them for dispatch.',
  'zh-CN': '点击「探测模型」拉取目标节点真实可用模型，勾选后方可开放派工。',
}
export const ACP_FIELD_DEFAULT_MODEL: LocalizedText = { en: 'Default Model', 'zh-CN': '默认模型' }
export const ACP_FIELD_DEFAULT_THINKING: LocalizedText = { en: 'Default Thinking Level', 'zh-CN': '默认思考档位' }
export const ACP_THINKING_INHERIT: LocalizedText = { en: 'Model default', 'zh-CN': '沿用模型默认' }

export const ACP_SAVE: LocalizedText = { en: 'Save', 'zh-CN': '保存' }
export const ACP_CREATE: LocalizedText = { en: 'Create', 'zh-CN': '创建' }
export const ACP_CANCEL: LocalizedText = { en: 'Cancel', 'zh-CN': '取消' }
export const ACP_DELETE: LocalizedText = { en: 'Remove', 'zh-CN': '移除' }
export const ACP_CONFIRM_DELETE_TITLE: LocalizedText = { en: 'Remove ACP Agent', 'zh-CN': '移除 ACP 代理' }
export const ACP_CONFIRM_DELETE_DESC: LocalizedText = {
  en: 'This removes the agent configuration, parks warm idle processes, and deletes its stored secret environment variables.',
  'zh-CN': '将删除代理配置、关闭热保活空闲进程，并清除该代理已存储的敏感环境变量。',
}

export const ACP_KV_CONFIGURED: LocalizedText = { en: 'Configured Agents', 'zh-CN': '已配置代理' }
export const ACP_KV_ENABLED: LocalizedText = { en: 'Enabled Agents', 'zh-CN': '已启用代理' }
export const ACP_KV_ACTIVE: LocalizedText = { en: 'Active Executions', 'zh-CN': '在途执行' }
export const ACP_KV_IDLE: LocalizedText = { en: 'Warm Idle Processes', 'zh-CN': '热保活空闲进程' }
export const ACP_SETTINGS_NOTE: LocalizedText = {
  en: 'External ACP coding agents are opt-in and inject zero prompt tokens when disabled or unconfigured.',
  'zh-CN': '外部 ACP 编码代理采用显式启用模式，未配置或全部停用时零进程、零提示词开销。',
}
export const ACP_OPEN_MANAGER: LocalizedText = { en: 'Manage ACP Agents', 'zh-CN': '管理 ACP 代理' }

export const ACP_EXEC_DRAWER_DEFAULT_TITLE: LocalizedText = { en: 'ACP Execution Trajectory', 'zh-CN': 'ACP 执行轨迹' }
export const ACP_EXEC_DRAWER_LOADING: LocalizedText = { en: 'Loading execution trajectory...', 'zh-CN': '正在加载执行轨迹...' }
export const ACP_EXEC_DRAWER_ERROR: LocalizedText = { en: 'Failed to load execution trajectory', 'zh-CN': '加载执行轨迹失败' }
export const ACP_EXEC_DRAWER_ERROR_TITLE: LocalizedText = { en: 'Execution Error', 'zh-CN': '执行异常' }
export const ACP_EXEC_DRAWER_REFRESH: LocalizedText = { en: 'Refresh', 'zh-CN': '刷新' }
export const ACP_EXEC_DRAWER_KV_RUNTIME: LocalizedText = { en: 'Runtime', 'zh-CN': '运行时' }
export const ACP_EXEC_DRAWER_KV_EXECUTION: LocalizedText = { en: 'Execution ID', 'zh-CN': '执行 ID' }
export const ACP_EXEC_DRAWER_KV_NODE: LocalizedText = { en: 'Node', 'zh-CN': '节点' }
export const ACP_EXEC_DRAWER_KV_CWD: LocalizedText = { en: 'Working Dir', 'zh-CN': '工作目录' }
export const ACP_EXEC_DRAWER_KV_MODEL: LocalizedText = { en: 'Model', 'zh-CN': '模型' }
export const ACP_EXEC_DRAWER_KV_MCP: LocalizedText = { en: 'MCP', 'zh-CN': 'MCP 状态' }
export const ACP_EXEC_DRAWER_KV_USAGE: LocalizedText = { en: 'Usage', 'zh-CN': '用量' }
export const ACP_EXEC_DRAWER_KV_UPDATED: LocalizedText = { en: 'Updated', 'zh-CN': '更新时间' }
export const ACP_EXEC_DRAWER_TOOLS_TITLE: LocalizedText = { en: 'Tool Calls', 'zh-CN': '工具调用' }
export const ACP_EXEC_DRAWER_TOOLS_EMPTY: LocalizedText = { en: 'No tool calls recorded', 'zh-CN': '暂无工具调用记录' }
export const ACP_EXEC_DRAWER_TOOL_INPUT: LocalizedText = { en: 'Input', 'zh-CN': '入参' }
export const ACP_EXEC_DRAWER_TOOL_OUTPUT: LocalizedText = { en: 'Output', 'zh-CN': '输出' }
export const ACP_EXEC_DRAWER_THOUGHT_TITLE: LocalizedText = { en: 'Thought Summary', 'zh-CN': '思考摘要' }
export const ACP_EXEC_DRAWER_OUTPUT_TITLE: LocalizedText = { en: 'Output Preview', 'zh-CN': '输出预览' }
export const ACP_EXEC_DRAWER_OUTPUT_EMPTY: LocalizedText = { en: 'No output recorded yet', 'zh-CN': '暂无输出预览' }

export const ACP_BADGE_LABEL = 'ACP'
export const ACP_TRAY_REGION_ARIA: LocalizedText = { en: 'Active ACP turn', 'zh-CN': '运行中的 ACP 回合' }
export const ACP_TRAY_OPEN_DRAWER_HINT: LocalizedText = { en: 'Inspect live ACP execution details', 'zh-CN': '点击查看 ACP 实时执行轨迹' }
export const ACP_TRAY_WORKING_FALLBACK: LocalizedText = { en: 'Running external agent...', 'zh-CN': '外部代理执行中...' }
export const ACP_TRAY_AWAITING_APPROVAL: LocalizedText = { en: 'Awaiting approval', 'zh-CN': '等待审批确认' }

export const ACP_PROVIDER_DRAWER_TITLE: LocalizedText = { en: 'External ACP Agents', 'zh-CN': '外部 ACP 代理' }
export const ACP_PROVIDER_DRAWER_EMPTY: LocalizedText = {
  en: 'No external ACP agents enabled yet. Open ACP Agents to configure and probe a CLI.',
  'zh-CN': '尚未启用任何外部 ACP 代理。前往 ACP 代理管理页配置并探测 CLI。',
}
export const ACP_PROVIDER_DRAWER_NOTE: LocalizedText = {
  en: 'ACP agents execute turns with their native coding tools and mount Helmx actions over /api/mcp when supported.',
  'zh-CN': 'ACP 代理使用自身原生编码工具执行回合，支持时通过 /api/mcp 挂载 Helmx 能力。',
}

export const ACP_CONTEXT_POPOVER_TITLE: LocalizedText = { en: 'ACP Context', 'zh-CN': 'ACP 上下文' }
export const ACP_CONTEXT_CLOSE: LocalizedText = { en: 'Close', 'zh-CN': '关闭' }
export const ACP_CONTEXT_OCCUPANCY_HEADING: LocalizedText = { en: 'Context occupancy', 'zh-CN': '上下文占用' }
export const ACP_CONTEXT_UNREPORTED: LocalizedText = { en: 'Unreported', 'zh-CN': '未上报' }
export const ACP_CONTEXT_SOURCE_NOTE: LocalizedText = {
  en: 'Reported by upstream ACP usage_update (rolling session context, not a local prompt estimate).',
  'zh-CN': '来自上游 ACP usage_update 实时上报（会话级上下文占用，非本地估算）。',
}
export const ACP_CONTEXT_NO_WINDOW_NOTE: LocalizedText = {
  en: 'Upstream ACP usage_update reported used tokens without a context window size.',
  'zh-CN': '上游 ACP usage_update 仅上报已用 token，未提供上下文窗口上限。',
}
export const ACP_CONTEXT_UNREPORTED_NOTE: LocalizedText = {
  en: 'Upstream ACP has not reported context occupancy yet.',
  'zh-CN': '上游 ACP 尚未上报上下文占用。',
}
export const ACP_CONTEXT_MCP_MISSING_PILL: LocalizedText = { en: 'MCP unconfigured', 'zh-CN': 'MCP 未连通' }
export const ACP_CONTEXT_USAGE_HEADING: LocalizedText = { en: 'Latest turn usage', 'zh-CN': '最近回合 Token 用量' }
export const ACP_CONTEXT_USAGE_IN: LocalizedText = { en: 'Input', 'zh-CN': '输入' }
export const ACP_CONTEXT_USAGE_CACHE_READ: LocalizedText = { en: 'Cache read', 'zh-CN': '缓存读取' }
export const ACP_CONTEXT_USAGE_OUT: LocalizedText = { en: 'Output', 'zh-CN': '输出' }
export const ACP_CONTEXT_USAGE_THOUGHT: LocalizedText = { en: 'Thought', 'zh-CN': '思考' }
export const ACP_CONTEXT_RUNTIME_HEADING: LocalizedText = { en: 'Runtime & environment', 'zh-CN': '运行态与环境' }
export const ACP_CONTEXT_NODE_LABEL: LocalizedText = { en: 'Node', 'zh-CN': '节点' }
export const ACP_CONTEXT_CWD_LABEL: LocalizedText = { en: 'Working dir', 'zh-CN': '工作目录' }
export const ACP_CONTEXT_INSPECT_TURN: LocalizedText = { en: 'Inspect execution trajectory', 'zh-CN': '查看执行轨迹' }

export function acpContextPillAriaLabel(opts: {
  displayText: string
  agentName: string
  processStateLabel: string
  mcpStatusLabel?: string
  locale: HelmxLocale
}): string {
  const parts = [
    opts.locale === 'zh-CN' ? `ACP 上下文 ${opts.displayText}` : `ACP context ${opts.displayText}`,
    opts.agentName,
    opts.processStateLabel,
    ...(opts.mcpStatusLabel !== undefined ? [opts.mcpStatusLabel] : []),
  ]
  return parts.join(' · ')
}

export function acpMcpStatusLabel(status: 'mounted' | 'unsupported' | 'hub_url_missing', locale: HelmxLocale): string {
  const isZh = locale === 'zh-CN'
  switch (status) {
    case 'mounted':
      return isZh ? 'MCP 已挂载' : 'MCP mounted'
    case 'unsupported':
      return isZh ? '仅原生工具' : 'Native tools only'
    case 'hub_url_missing':
      return isZh ? '远端未配置 Hub URL' : 'Hub URL not configured'
  }
}

export function acpProcessStateLabel(
  state: 'running' | 'awaiting_ask' | 'warm' | 'standby',
  locale: HelmxLocale,
): string {
  const isZh = locale === 'zh-CN'
  switch (state) {
    case 'running':
      return isZh ? '运行中' : 'Running'
    case 'awaiting_ask':
      return isZh ? '等待确认' : 'Awaiting approval'
    case 'warm':
      return isZh ? '热保活' : 'Warm'
    case 'standby':
      return isZh ? '待启动' : 'Standby'
  }
}

export function acpTrayStepsLabel(completedCount: number, locale: HelmxLocale): string {
  if (locale === 'zh-CN') return `${completedCount} 步`
  return completedCount === 1 ? '1 step' : `${completedCount} steps`
}

export function acpTurnTraceTriggerLabel(toolCallCount: number, locale: HelmxLocale): string {
  if (toolCallCount <= 0) {
    return locale === 'zh-CN' ? 'ACP · 执行轨迹' : 'ACP · Trace'
  }
  return locale === 'zh-CN'
    ? `ACP · ${toolCallCount} 次工具调用`
    : toolCallCount === 1
      ? 'ACP · 1 tool call'
      : `ACP · ${toolCallCount} tool calls`
}

export function acpProviderAgentMeta(
  nodeId: string,
  modelCount: number,
  active: number,
  idle: number,
  locale: HelmxLocale,
): string {
  const isZh = locale === 'zh-CN'
  const modelsText = modelCount > 0
    ? (isZh ? `${modelCount} 个模型` : modelCount === 1 ? '1 model' : `${modelCount} models`)
    : (isZh ? '默认模型' : 'default model')
  const parts = [nodeId, modelsText]
  if (active > 0) parts.push(isZh ? `${active} 运行中` : `${active} active`)
  else if (idle > 0) parts.push(isZh ? `${idle} 热保活` : `${idle} warm`)
  return parts.join(' · ')
}

export function acpInspectExecutionTitle(target: string, locale: HelmxLocale): string {
  return locale === 'zh-CN' ? `查看 ACP 执行轨迹：${target}` : `Inspect ACP trajectory: ${target}`
}

export function acpExecutionStatusLabel(status: string, locale: HelmxLocale): string {
  const isZh = locale === 'zh-CN'
  switch (status) {
    case 'running':
    case 'working':
      return isZh ? '运行中' : 'Running'
    case 'awaiting_ask':
    case 'blocked':
      return isZh ? '等待确认' : 'Awaiting approval'
    case 'idle':
      return isZh ? '热保活空闲' : 'Warm idle'
    case 'completed':
    case 'done':
      return isZh ? '已完成' : 'Completed'
    case 'failed':
    case 'error':
      return isZh ? '失败' : 'Failed'
    case 'aborted':
      return isZh ? '已中止' : 'Aborted'
    default:
      return status
  }
}

export function acpToolStatusLabel(status: string | undefined, locale: HelmxLocale): string {
  const isZh = locale === 'zh-CN'
  const norm = status?.trim().toLowerCase() ?? ''
  if (norm === '' || norm === 'pending') return isZh ? '等待中' : 'Pending'
  if (norm === 'running' || norm === 'in_progress' || norm === 'working') return isZh ? '执行中' : 'Running'
  if (norm === 'completed' || norm === 'done' || norm === 'ok') return isZh ? '已完成' : 'Done'
  if (norm === 'failed' || norm === 'error') return isZh ? '失败' : 'Failed'
  if (norm === 'aborted' || norm === 'cancelled' || norm === 'canceled') return isZh ? '已中止' : 'Aborted'
  if (norm.startsWith('approved')) return isZh ? '已放行' : 'Approved'
  return status ?? (isZh ? '未知' : 'Unknown')
}
