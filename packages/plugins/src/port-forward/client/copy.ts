/**
 * Display copy for `builtin:port-forward` UI surfaces (Fast Refresh friendly; zero Emoji).
 */
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { DraftValidationErrorCode, PortForwardViewStatusKind } from './models.ts'

export const PF_COPY = {
  screenTitle: { en: 'Port Forwarding', 'zh-CN': '端口映射' },
  loading: { en: 'Loading port-forward rules…', 'zh-CN': '端口映射规则读取中...' },
  searchPlaceholder: { en: 'Search name, node, listen or target endpoint…', 'zh-CN': '搜索名称、节点、监听或目标地址...' },
  filterAll: { en: 'All', 'zh-CN': '全部' },
  filterActive: { en: 'Listening', 'zh-CN': '监听中' },
  filterStopped: { en: 'Stopped', 'zh-CN': '已停止' },
  filterError: { en: 'Error', 'zh-CN': '异常' },
  newMapping: { en: 'New mapping', 'zh-CN': '新建映射' },
  moreActions: { en: 'More actions', 'zh-CN': '更多操作' },
  disconnectAll: { en: 'Pause & disconnect all', 'zh-CN': '断开活动连接' },
  stopAll: { en: 'Stop all', 'zh-CN': '全部停止' },
  clearNodeFilter: { en: 'Show all nodes', 'zh-CN': '显示全部节点' },
  resetFilters: { en: 'Reset filters', 'zh-CN': '重置筛选' },
  kvTotalRules: { en: 'Total rules', 'zh-CN': '规则总数' },
  kvListening: { en: 'Listening', 'zh-CN': '监听中' },
  kvActiveConns: { en: 'Active connections', 'zh-CN': '当前连接数' },
  kvStatus: { en: 'Runtime status', 'zh-CN': '运行状态' },
  kvConnections: { en: 'Connections (active / total)', 'zh-CN': '连接数（活跃 / 累计）' },
  kvLastError: { en: 'Last error', 'zh-CN': '最近错误' },
  emptyTitle: { en: 'No port-forward rules yet', 'zh-CN': '暂无端口映射规则' },
  emptyHint: { en: 'Use "New mapping" in the top right to forward a Hub port to a compute node service.', 'zh-CN': '点击右上角「新建映射」，将 Hub 本机端口转发至计算节点服务。' },
  filterEmpty: { en: 'No rules match the current search or filter criteria.', 'zh-CN': '没有符合当前搜索或筛选条件的规则。' },
  colStatus: { en: 'Status', 'zh-CN': '状态' },
  nodeOffline: { en: 'Offline', 'zh-CN': '离线' },
  nodeUnknown: { en: 'Unknown', 'zh-CN': '未知' },
  nodesLoading: { en: 'Loading nodes…', 'zh-CN': '节点列表加载中...' },
  nodeSelectPlaceholder: { en: 'Select a node', 'zh-CN': '选择计算节点' },
  edit: { en: 'Edit', 'zh-CN': '编辑' },
  start: { en: 'Start', 'zh-CN': '启动' },
  stop: { en: 'Stop', 'zh-CN': '停止' },
  delete: { en: 'Delete', 'zh-CN': '删除' },
  cancel: { en: 'Cancel', 'zh-CN': '取消' },
  save: { en: 'Save', 'zh-CN': '保存' },
  create: { en: 'Create', 'zh-CN': '创建' },
  toggleEnable: { en: 'Toggle port-forward rule', 'zh-CN': '启停端口映射规则' },
  drawerCreateTitle: { en: 'New port-forward rule', 'zh-CN': '新建端口映射' },
  drawerEditTitle: { en: 'Edit port-forward rule', 'zh-CN': '编辑端口映射' },
  drawerNotFoundTitle: { en: 'Rule not found', 'zh-CN': '规则不存在' },
  drawerNotFoundBody: { en: 'This port-forward rule may have been deleted or has not finished loading.', 'zh-CN': '该端口映射规则可能已被删除，或尚未加载完成。' },
  fieldName: { en: 'Rule name', 'zh-CN': '规则名称' },
  fieldNamePlaceholder: { en: 'Optional (auto-generated if blank)', 'zh-CN': '可选（留空时自动生成）' },
  fieldNode: { en: 'Target node', 'zh-CN': '目标计算节点' },
  fieldNodeHint: { en: 'EnvFabric dials target host:port from this node perspective.', 'zh-CN': '目标主机与端口将在该计算节点的网络视角下解析和连接。' },
  fieldListenHost: { en: 'Hub listen host', 'zh-CN': 'Hub 监听地址' },
  fieldListenHostHint: { en: 'Defaults to 127.0.0.1 (loopback only).', 'zh-CN': '默认 127.0.0.1（仅允许本机访问）。' },
  fieldListenPort: { en: 'Hub listen port', 'zh-CN': 'Hub 监听端口' },
  fieldTargetHost: { en: 'Node target host', 'zh-CN': '节点目标地址' },
  fieldTargetHostHint: { en: 'Defaults to 127.0.0.1 on the destination node.', 'zh-CN': '默认连接目标节点的 127.0.0.1。' },
  fieldTargetPort: { en: 'Node target port', 'zh-CN': '节点目标端口' },
  fieldEnabled: { en: 'Enable and auto-start', 'zh-CN': '启用并随 Hub 自动拉起' },
  publicBindWarnTitle: { en: 'Non-loopback bind exposes target service', 'zh-CN': '非回环监听会对外暴露目标服务' },
  publicBindWarnBody: { en: 'Binding 0.0.0.0, ::, or a non-loopback address exposes the remote service to reachable networks without adding authentication.', 'zh-CN': '监听 0.0.0.0、:: 或其他非回环地址会把目标节点服务直接暴露到相应网络，隧道本身不提供应用层认证。' },
  publicBindBlockedHint: { en: 'Non-loopback bind is currently disabled in plugin settings (allowPublicBind = false). Enable it in Plugin Center before saving.', 'zh-CN': '当前插件配置已禁止非回环监听（allowPublicBind = false），请先前往插件中心开启后再保存。' },
  confirmDeleteTitle: { en: 'Delete port-forward rule', 'zh-CN': '确认删除端口映射' },
  confirmPauseTitle: { en: 'Disconnect active tunnels', 'zh-CN': '确认断开全部活动隧道' },
  confirmPauseBody: { en: 'This closes all active Hub listeners and forwarded TCP connections in memory while keeping persisted enabled flags so rules recover on reload/restart.', 'zh-CN': '此操作会在内存中关闭全部 Hub 监听并断开活动转发连接，同时保留规则的持久化启用状态，便于热重载或重启后自动恢复。' },
  confirmStopAllTitle: { en: 'Stop all port-forward rules', 'zh-CN': '确认停止全部端口映射' },
  confirmStopAllBody: { en: 'This stops all listeners, disconnects active tunnels, and persists every rule as disabled.', 'zh-CN': '此操作将停止全部监听、断开当前隧道，并将所有规则持久化设为停用。' },
  nodeSlotEmpty: { en: 'No port-forward rules target this node yet.', 'zh-CN': '当前尚无指向该节点的端口映射规则。' },
  nodeSlotManage: { en: 'Manage all', 'zh-CN': '管理全部' },
  settingsNote: { en: 'Manage Hub-to-node TCP forwarding rules in the Port Forwarding view or via helmx port-forward CLI commands.', 'zh-CN': '可在端口映射主视图或通过 helmx port-forward CLI 管理 Hub 到计算节点的 TCP 端口映射规则。' },
  settingsAllowPublic: { en: 'Non-loopback bind policy', 'zh-CN': '非回环绑定策略' },
  settingsAllowed: { en: 'Allowed', 'zh-CN': '已允许' },
  settingsDenied: { en: 'Loopback only', 'zh-CN': '仅限回环' },
  openManager: { en: 'Open port forwarding', 'zh-CN': '打开端口映射' },
} as const satisfies Record<string, LocalizedText>

