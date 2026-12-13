/**
 * Node center display copy (NodeCenter / NodeCard / NodeDetailDrawer plus the
 * node-center-model pure helpers). Owner: the models-nodes partition. Chinese
 * copy is backfilled verbatim from the en/zh translation baseline (b4a611a65);
 * interpolation uses `{param}`. SDK component defaults (CopyButton) are
 * localized by the host locale port and never duplicated here.
 */
import type { MessageTable } from '../messages.js'

export const nodesMessages = {
  // Center chrome
  'nodes.title': { en: 'Compute Nodes Center', 'zh-CN': '计算节点中心' },
  'nodes.connect': { en: 'Connect node', 'zh-CN': '接入节点' },
  'nodes.connectTitle': {
    en: 'Connect new distributed compute nodes',
    'zh-CN': '接入新的分布式计算节点',
  },
  'nodes.searchPlaceholder': {
    en: 'Search node ID, name, platform, version or OS…',
    'zh-CN': '搜索节点 ID、名称、平台架构、版本或操作系统…',
  },
  'nodes.searchAria': { en: 'Search compute nodes', 'zh-CN': '搜索计算节点' },
  'nodes.searchClear': { en: 'Clear search', 'zh-CN': '清空搜索' },
  'nodes.filterAria': { en: 'Filter by compute node category', 'zh-CN': '计算节点分类筛选' },
  'nodes.local': { en: 'Local', 'zh-CN': '本机' },
  'nodes.remote': { en: 'Remote', 'zh-CN': '远端' },
  'nodes.emptyTitle': { en: 'No matching compute nodes', 'zh-CN': '未找到匹配的计算节点' },
  'nodes.emptyHint': {
    en: 'Try adjusting the search keywords or switching category tabs.',
    'zh-CN': '请尝试调整搜索关键字或切换分类标签。',
  },
  'nodes.resetFilters': { en: 'Reset filters', 'zh-CN': '重置筛选条件' },

  // Node card
  'nodes.localTitle': { en: 'Microkernel local node', 'zh-CN': '微内核本机节点' },
  'nodes.versionTitle': { en: 'Version {version}', 'zh-CN': '版本 {version}' },
  'nodes.platformTitle': { en: 'Platform and architecture', 'zh-CN': '平台与架构' },
  'nodes.hostnameTitle': { en: 'Hostname: {hostname}', 'zh-CN': '主机名: {hostname}' },
  'nodes.uptimeTitle': { en: 'Uptime: {uptime}', 'zh-CN': '运行时长: {uptime}' },
  'nodes.cardToolTitle': { en: 'Tool: {tool}', 'zh-CN': '工具能力: {tool}' },
  'nodes.moreTools': { en: '{count} more tools', 'zh-CN': '另有 {count} 项工具能力' },

  // Display-name fallbacks (getNodeDisplayName)
  'nodes.displayName.localKernel': { en: 'Local kernel', 'zh-CN': '本机内核' },
  'nodes.displayName.unknown': { en: 'Unknown node', 'zh-CN': '未知节点' },

  // Detail drawer chrome
  'nodes.drawer.newTitle': { en: 'Connect a new compute node', 'zh-CN': '接入新计算节点' },
  'nodes.drawer.titleFallback': { en: 'Node details', 'zh-CN': '节点详情' },
  'nodes.drawer.invalidNodeId': { en: 'Enter a valid node ID', 'zh-CN': '请指定有效的节点 ID' },
  'nodes.drawer.noSelection': { en: 'No node selected', 'zh-CN': '未选择节点' },
  'nodes.drawer.delete': { en: 'Delete node', 'zh-CN': '删除节点' },
  'nodes.drawer.deleting': { en: 'Deleting…', 'zh-CN': '删除中…' },
  'nodes.drawer.deleteConfirm.title': { en: 'Delete compute node', 'zh-CN': '删除计算节点' },
  'nodes.drawer.deleteConfirm.body': {
    en: 'Delete remote node "{name}" ({id})? Its access token will be revoked and any active connection will be disconnected immediately.',
    'zh-CN': '确认删除远端节点「{name}」({id})？其接入令牌将立即失效并断开当前连接。',
  },
  'nodes.drawer.deleteConfirm.confirm': { en: 'Delete node', 'zh-CN': '确认删除' },

  // System overview section
  'nodes.drawer.overview': { en: 'System overview', 'zh-CN': '系统概览' },
  'nodes.drawer.os': { en: 'Operating system', 'zh-CN': '操作系统' },
  'nodes.drawer.arch': { en: 'CPU architecture', 'zh-CN': 'CPU 架构' },
  'nodes.drawer.version': { en: 'Node version', 'zh-CN': 'Node 版本' },
  'nodes.drawer.hostname': { en: 'Hostname', 'zh-CN': '主机名' },
  'nodes.drawer.cwd': { en: 'Working directory', 'zh-CN': '工作目录' },
  'nodes.drawer.channel': { en: 'Connection channel', 'zh-CN': '连接通道' },
  'nodes.drawer.localIpc': { en: 'Local IPC / socket', 'zh-CN': '本地 IPC / Socket' },
  'nodes.drawer.uptime': { en: 'Uptime', 'zh-CN': '运行时长' },

  // Health check section
  'nodes.drawer.healthSection': {
    en: 'Health check and resource load',
    'zh-CN': '健康体检与资源负载',
  },
  'nodes.drawer.checking': { en: 'Checking…', 'zh-CN': '体检中…' },
  'nodes.drawer.healthAction': { en: 'Health check', 'zh-CN': '健康体检' },
  'nodes.drawer.cpuUsage': { en: 'CPU usage', 'zh-CN': 'CPU 占用' },
  'nodes.drawer.systemLoad': { en: 'System load', 'zh-CN': '系统负载' },
  'nodes.drawer.memUsage': { en: 'Memory usage', 'zh-CN': '内存使用' },
  'nodes.drawer.diskSpace': { en: 'Disk space', 'zh-CN': '磁盘空间' },
  'nodes.drawer.updateAvailable': {
    en: 'Update available: v{version}',
    'zh-CN': '存在可用更新：v{version}',
  },
  'nodes.drawer.upToDate': {
    en: 'Node kernel healthy and up to date',
    'zh-CN': '节点内核运行正常，版本已处于最新状态',
  },
  'nodes.drawer.autoUpgrade.upgradingTitle': {
    en: 'Auto-upgrading to v{version}',
    'zh-CN': '正在自动升级至 v{version}',
  },
  'nodes.drawer.autoUpgrade.pendingTitle': {
    en: 'Auto-upgrade queued for v{version}',
    'zh-CN': '已排期自动升级至 v{version}',
  },
  'nodes.drawer.autoUpgrade.retryingTitle': {
    en: 'Auto-upgrade to v{version} failed (attempt {attempts}); will retry automatically when online',
    'zh-CN': '自动升级至 v{version} 失败（第 {attempts} 次），节点在线后将自动重试',
  },
  'nodes.drawer.autoUpgrade.retryingDeferredTitle': {
    en: 'Auto-upgrade to v{version} deferred; will retry automatically when online',
    'zh-CN': '自动升级至 v{version} 暂缓，节点稳定在线后将自动重试',
  },
  'nodes.drawer.autoUpgrade.retryAction': {
    en: 'Retry upgrade',
    'zh-CN': '立即重试',
  },
  'nodes.drawer.autoUpgrade.retryingAction': {
    en: 'Retrying…',
    'zh-CN': '重试中…',
  },
  'nodes.drawer.autoUpgrade.exhaustedTitle': {
    en: 'Auto-upgrade to v{version} stopped after {attempts} failed attempts',
    'zh-CN': '自动升级至 v{version} 连续失败 {attempts} 次，已停止自动重试',
  },
  'nodes.drawer.autoUpgrade.notSupportedTitle': {
    en: 'Auto-upgrade to v{version} not supported',
    'zh-CN': '节点不支持自动升级至 v{version}',
  },
  'nodes.drawer.autoUpgrade.sourceSkippedTitle': {
    en: 'Auto-upgrade skipped (source mode)',
    'zh-CN': '已跳过自动升级（源码模式）',
  },
  'nodes.drawer.autoUpgrade.unknownModeTitle': {
    en: 'Auto-upgrade skipped (legacy node)',
    'zh-CN': '已跳过自动升级（旧版节点）',
  },
  'nodes.card.autoUpgrade.upgrading': {
    en: 'Upgrading',
    'zh-CN': '升级中',
  },
  'nodes.card.autoUpgrade.failed': {
    en: 'Upgrade failed',
    'zh-CN': '升级失败',
  },
  'nodes.card.autoUpgrade.manualRequired': {
    en: 'Manual upgrade',
    'zh-CN': '需手动升级',
  },

  // Remote enrollment section
  'nodes.drawer.enrollSection': {
    en: 'Controlled machine enrollment command',
    'zh-CN': '受控机接入指令',
  },
  'nodes.drawer.nodeId': { en: 'Node ID', 'zh-CN': '节点 ID' },
  'nodes.drawer.nodeIdPlaceholder': { en: 'e.g. gpu-worker-1', 'zh-CN': '例如 gpu-worker-1' },
  'nodes.drawer.issueToken': { en: 'Issue access token', 'zh-CN': '签发接入令牌' },
  'nodes.drawer.reissueToken': { en: 'Re-issue token', 'zh-CN': '重新签发令牌' },
  'nodes.drawer.tokenLabel': {
    en: 'Access token (shown once):',
    'zh-CN': '接入令牌（一次性展示）：',
  },
  'nodes.drawer.copyToken': { en: 'Copy token', 'zh-CN': '复制令牌' },
  'nodes.drawer.installLabel': {
    en: '1. Install node daemon (first time only, requires Node.js >= 24.12):',
    'zh-CN': '1. 安装节点客户端（首次需要，需 Node.js >= 24.12）：',
  },
  'nodes.drawer.serviceInstallLabel': {
    en: '2. Enroll and install as an auto-start service (recommended):',
    'zh-CN': '2. 一步接入并安装为开机自启服务（推荐）：',
  },
  'nodes.drawer.serviceInstallLingerHint': {
    en: 'Linux headless servers: service install attempts to enable lingering automatically; if warned, run "sudo loginctl enable-linger <user>" so it survives SSH logout and reboots.',
    'zh-CN': 'Linux 无头服务器：安装时会尝试自动开启 linger；若权限不足出现提示，请按输出执行 sudo loginctl enable-linger <user>，确保断开 SSH 不掉线且重启自启。',
  },
  'nodes.drawer.oneLineLabel': {
    en: 'Or connect as a background daemon only (no OS service):',
    'zh-CN': '或仅后台守护进程运行（不注册系统服务）：',
  },
  'nodes.drawer.hubUrlLabel': {
    en: 'Hub access address',
    'zh-CN': 'Hub 访问地址',
  },
  'nodes.drawer.listenSummary': {
    en: 'listening on {addr}',
    'zh-CN': '监听 {addr}',
  },
  'nodes.drawer.endpointKind.current': { en: 'Current', 'zh-CN': '当前访问' },
  'nodes.drawer.endpointKind.lan': { en: 'LAN', 'zh-CN': '局域网' },
  'nodes.drawer.endpointKind.vpn': { en: 'VPN', 'zh-CN': 'VPN' },
  'nodes.drawer.endpointKind.public': { en: 'Public', 'zh-CN': '公网' },
  'nodes.drawer.endpointKind.hostname': { en: 'Hostname', 'zh-CN': '主机名' },
  'nodes.drawer.endpointKind.ipv6': { en: 'IPv6', 'zh-CN': 'IPv6' },
  'nodes.drawer.endpointKind.virtual': { en: 'Virtual', 'zh-CN': '虚拟网卡' },
  'nodes.drawer.endpointKind.loopback': { en: 'Loopback', 'zh-CN': '本机回环' },
  'nodes.drawer.moreEndpoints': { en: 'More ({count})', 'zh-CN': '更多 ({count})' },
  'nodes.drawer.lessEndpoints': { en: 'Collapse', 'zh-CN': '收起' },
  'nodes.drawer.customEndpoint': { en: 'Custom', 'zh-CN': '自定义' },
  'nodes.drawer.customEndpointPlaceholder': {
    en: 'e.g. https://hub.example.com',
    'zh-CN': '例如 https://hub.example.com',
  },
  'nodes.drawer.customEndpointAria': {
    en: 'Custom Hub URL',
    'zh-CN': '自定义 Hub 地址',
  },
  'nodes.drawer.customEndpointRequired': {
    en: 'Enter a Hub URL starting with http:// or https://.',
    'zh-CN': '请输入以 http:// 或 https:// 开头的 Hub 地址。',
  },
  'nodes.drawer.customEndpointInvalid': {
    en: 'Custom Hub URL must be a valid http:// or https:// URL.',
    'zh-CN': '自定义 Hub 地址必须是有效的 http:// 或 https:// 网址。',
  },
  'nodes.drawer.loopbackOnlyWarning': {
    en: 'Hub is listening on loopback only; remote machines cannot reach it directly. Start with HELMX_HOST=0.0.0.0 or enter a reverse-proxy URL via Custom.',
    'zh-CN': '当前 Hub 仅监听本机回环地址，远端机器无法直连；请以 HELMX_HOST=0.0.0.0 启动，或点「自定义」填写反向代理地址。',
  },
  'nodes.drawer.loopbackSelectedWarning': {
    en: 'Loopback address is selected (local testing only). For remote machines, pick a LAN, VPN, or hostname address above.',
    'zh-CN': '当前所选为本机回环地址（仅限本机测试）；远端机器请切换为上方局域网、VPN 或主机名地址。',
  },
  'nodes.drawer.copyCommand': { en: 'Copy command', 'zh-CN': '复制命令' },
  'nodes.drawer.maintenanceLabel': {
    en: 'Common maintenance commands:',
    'zh-CN': '常用维护命令：',
  },

  // Registered tools section
  'nodes.drawer.toolsSection': { en: 'Registered tools', 'zh-CN': '注册工具能力' },
  'nodes.drawer.searchToolsPlaceholder': {
    en: 'Filter registered tools…',
    'zh-CN': '筛选已注册工具…',
  },
  'nodes.drawer.noMatchingTools': {
    en: 'No matching tools',
    'zh-CN': '未找到匹配的工具',
  },
  'nodes.drawer.toolTitle': { en: 'Tool: {tool}', 'zh-CN': '工具: {tool}' },
  'nodes.toolsUnreported': { en: 'No tools reported', 'zh-CN': '未上报工具能力' },
} satisfies MessageTable
