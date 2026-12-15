/**
 * Localized UI copy for `builtin:acp` (zero Emoji, strict Quiet Surface prose).
 */
import type { HelmxLocale } from '@helmx/protocol/browser'

type BilingualText = { readonly en: string; readonly 'zh-CN': string }
const loc = (en: string, zh: string): BilingualText => ({ en, 'zh-CN': zh })

export const ACP_TITLE = loc('ACP Agents', 'ACP 代理')
export const ACP_LOADING = loc('Loading ACP agents...', '正在加载 ACP 代理...')
export const ACP_ADD_AGENT = loc('Add Agent', '新建代理')
export const ACP_PARK_IDLE = loc('Park Idle', '回收空闲进程')
export const ACP_SEARCH_PLACEHOLDER = loc('Search agents, commands, nodes...', '搜索代理、命令、节点...')
export const ACP_FILTER_ALL = loc('All', '全部')
export const ACP_FILTER_ENABLED = loc('Enabled', '已启用')
export const ACP_FILTER_DISABLED = loc('Disabled', '已停用')
export const ACP_EMPTY_TITLE = loc('No external ACP agents configured', '尚未配置外部 ACP 代理')
export const ACP_EMPTY_HINT = loc(
  'Pick a quick preset (Claude Code or Codex) or add any ACP CLI, probe available models on a node, and select a model whitelist to enable subagent delegation.',
  '可直接使用 Claude Code / Codex 预设或添加任意 ACP CLI，在目标节点探测可用模型并勾选白名单后，即可通过 subagent 与工作流派工。',
)
export const ACP_FILTER_EMPTY = loc('No agents match the current filter', '没有匹配当前筛选条件的代理')
export const ACP_RESET_FILTERS = loc('Reset filters', '重置筛选')
export const ACP_DRAWER_CREATE_TITLE = loc('New ACP Agent', '新建 ACP 代理')
export const ACP_DRAWER_NOT_FOUND = loc('Agent not found', '未找到对应代理')
export const ACP_PRESETS_LABEL = loc('Quick Presets', '快捷预设')
export const ACP_PRESET_INSTALL_LABEL = loc('Install', '安装命令')
export const ACP_FIELD_ID = loc('Agent ID', '代理 ID')
export const ACP_FIELD_ID_HINT = loc(
  'Lowercase letters, digits, hyphen or underscore. Models are addressed as acp/<id>/<modelId>.',
  '小写字母、数字、连字符或下划线，模型寻址为 acp/<id>/<modelId>。',
)
export const ACP_FIELD_NAME = loc('Display Name', '显示名称')
export const ACP_FIELD_NODE = loc('Default Compute Node', '默认运行节点')
export const ACP_FIELD_CWD = loc('Default Working Directory (Optional)', '默认工作目录（可选）')
export const ACP_FIELD_CWD_PLACEHOLDER = loc('Absolute path on default node, e.g. /srv/repo', '默认节点上的绝对路径，例如 /srv/repo')
export const ACP_FIELD_CWD_HINT = loc(
  'Used when callers omit cwd and target the default node. Explicit cwd always overrides.',
  '调用方省略 cwd 且目标节点为默认节点时生效；显式传入 cwd 始终优先。',
)
export const ACP_FIELD_CWD_REMOTE_EMPTY_HINT = loc(
  'Optional, but leaving this empty on a remote node requires callers from other nodes to pass cwd explicitly.',
  '可留空；远端节点未配置默认目录时，从其他节点派工必须显式传入 cwd。',
)
export const ACP_FIELD_COMMAND = loc('CLI Command', '可执行命令')
export const ACP_FIELD_ARGS = loc('Arguments', '启动参数')
export const ACP_FIELD_APPROVAL_MODE = loc('Tool Approval Mode', '工具审批模式')
export const ACP_APPROVAL_AUTO = loc('Auto', '自动放行')
export const ACP_APPROVAL_ASK = loc('Ask', '逐项审批')
export const ACP_FIELD_APPROVAL_HINT = loc(
  'Interactive questions (elicitation / interaction_*) always prompt via parent AskDoc regardless of mode.',
  '交互提问（elicitation / interaction_*）无论模式为何始终通过父会话 AskDoc 询问用户。',
)
export const ACP_FIELD_IDLE_TIMEOUT = loc('Idle Keep-Alive (s)', '空闲热保活（秒）')
export const ACP_FIELD_MAX_SESSIONS = loc('Max Concurrent Sessions', '最大并发会话数')
export const ACP_FIELD_ENABLED = loc('Enable for subagent dispatch', '启用该代理以供派工')
export const ACP_SECTION_ENV = loc('Environment Variables', '普通环境变量')
export const ACP_ADD_ENV = loc('Add Variable', '添加变量')
export const ACP_SECTION_SECRETS = loc('Secret Environment Variables (Write-Only)', '敏感环境变量（只写不回显）')
export const ACP_SECRETS_HINT = loc(
  'Stored in 0600 credentials.json and redacted via SecretStash. Existing values are never echoed back.',
  '明文仅存于 0600 权限的 credentials.json 并自动全链路脱敏，已保存的值永不回显。',
)
export const ACP_ADD_SECRET = loc('Add Secret', '添加密钥')
export const ACP_STORED_SECRETS_LABEL = loc('Stored keys', '已存储密钥名')
export const ACP_SECTION_MODELS = loc('Model Whitelist & Defaults', '模型白名单与默认配置')
export const ACP_PROBE_BTN = loc('Probe Models', '探测模型')
export const ACP_MANUAL_MODEL_PLACEHOLDER = loc('Add model ID manually...', '手动输入模型 ID...')
export const ACP_ADD_MODEL_BTN = loc('Add', '添加')
export const ACP_NO_MODELS_HINT = loc(
  'Run Probe Models to fetch real models from the target node, then check models to open them for dispatch.',
  '点击「探测模型」拉取目标节点真实可用模型，勾选后方可开放派工。',
)
export const ACP_FIELD_DEFAULT_MODEL = loc('Default Model', '默认模型')
export const ACP_FIELD_DEFAULT_THINKING = loc('Default Thinking Level', '默认思考档位')
export const ACP_THINKING_INHERIT = loc('Model default', '沿用模型默认')
export const ACP_SAVE = loc('Save', '保存')
export const ACP_CREATE = loc('Create', '创建')
export const ACP_CANCEL = loc('Cancel', '取消')
export const ACP_DELETE = loc('Remove', '移除')
export const ACP_CONFIRM_DELETE_TITLE = loc('Remove ACP Agent', '移除 ACP 代理')
export const ACP_CONFIRM_DELETE_DESC = loc(
  'This removes the agent configuration, parks warm idle processes, and deletes its stored secret environment variables.',
  '将删除代理配置、关闭热保活空闲进程，并清除该代理已存储的敏感环境变量。',
)
export const ACP_KV_CONFIGURED = loc('Configured Agents', '已配置代理')
export const ACP_KV_ENABLED = loc('Enabled Agents', '已启用代理')
export const ACP_KV_ACTIVE = loc('Active Executions', '在途执行')
export const ACP_KV_IDLE = loc('Warm Idle Processes', '热保活空闲进程')
export const ACP_SETTINGS_NOTE = loc(
  'External ACP coding agents are opt-in and inject zero prompt tokens when disabled or unconfigured.',
  '外部 ACP 编码代理采用显式启用模式，未配置或全部停用时零进程、零提示词开销。',
)
export const ACP_OPEN_MANAGER = loc('Manage ACP Agents', '管理 ACP 代理')
export const ACP_PROVIDER_DRAWER_TITLE = loc('External ACP Agents', '外部 ACP 代理')
export const ACP_PROVIDER_DRAWER_EMPTY = loc(
  'No external ACP agents enabled yet. Open ACP Agents to configure and probe a CLI.',
  '尚未启用任何外部 ACP 代理。前往 ACP 代理管理页配置并探测 CLI。',
)
export const ACP_PROVIDER_DRAWER_NOTE = loc(
  'ACP agents execute turns with their native coding tools and mount Helmx actions over /api/mcp when supported.',
  'ACP 代理使用自身原生编码工具执行回合，支持时通过 /api/mcp 挂载 Helmx 能力。',
)
export const ACP_CONTEXT_POPOVER_TITLE = loc('ACP Context', 'ACP 上下文')
export const ACP_CONTEXT_CLOSE = loc('Close', '关闭')
export const ACP_CONTEXT_OCCUPANCY_HEADING = loc('Context occupancy', '上下文占用')
export const ACP_CONTEXT_UNREPORTED = loc('Unreported', '未上报')
export const ACP_CONTEXT_SOURCE_NOTE = loc(
  'Reported by upstream ACP usage_update (rolling session context, not a local prompt estimate).',
  '来自上游 ACP usage_update 实时上报（会话级上下文占用，非本地估算）。',
)
export const ACP_CONTEXT_NO_WINDOW_NOTE = loc(
  'Upstream ACP usage_update reported used tokens without a context window size.',
  '上游 ACP usage_update 仅上报已用 token，未提供上下文窗口上限。',
)
export const ACP_CONTEXT_UNREPORTED_NOTE = loc('Upstream ACP has not reported context occupancy yet.', '上游 ACP 尚未上报上下文占用。')
export const ACP_CONTEXT_MCP_MISSING_PILL = loc('MCP unconfigured', 'MCP 未连通')
export const ACP_CONTEXT_USAGE_HEADING = loc('Latest turn usage', '最近回合 Token 用量')
export const ACP_CONTEXT_USAGE_IN = loc('Input', '输入')
export const ACP_CONTEXT_USAGE_CACHE_READ = loc('Cache read', '缓存读取')
export const ACP_CONTEXT_USAGE_OUT = loc('Output', '输出')
export const ACP_CONTEXT_USAGE_THOUGHT = loc('Thought', '思考')
export const ACP_CONTEXT_RUNTIME_HEADING = loc('Runtime & environment', '运行态与环境')
export const ACP_CONTEXT_NODE_LABEL = loc('Node', '节点')
export const ACP_CONTEXT_CWD_LABEL = loc('Working dir', '工作目录')

