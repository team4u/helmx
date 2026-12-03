/**
 * Skill center display copy. Owner: the profiles-skills partition.
 *
 * zh-CN copy is backfilled verbatim from the pre-English baseline (b4a611a65)
 * wherever the string existed; placeholders only adapt to `{param}` syntax.
 */
import type { MessageTable } from '../messages.js'

export const skillsMessages = {
  // Category taxonomy shared by the filter tabs and the source badges
  // ('all'/'builtin' reuse common.all / common.builtIn).
  'skills.category.core': { en: 'Core', 'zh-CN': '内核' },
  'skills.category.plugins': { en: 'Plugins', 'zh-CN': '插件' },
  'skills.category.shared': { en: 'Shared', 'zh-CN': '共享' },
  'skills.category.node': { en: 'Node', 'zh-CN': '节点' },
  'skills.category.workspace': { en: 'Workspace', 'zh-CN': '工作区' },

  // Skill node selector (Hub local by default, or any usable online node).
  'skills.scope.label': { en: 'Skill node', 'zh-CN': '技能节点' },
  'skills.scope.hub': { en: 'Hub (global)', 'zh-CN': 'Hub（全局）' },
  'skills.scope.hubMeta': { en: 'Hub dataDir and shared roots', 'zh-CN': 'Hub 数据目录与共享根' },
  'skills.scope.nodeUnavailableMeta': { en: 'Unregistered or offline', 'zh-CN': '未注册或离线' },
  'skills.scope.nodeOfflineWarning': {
    en: 'Node {node} is currently offline; click Refresh after it reconnects.',
    'zh-CN': '节点 {node} 当前已离线；重连后点击刷新可重新加载。',
  },
  'skills.scope.loading': { en: 'Loading merged catalog…', 'zh-CN': '正在加载合并目录…' },
  'skills.scope.loadFailed': {
    en: 'Failed to load the merged skill catalog: {error}',
    'zh-CN': '加载合并技能目录失败：{error}',
  },
  'skills.scope.retry': { en: 'Retry', 'zh-CN': '重试' },
  'skills.scope.nodeUnavailable': {
    en: 'Node skill library unavailable: {reason}',
    'zh-CN': '节点技能库不可用：{reason}',
  },
  'skills.scope.shadowed': {
    en: 'Same-name Hub skills win; node copies not listed: {ids}',
    'zh-CN': '同名 Hub 技能优先生效，节点副本未收录：{ids}',
  },
  'skills.scope.reloadTitle': { en: 'Reload the node skill catalog', 'zh-CN': '重新加载节点技能目录' },

  // Node-sourced skill detail (provenance note under the drawer title).
  'skills.drawer.nodeSource': { en: 'Node source: {node}', 'zh-CN': '节点来源：{node}' },
  'skills.drawer.nodeWorkspaceSource': { en: 'Node workspace source: {node} · {cwd}', 'zh-CN': '节点工作区来源：{node} · {cwd}' },
  'skills.drawer.managedByOwner': { en: 'Managed by {owner}', 'zh-CN': '由 {owner} 托管' },
  'skills.drawer.openCoreOwner': { en: 'Inspect core capability', 'zh-CN': '查看内核能力' },
  'skills.drawer.openPluginOwner': { en: 'Inspect plugin', 'zh-CN': '查看插件详情' },

  // SkillCard copy.
  'skills.card.noDescription': { en: 'No description', 'zh-CN': '暂无描述' },
  'skills.card.sourceTitle': { en: 'Source: {label}', 'zh-CN': '来源：{label}' },
  'skills.card.copyCommandTitle': {
    en: 'Copy slash command {command}',
    'zh-CN': '复制斜杠指令 {command}',
  },
  'skills.card.copied': { en: 'Copied', 'zh-CN': '已复制' },
  'skills.card.referenceFiles': { en: '{count} reference files', 'zh-CN': '{count} 个参考文件' },
  'skills.card.workflowFiles': { en: '{count} workflow scripts', 'zh-CN': '{count} 个工作流脚本' },
  'skills.card.workflowBadge': { en: '{count} workflows', 'zh-CN': '{count} 工作流' },

  // Companion skill kits badges, diagnostics, and assistant sync handoff.
  'skills.kit.badge': { en: 'Kit', 'zh-CN': '套件' },
  'skills.kit.badgeTitle': { en: 'Bundled companion kit (helmx/kit.json)', 'zh-CN': '携带伴生套件（helmx/kit.json）' },
  'skills.kit.badgePendingSync': { en: 'Kit · Sync pending', 'zh-CN': '套件 · 待同步' },
  'skills.kit.badgeInvalid': { en: 'Kit · Invalid', 'zh-CN': '套件 · 清单异常' },
  'skills.kit.badgeInvalidTitle': { en: 'Companion kit manifest is invalid', 'zh-CN': '伴生套件清单校验失败' },
  'skills.kit.invalidManifestDetail': {
    en: 'Invalid kit manifest: {error}',
    'zh-CN': '伴生套件清单异常：{error}',
  },
  'skills.kit.statusUninstalledTitle': {
    en: 'Companion kit has not been synced yet',
    'zh-CN': '伴生套件尚未同步到本地',
  },
  'skills.kit.statusOutdatedTitle': {
    en: 'Companion kit has updates pending sync',
    'zh-CN': '伴生套件有待同步更新',
  },
  'skills.kit.statusUpToDateTitle': {
    en: 'Companion kit is up to date',
    'zh-CN': '伴生套件已同步至最新',
  },
  'skills.kit.assetProfiles': { en: '{count} profiles', 'zh-CN': '{count} 个角色' },
  'skills.kit.assetTemplates': { en: '{count} templates', 'zh-CN': '{count} 个模板' },
  'skills.kit.assetPlugins': { en: '{count} plugins', 'zh-CN': '{count} 个插件' },
  'skills.kit.syncWithAssistant': { en: 'Sync with Assistant', 'zh-CN': '交由助手同步' },
  'skills.kit.syncWithAssistantTitle': {
    en: 'Open Assistant standby with a prefilled sync draft for {id}',
    'zh-CN': '跳转本地助手待命页并预填 {id} 的同步草稿',
  },
  'skills.kit.syncDraftPrompt': {
    en: '/skill:{id} Please inspect and sync the companion profiles, templates, and plugins bundled with this skill.',
    'zh-CN': '/skill:{id} 请检查并同步该技能携带的伴生角色、模板与插件依赖',
  },
  'skills.kit.loadFailed': {
    en: 'Could not check companion kit status (catalog remains usable): {error}',
    'zh-CN': '伴生套件状态检测失败（不影响技能浏览）：{error}',
  },

  // SkillCenter copy ('Refresh' button label reuses common.refresh).
  'skills.center.title': { en: 'Skills Center', 'zh-CN': '技能中心' },
  'skills.center.refreshTitle': { en: 'Refresh skill list', 'zh-CN': '刷新技能清单' },
  'skills.center.searchPlaceholder': {
    en: 'Search skill name, ID, description or reference files…',
    'zh-CN': '搜索技能名称、ID、描述或参考文件…',
  },
  'skills.center.searchLabel': { en: 'Search skills', 'zh-CN': '搜索技能' },
  'skills.center.clearSearch': { en: 'Clear search', 'zh-CN': '清空搜索' },
  'skills.center.filterLabel': { en: 'Filter by skill category', 'zh-CN': '技能分类筛选' },
  'skills.center.emptyTitle': { en: 'No matching skills', 'zh-CN': '未找到匹配的技能' },
  'skills.center.emptyHint': {
    en: 'Try adjusting the search keywords or switching category tabs.',
    'zh-CN': '请尝试调整搜索关键字或切换分类标签。',
  },
  'skills.center.resetFilters': { en: 'Reset filters', 'zh-CN': '重置筛选条件' },

  // SkillDetailDrawer copy ('Close'/'Loading…' reuse common.close/common.loading).
  'skills.drawer.detailsTitle': { en: '{name} skill details', 'zh-CN': '{name} 技能详情' },
  'skills.drawer.detailsFallback': { en: 'Skill details', 'zh-CN': '技能详情' },
  'skills.drawer.machineSharedRoot': { en: 'Machine-level shared root', 'zh-CN': '机器级共享根' },
  'skills.drawer.noSkillSelected': { en: 'No skill selected', 'zh-CN': '未选择技能' },
  'skills.drawer.toolbarLabel': { en: 'Skill file reader toolbar', 'zh-CN': '技能文件阅读工具条' },
  'skills.drawer.chooseFile': { en: 'Choose a skill file', 'zh-CN': '选择技能文件' },
  'skills.drawer.readingMode': { en: 'Reading mode', 'zh-CN': '阅读模式' },
  'skills.drawer.richTitle': { en: 'Rich Markdown reading', 'zh-CN': 'Markdown 富文本阅读' },
  'skills.drawer.richMode': { en: 'Rich text', 'zh-CN': '富文本' },
  'skills.drawer.sourceTitle': { en: 'View monospace source', 'zh-CN': '查看等宽源码' },
  'skills.drawer.sourceMode': { en: 'Source', 'zh-CN': '源码' },
  'skills.drawer.fileIndexTitle': {
    en: 'File {index} of {total}',
    'zh-CN': '第 {index} 个文件，共 {total} 个',
  },
  'skills.drawer.linesTitle': { en: '{file} total lines', 'zh-CN': '{file} 总行数' },
  'skills.drawer.linesCount': { en: '{count} lines', 'zh-CN': '{count} 行' },
  'skills.drawer.copy': { en: 'Copy', 'zh-CN': '复制' },
  'skills.drawer.readFailed': { en: 'Failed to read: {error}', 'zh-CN': '读取失败：{error}' },
  'skills.drawer.readingContent': { en: 'Reading skill content…', 'zh-CN': '正在读取技能内容…' },
  'skills.drawer.fileEmpty': { en: 'The file is empty', 'zh-CN': '文件内容为空' },

  // SkillPreviewModal copy.
  'skills.preview.openInCenter': { en: 'Open in Skills Center', 'zh-CN': '在技能中心打开' },
  'skills.preview.notFound': {
    en: 'Skill "{id}" is not available in the current scope.',
    'zh-CN': '当前作用域下未找到技能 "{id}"。',
  },
  'skills.preview.conversationNotFound': {
    en: 'Conversation #{id} does not exist.',
    'zh-CN': '会话 #{id} 不存在。',
  },

  // Compact file reader model copy (frontmatter metadata card & grouped file picker).
  'skills.reader.metadataHeading': { en: 'Skill metadata', 'zh-CN': '技能元数据' },
  'skills.reader.mainFile': { en: 'Main file', 'zh-CN': '主规程' },
  'skills.reader.filesHeader': { en: 'Skill files', 'zh-CN': '技能文件' },
  'skills.reader.searchFilesPlaceholder': { en: 'Filter by path or filename…', 'zh-CN': '按路径或文件名检索…' },
  'skills.reader.searchFilesLabel': { en: 'Search skill files', 'zh-CN': '搜索技能文件' },
  'skills.reader.noMatchingFiles': { en: 'No matching files', 'zh-CN': '未找到匹配的文件' },

  // Companion kit API validation errors
  'skills.kitsApi.invalid': {
    en: 'core:skills.kits_status invalid output: {detail}',
    'zh-CN': 'core:skills.kits_status 输出不合法：{detail}',
  },
  'skills.kitsApi.kitsArrayRequired': {
    en: 'kits must be an array',
    'zh-CN': 'kits 必须是数组',
  },
  'skills.kitsApi.entryNotObject': {
    en: 'kits[{index}] is not an object',
    'zh-CN': 'kits[{index}] 不是对象',
  },
  'skills.kitsApi.skillIdRequired': {
    en: 'kits[{index}].skillId must be a non-empty string',
    'zh-CN': 'kits[{index}].skillId 必须是非空字符串',
  },
  'skills.kitsApi.statusInvalid': {
    en: 'kits[{index}].status must be uninstalled|outdated|up_to_date|invalid_manifest',
    'zh-CN': 'kits[{index}].status 必须是 uninstalled|outdated|up_to_date|invalid_manifest',
  },
  'skills.kitsApi.sourceInvalid': {
    en: 'kits[{index}].source must be data|agents|node',
    'zh-CN': 'kits[{index}].source 必须是 data|agents|node',
  },
  'skills.kitsApi.versionInvalid': {
    en: 'kits[{index}].version must be a string',
    'zh-CN': 'kits[{index}].version 必须是字符串',
  },
  'skills.kitsApi.errorInvalid': {
    en: 'kits[{index}].error must be a string',
    'zh-CN': 'kits[{index}].error 必须是字符串',
  },
  'skills.kitsApi.assetsArrayRequired': {
    en: 'kits[{index}].{field} must be an array',
    'zh-CN': 'kits[{index}].{field} 必须是数组',
  },
  'skills.kitsApi.assetEntryInvalid': {
    en: 'kits[{index}].{field}[{assetIndex}] must carry non-empty string id and status',
    'zh-CN': 'kits[{index}].{field}[{assetIndex}] 必须包含非空字符串 id 与 status',
  },

  // Scoped node-skill API validation errors
  'skills.scopeApi.catalogInvalid': {
    en: 'core:skills.catalog invalid output: {detail}',
    'zh-CN': 'core:skills.catalog 输出不合法：{detail}',
  },
  'skills.scopeApi.notObject': {
    en: 'return value is not an object',
    'zh-CN': '返回值不是对象',
  },
  'skills.scopeApi.nodeIdRequired': {
    en: 'nodeId must be a non-empty string (authoritative server-echoed node)',
    'zh-CN': 'nodeId 必须是非空字符串（服务端回显的生效节点）',
  },
  'skills.scopeApi.cwdInvalid': {
    en: 'cwd, when present, must be a non-empty string (authoritative server-echoed working directory)',
    'zh-CN': 'cwd 若存在必须是非空字符串（服务端回显的生效工作目录）',
  },
  'skills.scopeApi.skillsArrayRequired': {
    en: 'skills must be an array',
    'zh-CN': 'skills 必须是数组',
  },
  'skills.scopeApi.skillEntryNotObject': {
    en: 'skills[{index}] is not an object',
    'zh-CN': 'skills[{index}] 不是对象',
  },
  'skills.scopeApi.skillIdRequired': {
    en: 'skills[{index}].id must be a non-empty string',
    'zh-CN': 'skills[{index}].id 必须是非空字符串',
  },
  'skills.scopeApi.skillNameRequired': {
    en: 'skills[{index}].name must be a string',
    'zh-CN': 'skills[{index}].name 必须是字符串',
  },
  'skills.scopeApi.skillRefsInvalid': {
    en: 'skills[{index}].references must be a string array',
    'zh-CN': 'skills[{index}].references 必须是字符串数组',
  },
  'skills.scopeApi.skillPluginInvalid': {
    en: 'skills[{index}].managedByPlugin must be a string',
    'zh-CN': 'skills[{index}].managedByPlugin 必须是字符串',
  },
  'skills.scopeApi.skillSourceInvalid': {
    en: 'skills[{index}].source must be data|agents|node',
    'zh-CN': 'skills[{index}].source 必须是 data|agents|node',
  },
  'skills.scopeApi.skillDescInvalid': {
    en: 'skills[{index}].description must be a string',
    'zh-CN': 'skills[{index}].description 必须是字符串',
  },
  'skills.scopeApi.shadowedInvalid': {
    en: 'shadowedNodeSkillIds must be a string array',
    'zh-CN': 'shadowedNodeSkillIds 必须是字符串数组',
  },
  'skills.scopeApi.nodeUnavailableInvalid': {
    en: 'nodeUnavailable must be a string',
    'zh-CN': 'nodeUnavailable 必须是字符串',
  },
  'skills.scopeApi.readNotObject': {
    en: 'core:skills.read invalid output: return value is not an object',
    'zh-CN': 'core:skills.read 输出不合法：返回值不是对象',
  },
  'skills.scopeApi.readTextInvalid': {
    en: 'core:skills.read invalid output: text must be a string',
    'zh-CN': 'core:skills.read 输出不合法：text 必须是字符串',
  },
} satisfies MessageTable
