/**
 * Profile center display copy. Owner: the profiles-skills partition.
 *
 * zh-CN copy is backfilled verbatim from the pre-English baseline (b4a611a65)
 * wherever the string existed; placeholders only adapt to `{param}` syntax.
 */
import type { MessageTable } from '../messages.js'

export const profilesMessages = {
  // Category tab labels ('all'/'system' reuse common.all / common.builtIn).
  'profiles.tab.custom': { en: 'Custom', 'zh-CN': '自定义' },

  // Model binding select options (profile detail drawer).
  'profiles.modelOption.followSystemDefault': { en: 'Follow system default', 'zh-CN': '跟随系统默认' },

  // Starter draft validation errors (form display copy).
  'profiles.starter.error.titleEmpty': {
    en: 'Title cannot be empty after trimming whitespace',
    'zh-CN': '标题去除首尾空白后不能为空',
  },
  'profiles.starter.error.titleTooLong': {
    en: 'Title must be at most {max} Unicode code points',
    'zh-CN': '标题最多 {max} 个 Unicode 码点',
  },
  'profiles.starter.error.promptWhitespace': {
    en: 'Prompt cannot be whitespace only',
    'zh-CN': '提示词不能是纯空白',
  },
  'profiles.starter.error.promptTooLong': {
    en: 'Prompt must be at most {max} Unicode code points',
    'zh-CN': '提示词最多 {max} 个 Unicode 码点',
  },
  'profiles.starter.error.autoSendWithSlots': {
    en: 'Templates with {{...}} variable slots cannot enable one-click send',
    'zh-CN': '含 {{...}} 变量槽位的模板不能开启一键发送',
  },

  // Conversation activity state labels.
  'profiles.activity.pluginDisabled': { en: 'Plugin disabled', 'zh-CN': '插件已停用' },
  'profiles.activity.running': { en: 'Running', 'zh-CN': '运行中' },
  'profiles.activity.runningCount': { en: 'Running ({count})', 'zh-CN': '运行中 ({count})' },
  'profiles.activity.pendingApproval': { en: 'Pending approval', 'zh-CN': '待审批' },
  'profiles.activity.pendingApprovalCount': { en: 'Pending approval ({count})', 'zh-CN': '待审批 ({count})' },
  'profiles.activity.errors': { en: 'Errors ({count})', 'zh-CN': '异常 ({count})' },
  'profiles.activity.hasErrors': { en: 'Has errors', 'zh-CN': '存在异常' },
  'profiles.activity.conversations': { en: '{count} conversations', 'zh-CN': '{count} 个会话' },
  'profiles.activity.standingBy': { en: 'Standing by', 'zh-CN': '待命中' },

  // ProfileCard copy.
  'profiles.card.allSkills': { en: 'All available skills', 'zh-CN': '全部可用技能' },
  'profiles.card.skillsCount': { en: '{count} skills', 'zh-CN': '{count} 个技能' },
  'profiles.card.boundModel': { en: 'Bound model: {model}', 'zh-CN': '绑定模型：{model}' },
  'profiles.card.inheritModel': {
    en: 'Inherits global default model: {model}',
    'zh-CN': '继承全局默认模型：{model}',
  },
  'profiles.card.thinkingSuffix': { en: ' (thinking level: {level})', 'zh-CN': '（思考档位：{level}）' },
  'profiles.card.followGlobalTitle': {
    en: 'Follow global default model configuration',
    'zh-CN': '跟随全局默认模型配置',
  },
  'profiles.card.defaultCwd': { en: '{nodeId} · default working directory', 'zh-CN': '{nodeId} · 默认工作目录' },
  'profiles.card.inheritNode': { en: 'Inherit node (local)', 'zh-CN': '继承节点（默认本机）' },
  'profiles.card.inheritNodeDefaultCwd': {
    en: 'Inherit node · default working directory',
    'zh-CN': '继承节点 · 默认工作目录',
  },
  'profiles.card.systemPillTitle': { en: 'Built-in system profile', 'zh-CN': '系统内置角色' },
  'profiles.card.systemPill': { en: 'System', 'zh-CN': '系统' },
  'profiles.card.noDescription': { en: 'No description', 'zh-CN': '暂无描述' },
  'profiles.card.locationTitle': { en: 'Node and directory: {location}', 'zh-CN': '节点与目录：{location}' },
  'profiles.card.followGlobalDefault': { en: 'Follow global default', 'zh-CN': '跟随全局默认' },
  'profiles.card.globalDefault': { en: 'Global default', 'zh-CN': '全局默认' },
  'profiles.card.skillsTitle': { en: 'Skills: {label}', 'zh-CN': '技能配置：{label}' },
  'profiles.card.linkedConversations': {
    en: 'Linked to {count} conversations',
    'zh-CN': '关联 {count} 个会话',
  },
  'profiles.card.noLinkedConversations': { en: 'No linked conversations', 'zh-CN': '暂无关联会话' },
  'profiles.card.chatDisabledTitle': {
    en: 'The owning managed plugin is disabled; cannot start a new conversation',
    'zh-CN': '所属托管插件已停用，无法发起新对话',
  },
  'profiles.card.startConversationTitle': {
    en: 'Start a new conversation with {name}',
    'zh-CN': '与 {name} 发起新对话',
  },
  'profiles.card.conversationAction': { en: 'Conversation', 'zh-CN': '对话' },

  // ProfileCenter copy.
  'profiles.notice.savedTitle': { en: 'Profile saved', 'zh-CN': '角色已保存' },
  'profiles.notice.savedBody': { en: '{name} configuration updated', 'zh-CN': '{name} 配置已更新' },
  'profiles.notice.deletedTitle': { en: 'Profile deleted', 'zh-CN': '角色已删除' },
  'profiles.notice.deletedBody': { en: 'Profile {id} permanently deleted', 'zh-CN': '角色 {id} 已彻底删除' },
  'profiles.center.title': { en: 'Agent Profile Center', 'zh-CN': '智能体角色中心' },
  'profiles.center.viewsAria': { en: 'Profile center views', 'zh-CN': '角色中心视图切换' },
  'profiles.center.tabProfiles': { en: 'Profiles', 'zh-CN': '角色' },
  'profiles.center.tabTemplates': { en: 'Global templates', 'zh-CN': '通用模板' },
  'profiles.center.newProfile': { en: 'New profile', 'zh-CN': '新建角色' },
  'profiles.center.searchPlaceholder': {
    en: 'Search profile name, ID, model, tags or skills…',
    'zh-CN': '搜索角色名称、ID、模型、标签或技能…',
  },
  'profiles.center.searchLabel': { en: 'Search profiles', 'zh-CN': '搜索角色' },
  'profiles.center.clearSearch': { en: 'Clear search', 'zh-CN': '清空搜索' },
  'profiles.center.filterLabel': { en: 'Filter by profile category', 'zh-CN': '角色分类筛选' },
  'profiles.center.emptyTitle': { en: 'No matching profiles', 'zh-CN': '未找到匹配的角色' },
  'profiles.center.emptyHint': {
    en: 'Try adjusting the search keywords or switching category tabs.',
    'zh-CN': '请尝试调整搜索关键字或切换分类标签。',
  },
  'profiles.center.resetFilters': { en: 'Reset filters', 'zh-CN': '重置筛选条件' },

  // ProfileDetailDrawer copy.
  'profiles.drawer.newTitle': { en: 'New agent profile', 'zh-CN': '新建智能体角色' },
  'profiles.drawer.titleFallback': { en: 'Profile details', 'zh-CN': '角色详情' },
  'profiles.drawer.systemPillTitle': {
    en: 'Built-in system profile; protected',
    'zh-CN': '系统内置角色，受保护',
  },
  'profiles.drawer.unboundNode': {
    en: 'Inherit caller node (defaults to local)',
    'zh-CN': '继承调用方节点（默认本机）',
  },
  'profiles.drawer.nodeHint': {
    en: 'Unset inherits the caller’s node when borrowed across profiles (e.g. /btw, handoff, subagents) and defaults to local for new chats. Pinning to local or a remote node always runs this profile on that node.',
    'zh-CN': '不绑定时，跨角色借用（如 /btw、handoff、子代理）会继承调用方节点，直接新建对话默认在本机运行；显式固定到本机或远端节点则始终在该节点执行。',
  },
  'profiles.drawer.unknownNode': { en: '{id} (unknown node)', 'zh-CN': '{id}（未知节点）' },
  'profiles.drawer.error.idRequired': { en: 'Enter a profile ID', 'zh-CN': '请输入角色 ID' },
  'profiles.drawer.error.idInvalid': {
    en: 'Profile ID must contain only lowercase letters, digits and hyphens (e.g. code-reviewer)',
    'zh-CN': '角色 ID 必须由小写字母、数字和连字符组成（例如 code-reviewer）',
  },
  'profiles.drawer.error.starterPrefix': {
    en: 'Starter {index}: {error}',
    'zh-CN': '引导词 {index}：{error}',
  },
  'profiles.drawer.field.id': { en: 'Profile ID', 'zh-CN': '角色 ID' },
  'profiles.drawer.field.idPlaceholder': {
    en: 'Letters, digits and hyphens, e.g. code-reviewer',
    'zh-CN': '字母、数字与连字符，如 code-reviewer',
  },
  'profiles.drawer.field.name': { en: 'Profile name', 'zh-CN': '角色名称' },
  'profiles.drawer.field.namePlaceholder': {
    en: 'e.g. Code Reviewer, Software Architect',
    'zh-CN': '例如：代码评审员、技术架构师',
  },
  'profiles.drawer.field.defaultModel': { en: 'Default model', 'zh-CN': '默认模型' },
  'profiles.drawer.modelHint': {
    en: 'Unset follows the global default; a level chip commits model and thinking level together',
    'zh-CN': '不设置即跟随全局默认；点击档位将同时提交模型与思考档位',
  },
  'profiles.drawer.field.defaultNode': { en: 'Default node', 'zh-CN': '默认节点' },
  'profiles.drawer.field.cwd': { en: 'Working directory', 'zh-CN': '工作目录' },
  'profiles.drawer.field.cwdPlaceholder': {
    en: 'Optional, e.g. /root/code/my-project',
    'zh-CN': '可选，例如 /root/code/my-project',
  },
  'profiles.drawer.field.browseCwd': { en: 'Browse', 'zh-CN': '浏览' },
  'profiles.drawer.field.browseCwdAria': { en: 'Browse working directory', 'zh-CN': '浏览工作目录' },
  'profiles.drawer.field.restrictToCwd': { en: 'Restrict to working directory', 'zh-CN': '限定在工作目录内' },
  'profiles.drawer.field.restrictToCwdHint': {
    en: 'File tools (read/write/edit/register_artifact) only accept paths inside the conversation working directory; bash keeps its own permission boundary (guardrail, not a sandbox)',
    'zh-CN': '文件工具（read/write/edit/register_artifact）仅接受会话工作目录内的路径；bash 保持自身权限边界（护栏，不是沙箱）',
  },
  'profiles.drawer.system.title': {
    en: 'System prompt (SYSTEM.md)',
    'zh-CN': '系统提示词 (SYSTEM.md)',
  },
  'profiles.drawer.system.chars': { en: '{chars} characters', 'zh-CN': '{chars} 字符' },
  'profiles.drawer.system.charsAndLines': {
    en: '{chars} characters · {lines} lines',
    'zh-CN': '{chars} 字符 · {lines} 行',
  },
  'profiles.drawer.system.placeholder': {
    en: 'Enter the system prompt instructions for this profile (Markdown supported)...',
    'zh-CN': '输入该角色的系统提示词指令（支持 Markdown）...',
  },
  'profiles.drawer.system.aria': { en: 'System prompt', 'zh-CN': '系统提示词' },
  'profiles.drawer.system.hint': {
    en: 'Tip: the system prompt defines the core duties and ground rules of the profile; saving applies to future conversations immediately.',
    'zh-CN': '提示：系统指令定义角色的核心职责与行动准则，保存后对后续会话即时生效。',
  },
  'profiles.drawer.starters.title': {
    en: 'Empty-conversation starters',
    'zh-CN': '空白会话引导词',
  },
  'profiles.drawer.starters.empty': {
    en: 'Falls back to the system default starter prompts when unset.',
    'zh-CN': '未配置时使用系统默认引导提示。',
  },
  'profiles.drawer.starters.labelPlaceholder': {
    en: 'Title (max 24 code points)',
    'zh-CN': '标题（≤24 码点）',
  },
  'profiles.drawer.starters.labelAria': {
    en: 'Starter {index} title',
    'zh-CN': '引导词 {index} 标题',
  },
  'profiles.drawer.starters.promptPlaceholder': {
    en: 'Prompt filled into the composer on click (max 4000 code points; not sent automatically)',
    'zh-CN': '点击后回填到输入框的提示词（≤4000 码点，不自动发送）',
  },
  'profiles.drawer.starters.promptAria': {
    en: 'Starter {index} prompt',
    'zh-CN': '引导词 {index} 提示词',
  },
  'profiles.drawer.starters.deleteAria': {
    en: 'Delete starter {index}',
    'zh-CN': '删除引导词 {index}',
  },
  'profiles.drawer.starters.deleteTitle': {
    en: 'Delete this starter',
    'zh-CN': '删除此条引导词',
  },
  'profiles.drawer.starters.add': { en: 'Add starter', 'zh-CN': '添加引导词' },
  'profiles.drawer.starters.pinToEmpty': { en: 'Pin to empty page', 'zh-CN': '空白页置顶' },
  'profiles.drawer.starters.pinToEmptyHint': {
    en: 'Pinned items (first 6) appear as quick chips on the standby and empty conversation screen; all items remain available in + and / menus.',
    'zh-CN': '勾选后前 6 条展示在待命页和空白会话快捷区；全部条目均可在 + 与 / 菜单中随时选用。',
  },
  'profiles.drawer.starters.autoSend': { en: 'Send immediately', 'zh-CN': '一键发送' },
  'profiles.drawer.starters.autoSendHint': {
    en: 'When clicked with empty draft text and a ready conversation, sends immediately without pressing Enter (attachments and references are included).',
    'zh-CN': '勾选后，在草稿无文字且会话就绪时点击将直接发送，无需再按回车（已挂载的附件与引用会一并发出）。',
  },
  'profiles.drawer.starters.autoSendDisabledSlots': {
    en: 'Templates with {{...}} variable slots must be filled before sending.',
    'zh-CN': '包含 {{...}} 变量槽位的模板需先填空，无法开启一键发送。',
  },
  'profiles.drawer.starters.autoSendBadge': { en: 'Auto-send', 'zh-CN': '直发' },
  'profiles.drawer.starters.modelLabel': { en: 'Model preset', 'zh-CN': '模型预设' },
  'profiles.drawer.starters.modelDefault': { en: 'No model preset', 'zh-CN': '不预设模型' },
  'profiles.drawer.starters.pinnedBadge': { en: 'Pinned', 'zh-CN': '置顶' },
  'profiles.drawer.starters.untitled': { en: 'Starter {index}', 'zh-CN': '引导词 {index}' },
  'profiles.drawer.starters.toggleExpand': {
    en: 'Expand or collapse starter {label}',
    'zh-CN': '展开或折叠引导词「{label}」',
  },
  'profiles.drawer.starters.syntaxHint': {
    en: 'Interactive slots (type {{ or click Insert variable): {{name}} required · {{name=default}} default · {{name:a|b}} select · {{name?}} optional · {{name@directory|file|model|node|profile}} typed picker (standalone line becomes multiline). Empty pages show the first 6 pinned items; + and / menus show all.',
    'zh-CN': '支持交互填空变量（输入 {{ 或点击「插入变量」快速插入）：{{名称}} 必填 · {{名称=默认}} 默认值 · {{名称:选项A|选项B}} 单选 · {{名称?}} 可选 · {{名称@directory|file|model|node|profile}} 语义控件（独占一行自动多行输入）。空白页仅展示前 6 条置顶项，+ 与 / 菜单展示全部。',
  },

  // Global prompt templates tab & drawer copy.
  'profiles.templates.newTemplate': { en: 'New template', 'zh-CN': '新建模板' },
  'profiles.templates.listAria': { en: 'Global prompt templates', 'zh-CN': '全局通用模板列表' },
  'profiles.templates.searchPlaceholder': {
    en: 'Search template title, ID, prompt or model…',
    'zh-CN': '搜索模板标题、ID、提示词或模型…',
  },
  'profiles.templates.searchLabel': { en: 'Search global templates', 'zh-CN': '搜索通用模板' },
  'profiles.templates.emptyTitle': { en: 'No global templates yet', 'zh-CN': '暂无全局通用模板' },
  'profiles.templates.emptyHint': {
    en: 'Create cross-profile templates available in every conversation’s + and / menus.',
    'zh-CN': '创建跨角色复用的通用模板，可在所有会话与待命页的 + 和 / 菜单中随时选用。',
  },
  'profiles.templates.emptySearchTitle': { en: 'No matching templates', 'zh-CN': '未找到匹配的通用模板' },
  'profiles.templates.emptySearchHint': {
    en: 'Try adjusting your search keywords.',
    'zh-CN': '请尝试调整搜索关键字。',
  },
  'profiles.templates.slotsBadge': { en: '{count} slots', 'zh-CN': '{count} 个变量' },
  'profiles.templates.autoSendBadge': { en: 'Auto-send', 'zh-CN': '直发' },
  'profiles.templates.notice.savedTitle': { en: 'Template saved', 'zh-CN': '通用模板已保存' },
  'profiles.templates.notice.savedBody': { en: '{label} is now available across all profiles', 'zh-CN': '「{label}」现已在所有角色中可用' },
  'profiles.templates.notice.deletedTitle': { en: 'Template deleted', 'zh-CN': '通用模板已删除' },
  'profiles.templates.notice.deletedBody': { en: 'Template {id} deleted', 'zh-CN': '通用模板 {id} 已删除' },
  'profiles.templates.drawer.newTitle': { en: 'New global template', 'zh-CN': '新建全局通用模板' },
  'profiles.templates.drawer.titleFallback': { en: 'Template details', 'zh-CN': '通用模板详情' },
  'profiles.templates.drawer.field.id': { en: 'Template ID', 'zh-CN': '模板 ID' },
  'profiles.templates.drawer.field.idPlaceholder': {
    en: 'Lowercase letters, digits, hyphens or underscores, e.g. code-review',
    'zh-CN': '小写字母、数字、连字符或下划线，例如 code-review',
  },
  'profiles.templates.drawer.field.label': { en: 'Title', 'zh-CN': '标题' },
  'profiles.templates.drawer.field.labelPlaceholder': {
    en: 'Short title shown in + and / menus (max 24 code points)',
    'zh-CN': '显示在 + 与 / 菜单中的简短标题（≤24 码点）',
  },
  'profiles.templates.drawer.field.model': { en: 'Model preset', 'zh-CN': '模型预设' },
  'profiles.templates.drawer.field.modelHint': {
    en: 'Optional: pre-fills the composer model preset when selected; choose Session (multi-turn) or Temp (next turn only) in the picker.',
    'zh-CN': '可选：选中该模板时自动预填模型预设；可在选择器顶部切换「会话」（多轮持续生效）或「临时」（仅下轮生效）。',
  },
  'profiles.templates.drawer.field.autoSend': { en: 'One-click send', 'zh-CN': '一键发送' },
  'profiles.templates.drawer.field.autoSendLabel': { en: 'Send immediately on click', 'zh-CN': '点击后直接发送' },
  'profiles.templates.drawer.field.autoSendHint': {
    en: 'Sends immediately when draft text is empty and the conversation is ready (staged attachments and references are included).',
    'zh-CN': '勾选后，草稿无文字且会话就绪时点击模板将直接发送，无需再按回车（已挂载的附件和引用会一并发出）。',
  },
  'profiles.templates.drawer.field.autoSendDisabledSlots': {
    en: 'Unavailable while the prompt contains {{...}} variable slots.',
    'zh-CN': '模板正文包含 {{...}} 变量槽位时需先填空，不可开启一键发送。',
  },
  'profiles.templates.drawer.field.prompt': { en: 'Prompt template', 'zh-CN': '模板内容' },
  'profiles.templates.drawer.field.promptPlaceholder': {
    en: 'Enter the prompt template (supports {{slot}} and {{slot@directory|file|model|node|profile}})',
    'zh-CN': '输入模板正文（支持 {{变量}} 及 {{变量@directory|file|model|node|profile}}）',
  },
  'profiles.templates.drawer.syntaxHint': {
    en: 'Slots (type {{ or click Insert variable): {{name}} required · {{name=default}} default · {{name:a|b}} select · {{name?}} optional · {{name@directory|file|model|node|profile}} typed picker (standalone line becomes multiline).',
    'zh-CN': '支持变量填空（输入 {{ 或点击「插入变量」快速插入）：{{名称}} 必填 · {{名称=默认}} 默认值 · {{名称:选项A|选项B}} 单选 · {{名称?}} 可选 · {{名称@directory|file|model|node|profile}} 语义控件（独占一行自动多行输入）。',
  },
  'profiles.templates.drawer.error.idRequired': { en: 'Enter a template ID', 'zh-CN': '请输入模板 ID' },
  'profiles.templates.drawer.error.idInvalid': {
    en: 'Template ID must start with a lowercase letter or digit and use only a-z, 0-9, - or _ (cannot be "new")',
    'zh-CN': '模板 ID 须以小写字母或数字开头，仅允许小写字母、数字、连字符或下划线（且不能为 new）',
  },
  'profiles.templates.drawer.error.idDuplicate': {
    en: 'Template ID "{id}" already exists; choose a unique ID.',
    'zh-CN': '模板 ID「{id}」已存在，请使用其他标识。',
  },
  'profiles.templates.drawer.advancedTitle': {
    en: 'Advanced preset options (model & auto-send)',
    'zh-CN': '高级预设选项（模型绑定与一键发送）',
  },
  'profiles.templates.drawer.advancedConfigured': { en: 'Custom options set', 'zh-CN': '已自定义' },
  'profiles.templates.drawer.advancedDefault': { en: 'Default', 'zh-CN': '默认' },
  'profiles.templates.drawer.delete': { en: 'Delete template', 'zh-CN': '删除模板' },
  'profiles.templates.drawer.save': { en: 'Save template', 'zh-CN': '保存模板' },
  'profiles.templates.drawer.deleteConfirm.body': {
    en: 'Delete global template "{name}"? This action cannot be undone.',
    'zh-CN': '确定删除全局通用模板「{name}」？此操作不可撤销。',
  },
  'profiles.drawer.skills.title': {
    en: 'Available skills allowlist',
    'zh-CN': '可用技能白名单',
  },
  'profiles.drawer.skills.allHint': {
    en: 'This profile may use every available skill without restriction.',
    'zh-CN': '已允许此角色无限制使用系统内所有可用技能。',
  },
  'profiles.drawer.skills.empty': { en: 'No skills loaded', 'zh-CN': '暂无已加载的技能' },
  'profiles.drawer.skills.searchPlaceholder': {
    en: 'Search skills by name, ID or description…',
    'zh-CN': '搜索技能名称、ID 或描述…',
  },
  'profiles.drawer.skills.searchAria': { en: 'Search skills', 'zh-CN': '搜索技能' },
  'profiles.drawer.skills.clearSearch': { en: 'Clear search', 'zh-CN': '清空搜索' },
  'profiles.drawer.skills.noMatches': { en: 'No matching skills', 'zh-CN': '没有匹配的技能' },
  'profiles.drawer.activity.title': { en: 'Activity', 'zh-CN': '近期运行' },
  'profiles.drawer.activity.viewAll': { en: 'View all in Overview', 'zh-CN': '在总览中查看全部' },
  'profiles.drawer.activity.needsAttentionCount': {
    en: 'Needs attention {count}',
    'zh-CN': '需处理 {count}',
  },
  'profiles.drawer.activity.workingCount': { en: 'Working {count}', 'zh-CN': '运行中 {count}' },
  'profiles.drawer.activity.totalCount': { en: 'Total {count}', 'zh-CN': '总会话 {count}' },
  'profiles.drawer.activity.recentListAria': {
    en: 'Recent conversations for this profile',
    'zh-CN': '此角色的近期会话',
  },
  'profiles.drawer.activity.automated': { en: 'Automated', 'zh-CN': '自动化' },
  'profiles.drawer.activity.human': { en: 'Human', 'zh-CN': '人工' },
  'profiles.drawer.activity.empty': {
    en: 'No conversations for this profile yet.',
    'zh-CN': '此角色暂无会话记录。',
  },
  'profiles.drawer.searchSettingsToggle': { en: 'Search settings', 'zh-CN': '搜索设置' },
  'profiles.drawer.searchSettingsPlaceholder': {
    en: 'Search profile settings (model, node, cwd, skills, starters)…',
    'zh-CN': '搜索角色设置项（模型、节点、工作目录、提示词、技能）…',
  },
  'profiles.drawer.searchSettingsAria': { en: 'Search profile settings', 'zh-CN': '搜索角色设置' },
  'profiles.drawer.searchSettingsEmpty': { en: 'No matching profile sections', 'zh-CN': '未找到匹配的角色设置分组' },
  'profiles.drawer.error.idDuplicate': {
    en: 'Profile ID "{id}" already exists; choose a different ID.',
    'zh-CN': '角色 ID「{id}」已存在，请换用其他标识。',
  },
  'profiles.drawer.warn.cwdRelative': {
    en: 'Relative path detected; use an absolute directory path for reliable workspace anchoring.',
    'zh-CN': '当前为相对路径；建议填写绝对目录路径以稳定绑定工作区。',
  },
  'profiles.drawer.warn.nodeOffline': {
    en: 'Node "{id}" is currently offline; new runs will wait or fail until it connects.',
    'zh-CN': '节点「{id}」当前离线；启动新会话时需等待该节点上线。',
  },
  'profiles.drawer.warn.nodeUnknown': {
    en: 'Node "{id}" is not registered in the current catalog.',
    'zh-CN': '节点「{id}」当前未在节点目录中在线注册。',
  },
  'profiles.drawer.overrideTitle': { en: 'Effective model & override chain', 'zh-CN': '生效模型与覆盖来源' },
  'profiles.drawer.overrideEffectiveLabel': { en: 'Effective for new runs', 'zh-CN': '新建会话生效' },
  'profiles.drawer.overrideSourceGlobal': { en: 'Source: Global default', 'zh-CN': '来源：全局默认' },
  'profiles.drawer.overrideSourceProfile': { en: 'Source: Profile binding', 'zh-CN': '来源：角色绑定' },
  'profiles.drawer.overrideUnset': { en: 'Not configured', 'zh-CN': '未设置' },
  'profiles.drawer.advancedTitle': { en: 'Advanced workspace guardrails', 'zh-CN': '高级工作区护栏设置' },
  'profiles.drawer.guardrailOn': { en: 'Restricted to workspace', 'zh-CN': '已限定在工作目录' },
  'profiles.drawer.guardrailOff': { en: 'Unrestricted', 'zh-CN': '不限定' },
  'profiles.drawer.retrySave': { en: 'Retry save', 'zh-CN': '重试保存' },
  'profiles.override.layerGlobal': { en: 'Global', 'zh-CN': '全局' },
  'profiles.override.layerProfile': { en: 'Profile', 'zh-CN': '角色' },
  'profiles.override.layerSession': { en: 'Session', 'zh-CN': '会话' },
  'profiles.override.layerTemp': { en: 'Temporary', 'zh-CN': '临时' },
  'profiles.override.followGlobal': { en: 'Follows global', 'zh-CN': '跟随全局' },
  'profiles.override.activeCount': { en: '{count} active', 'zh-CN': '{count} 个会话生效' },
  'profiles.override.none': { en: 'None', 'zh-CN': '无' },
  'profiles.drawer.delete': { en: 'Delete profile', 'zh-CN': '删除角色' },
  'profiles.drawer.save': { en: 'Save profile', 'zh-CN': '保存角色' },
  'profiles.drawer.deleteConfirm.body': {
    en: 'Delete profile "{name}"? This action cannot be undone.',
    'zh-CN': '确定删除角色「{name}」？此操作不可撤销。',
  },
} satisfies MessageTable