export const acpContextPillAriaLabel = (opts: {
  displayText: string
  agentName: string
  processStateLabel: string
  mcpStatusLabel?: string
  locale: HelmxLocale
}): string =>
  [
    opts.locale === 'zh-CN' ? `ACP 上下文 ${opts.displayText}` : `ACP context ${opts.displayText}`,
    opts.agentName,
    opts.processStateLabel,
    ...(opts.mcpStatusLabel !== undefined ? [opts.mcpStatusLabel] : []),
  ].join(' · ')

const MCP_STATUS_LABELS: Record<'mounted' | 'unsupported' | 'hub_url_missing', BilingualText> = {
  mounted: loc('MCP mounted', 'MCP 已挂载'),
  unsupported: loc('Native tools only', '仅原生工具'),
  hub_url_missing: loc('Hub URL not configured', '远端未配置 Hub URL'),
}
export const acpMcpStatusLabel = (status: keyof typeof MCP_STATUS_LABELS, locale: HelmxLocale): string =>
  MCP_STATUS_LABELS[status][locale === 'zh-CN' ? 'zh-CN' : 'en']

const PROCESS_STATE_LABELS: Record<'running' | 'awaiting_ask' | 'warm' | 'standby', BilingualText> = {
  running: loc('Running', '运行中'),
  awaiting_ask: loc('Awaiting approval', '等待确认'),
  warm: loc('Warm', '热保活'),
  standby: loc('Standby', '待启动'),
}
export const acpProcessStateLabel = (state: keyof typeof PROCESS_STATE_LABELS, locale: HelmxLocale): string =>
  PROCESS_STATE_LABELS[state][locale === 'zh-CN' ? 'zh-CN' : 'en']

export function acpProviderAgentMeta(nodeId: string, modelCount: number, active: number, idle: number, locale: HelmxLocale): string {
  const isZh = locale === 'zh-CN'
  const modelsText = modelCount > 0 ? (isZh ? `${modelCount} 个模型` : modelCount === 1 ? '1 model' : `${modelCount} models`) : isZh ? '默认模型' : 'default model'
  return [nodeId, modelsText, ...(active > 0 ? [isZh ? `${active} 运行中` : `${active} active`] : idle > 0 ? [isZh ? `${idle} 热保活` : `${idle} warm`] : [])].join(' · ')
}