const STATUS_LABELS: Record<PortForwardViewStatusKind, LocalizedText> = {
  active_traffic: { en: 'Forwarding', 'zh-CN': '转发中' },
  listening: { en: 'Listening', 'zh-CN': '监听中' },
  waiting_node: { en: 'Port held · node offline', 'zh-CN': '已占端口 · 节点离线' },
  error: { en: 'Error', 'zh-CN': '异常' },
  stopped: { en: 'Stopped', 'zh-CN': '已停止' },
}

const VALIDATION_ERRORS: Record<DraftValidationErrorCode, LocalizedText> = {
  node_required: { en: 'Target node is required.', 'zh-CN': '请选择目标计算节点。' },
  listen_host_invalid: { en: 'Listen host must be a valid IP or hostname (no port suffix or whitespace).', 'zh-CN': '监听地址格式非法（不能含空格或 :端口 后缀）。' },
  listen_port_invalid: { en: 'Listen port must be an integer between 1 and 65535 (excluding reserved Hub ports).', 'zh-CN': '监听端口必须是 1-65535 的整数（不可占用 Hub 保留端口）。' },
  target_host_invalid: { en: 'Target host must be a valid IP or hostname (no port suffix or whitespace).', 'zh-CN': '目标地址格式非法（不能含空格或 :端口 后缀）。' },
  target_port_invalid: { en: 'Target port must be an integer between 1 and 65535.', 'zh-CN': '目标端口必须是 1-65535 的整数。' },
  public_bind_disabled: PF_COPY.publicBindBlockedHint,
}

export type PfRuleNoticeKind = 'created' | 'updated' | 'deleted' | 'started' | 'stopped'
const RULE_NOTICE_VERBS: Record<PfRuleNoticeKind, [en: string, zh: string]> = {
  created: ['Created', '已创建'], updated: ['Updated', '已更新'], deleted: ['Deleted', '已删除'],
  started: ['Started', '已启动'], stopped: ['Stopped', '已停止'],
}

export const pfStatusLabel = (kind: PortForwardViewStatusKind, locale: HelmxLocale): string => resolveLocalizedText(STATUS_LABELS[kind], locale)
export const pfValidationErrorMessage = (code: DraftValidationErrorCode, locale: HelmxLocale): string => resolveLocalizedText(VALIDATION_ERRORS[code], locale)
export const pfActiveConnsPill = (count: number, locale: HelmxLocale): string => resolveLocalizedText({ en: `${count} active`, 'zh-CN': `${count} 活跃连接` }, locale)
export const pfCardConnectionsLabel = (active: number, total: number, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `${active} active · ${total} total`, 'zh-CN': `${active} 活跃 · 累计 ${total}` }, locale)
export const pfActionFailed = (err: unknown, locale: HelmxLocale): string => {
  const detail = err instanceof Error ? err.message : String(err)
  return resolveLocalizedText({ en: `Operation failed: ${detail}`, 'zh-CN': `操作失败：${detail}` }, locale)
}
export const pfConfirmDeleteBody = (name: string, endpoint: string, locale: HelmxLocale): string =>
  resolveLocalizedText({
    en: `Delete rule "${name}" (${endpoint})? Any active listener and tunnels will close immediately.`,
    'zh-CN': `确定删除规则「${name}」（${endpoint}）吗？监听器和活动隧道将立即关闭且无法恢复。`,
  }, locale)
export const pfNodeFilterLabel = (nodeId: string, locale: HelmxLocale): string => resolveLocalizedText({ en: `Node: ${nodeId}`, 'zh-CN': `节点：${nodeId}` }, locale)
export const pfRuleNotice = (kind: PfRuleNoticeKind, name: string, locale: HelmxLocale): string => {
  const [en, zh] = RULE_NOTICE_VERBS[kind]
  return resolveLocalizedText({ en: `${en} mapping "${name}"`, 'zh-CN': `${zh}映射「${name}」` }, locale)
}
export const pfStoppedAllNotice = (count: number, locale: HelmxLocale): string =>
  resolveLocalizedText({ en: `Stopped ${count} port-forward rule(s)`, 'zh-CN': `已停止 ${count} 条端口映射规则` }, locale)
export const pfPausedRuntimeNotice = (stoppedListeners: number, closedConnections: number, locale: HelmxLocale): string =>
  resolveLocalizedText({
    en: `Paused ${stoppedListeners} listener(s) and closed ${closedConnections} connection(s); enabled flags preserved`,
    'zh-CN': `已临时关闭 ${stoppedListeners} 个监听并断开 ${closedConnections} 条连接，启用状态已保留`,
  }, locale)
