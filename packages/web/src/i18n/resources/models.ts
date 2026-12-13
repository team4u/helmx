/**
 * Model center display copy (ModelCenter / ModelCard / ModelDetailDrawer /
 * GlobalDefaultsPanel plus the model-center-model pure builders).
 * Owner: the models-nodes partition. Chinese copy is backfilled verbatim from
 * the en/zh translation baseline (b4a611a65); interpolation uses `{param}`.
 */
import type { MessageTable } from '../messages.js'

export const modelsMessages = {
  // Center chrome
  'models.title': { en: 'Models & Credentials Center', 'zh-CN': '模型与凭证中心' },
  'models.refreshCatalog': { en: 'Refresh catalog', 'zh-CN': '刷新目录' },
  'models.refreshCatalogTitle': {
    en: 'Pull the latest model catalog from all providers again',
    'zh-CN': '重新从所有供应商拉取最新模型目录',
  },
  'models.refreshing': { en: 'Refreshing...', 'zh-CN': '刷新中...' },
  'models.addCustomGateway': { en: 'Add custom gateway', 'zh-CN': '添加自定义网关' },
  'models.addCustomGatewayTitle': {
    en: 'Register a custom OpenAI- or Anthropic-compatible model gateway',
    'zh-CN': '登记自定义 OpenAI 或 Anthropic 兼容模型网关',
  },
  'models.viewsAria': { en: 'Model center views', 'zh-CN': '模型中心视图' },
  'models.tab.providers': { en: 'Providers', 'zh-CN': '供应商' },
  'models.tab.defaults': { en: 'Global default', 'zh-CN': '全局默认' },

  // Shared provider status badges and card copy
  'models.configured': { en: 'Configured', 'zh-CN': '已配置' },
  'models.notConfigured': { en: 'Not configured', 'zh-CN': '未配置' },
  'models.dynamicBadge': { en: 'Dynamic', 'zh-CN': '动态' },
  'models.customBadge': { en: 'Custom', 'zh-CN': '自定义' },
  'models.dynamicSyncBadge': { en: 'Dynamic sync', 'zh-CN': '动态同步' },
  'models.cardAria': { en: '{name} provider card', 'zh-CN': '{name} 供应商卡片' },
  'models.cardFallbackDescription': {
    en: 'LLM provider with standard API access.',
    'zh-CN': '支持标准接口调用的大语言模型供应商。',
  },
  'models.moreModels': { en: '{count} more models available', 'zh-CN': '另有 {count} 个可用模型' },
  'models.modelsAvailable': { en: '{count} models available', 'zh-CN': '{count} 个模型可用' },

  // Provider search / filtering / empty state
  'models.searchPlaceholder': {
    en: 'Search provider name, ID or included models...',
    'zh-CN': '搜索供应商名称、ID 或包含的模型...',
  },
  'models.searchAria': { en: 'Search providers', 'zh-CN': '搜索供应商' },
  'models.searchClear': { en: 'Clear search', 'zh-CN': '清除搜索' },
  'models.filterAria': {
    en: 'Filter by provider configuration status',
    'zh-CN': '供应商配置状态筛选',
  },
  'models.emptyTitle': { en: 'No matching providers', 'zh-CN': '未找到匹配的供应商' },
  'models.emptyHint': {
    en: 'No LLM providers match the search; try different keywords or switch the filter.',
    'zh-CN': '没有符合检索条件的大语言模型供应商，请尝试更换关键词或切换筛选状态。',
  },
  'models.resetFilters': { en: 'Reset filters', 'zh-CN': '重置筛选条件' },

  // Notifications (titles/bodies are display copy; raw error text is interpolated)
  'models.notice.catalogRefreshed': { en: 'Model catalog refreshed', 'zh-CN': '模型目录已刷新' },
  'models.notice.catalogRefreshedBody': {
    en: 'Available model list re-synced from all enabled providers.',
    'zh-CN': '已从所有启用的供应商重新同步可用模型清单。',
  },
  'models.notice.catalogRefreshFailed': {
    en: 'Failed to refresh model catalog',
    'zh-CN': '刷新模型目录失败',
  },
  'models.notice.catalogResynced': {
    en: '{name} re-synced the latest model catalog.',
    'zh-CN': '{name} 已重新同步最新模型目录。',
  },
  'models.notice.providerUpdated': {
    en: 'Provider configuration updated',
    'zh-CN': '供应商配置已更新',
  },
  'models.notice.providerUpdatedBody': {
    en: '{providerId} configuration saved successfully.',
    'zh-CN': '{providerId} 配置已成功保存。',
  },
  'models.notice.saveFailed': { en: 'Save failed', 'zh-CN': '保存失败' },
  'models.notice.secretDeleted': { en: 'Secret deleted', 'zh-CN': '密钥已删除' },
  'models.notice.secretDeletedBody': {
    en: 'Local credentials of {name} removed successfully.',
    'zh-CN': '{name} 的本地凭证已成功移除。',
  },
  'models.notice.customCreated': { en: 'Custom gateway added', 'zh-CN': '自定义网关已添加' },
  'models.notice.customCreatedBody': {
    en: '{name} ({id}) saved to providers.json.',
    'zh-CN': '{name}（{id}）已保存到 providers.json。',
  },
  'models.notice.customDeleted': { en: 'Custom gateway deleted', 'zh-CN': '自定义网关已删除' },
  'models.notice.customDeletedBody': {
    en: '{name} removed from providers.json.',
    'zh-CN': '{name} 已从 providers.json 移除。',
  },

  // Global default model status row (compact header strip)
  'models.defaults.notSet': { en: 'Not set', 'zh-CN': '未设置' },
  'models.defaults.currentPrefix': { en: 'Current:', 'zh-CN': '当前生效：' },
  'models.defaults.thinkingLevelSuffix': {
    en: '(thinking level: {level})',
    'zh-CN': '（思考档位：{level}）',
  },
  'models.defaults.compactionCurrentPrefix': {
    en: 'Compaction:',
    'zh-CN': '压缩模型：',
  },
  'models.defaults.unsetHint': {
    en: 'No global default model set; conversations without an explicit model cannot reply properly.',
    'zh-CN': '未设置全局默认模型，未单独指定模型的会话将无法正常回复。',
  },
  'models.defaults.inheritanceChain': {
    en: 'Inheritance chain: session override > Profile model > global default',
    'zh-CN': '继承链：临时覆盖 > Profile 模型 > 全局默认',
  },

  // Detail drawer chrome
  'models.drawer.ariaSelected': {
    en: '{name} details and credentials',
    'zh-CN': '{name} 详情与凭证设置',
  },
  'models.drawer.ariaDefault': {
    en: 'Provider details and credentials',
    'zh-CN': '供应商详情与凭证设置',
  },
  'models.drawer.titleFallback': { en: 'Provider details', 'zh-CN': '供应商详情' },
  'models.drawer.noSelection': { en: 'No provider selected', 'zh-CN': '未选择供应商' },
  'models.drawer.credentialsSection': {
    en: 'Credentials and connection settings',
    'zh-CN': '凭证与连接设置',
  },
  'models.drawer.resyncTitle': {
    en: 'Re-sync the dynamic model catalog of this provider',
    'zh-CN': '重新同步该供应商的动态模型目录',
  },

  // API key field
  'models.apiKey': { en: 'API key', 'zh-CN': 'API 密钥' },
  'models.apiKey.pluginKeyTitle': { en: 'Plugin gateway key', 'zh-CN': '插件网关密钥' },
  'models.apiKey.pluginManaged': {
    en: 'Managed by the configuration of plugin {pluginId}',
    'zh-CN': '由插件 {pluginId} 的配置管理',
  },
  'models.apiKey.pluginManagedHint': {
    en: 'This key is set in the plugin configuration in the plugin center, not stored in the kernel credential vault; filling it in here has no effect.',
    'zh-CN': '该密钥经插件中心对应插件的配置项设置，不存入内核凭据库；在此填写不会生效。',
  },
  'models.plugin.openSettings': {
    en: 'Configure plugin {pluginId}',
    'zh-CN': '前往配置插件 {pluginId}',
  },
  'models.apiKey.placeholderConfigured': {
    en: 'Configured (leave empty to keep unchanged)',
    'zh-CN': '已配置（留空保持不变）',
  },
  'models.apiKey.placeholderEnter': { en: 'Enter API key', 'zh-CN': '请输入 API 密钥' },
  'models.apiKey.secretHint': {
    en: 'The secret is stored encrypted in the system secret stash and injected automatically by the kernel on calls; never exposed to the model.',
    'zh-CN': '密钥密文将安全存储于系统保密箱中，调用时由内核自动注入，不向模型泄露。',
  },

  // Endpoint field
  'models.endpoint': { en: 'Endpoint', 'zh-CN': '服务端点' },
  'models.endpoint.defaultUrlPlaceholder': {
    en: 'https://api.example.com/v1 (empty for default URL)',
    'zh-CN': 'https://api.example.com/v1（留空使用默认地址）',
  },
  'models.endpoint.readOnlyTitle': { en: 'Read-only endpoint', 'zh-CN': '只读端点' },
  'models.endpoint.hintCustom': {
    en: 'For reverse proxies, intranet forwarding endpoints or local inference services.',
    'zh-CN': '用于反向代理、内网转发端点或本地推理服务接口。',
  },
  'models.endpoint.hintPlugin': {
    en: 'This endpoint is managed by the configuration of plugin {pluginId}; change it in that plugin configuration in the plugin center.',
    'zh-CN': '该端点由插件 {pluginId} 的配置管理，请前往插件中心对应插件的配置项修改。',
  },
  'models.endpoint.hintBuiltIn': {
    en: 'This provider endpoint is built in and cannot be changed here.',
    'zh-CN': '该供应商端点为内置固定值，不支持在此修改。',
  },

  // Connectivity test
  'models.test.action': { en: 'Test connection', 'zh-CN': '测试连接' },
  'models.test.testing': { en: 'Testing connection...', 'zh-CN': '正在测试连接...' },
  'models.test.ok': {
    en: 'Provider endpoint reachable and model catalog synced.',
    'zh-CN': '供应商端点连通正常，模型目录同步成功。',
  },
  'models.test.failed': { en: 'Connection failed: {error}', 'zh-CN': '连接失败: {error}' },
  'models.test.latency': { en: '(latency {ms}ms)', 'zh-CN': '（延迟 {ms}ms）' },
  'models.credentials.delete': { en: 'Delete credentials', 'zh-CN': '删除凭证' },
  'models.refresh.cancelled': {
    en: 'Model catalog refresh was cancelled; retry.',
    'zh-CN': '模型目录刷新已取消，请重试。',
  },

  // Model list section (chips interactions)
  'models.models.section': { en: 'Models and routing control', 'zh-CN': '模型清单与路由控制' },
  'models.models.countBadge': {
    en: '{enabled} enabled / {total} models in total',
    'zh-CN': '已启用 {enabled} / 共 {total} 个模型',
  },
  'models.models.hint': {
    en: 'Click a pill to toggle a model; disabled models are marked in the catalog and cannot be picked in conversations.',
    'zh-CN': '点击胶囊药丸切换模型启用状态，未启用的模型将在目录中标记停用，且会话无法选用。',
  },
  'models.models.filterRequiresConfig': {
    en: 'Save credentials or sync the catalog first; preset preview models cannot be toggled before the provider is registered in the catalog.',
    'zh-CN': '请先保存凭证或同步目录；供应商进入目录前，预置预览模型不支持单独开关。',
  },
  'models.models.emptyDynamic': {
    en: 'This dynamic provider can fetch available models via Refresh catalog above.',
    'zh-CN': '该动态供应商可通过上方「刷新目录」拉取可用模型。',
  },
  'models.models.emptyStatic': {
    en: 'This provider has no preset models; the catalog syncs automatically after saving the endpoint.',
    'zh-CN': '该供应商暂未登记预置模型，保存端点配置后将自动同步目录。',
  },
  'models.models.filterPlaceholder': { en: 'Filter models...', 'zh-CN': '过滤模型...' },
  'models.models.filterAria': { en: 'Filter models', 'zh-CN': '过滤模型' },
  'models.models.enableAll': { en: 'Enable all', 'zh-CN': '全部启用' },
  'models.models.enableMatches': { en: 'Enable matches ({count})', 'zh-CN': '启用匹配项（{count}）' },
  'models.models.enableMatchesTitle': {
    en: 'Enable models matching the current filter',
    'zh-CN': '启用当前过滤匹配的模型',
  },
  'models.models.disableAll': { en: 'Disable all', 'zh-CN': '全部停用' },
  'models.models.disableMatches': { en: 'Disable matches ({count})', 'zh-CN': '停用匹配项（{count}）' },
  'models.models.disableMatchesTitle': {
    en: 'Disable models matching the current filter',
    'zh-CN': '停用当前过滤匹配的模型',
  },
  'models.models.selectAria': { en: 'Select enabled models', 'zh-CN': '选择启用的模型' },
  'models.models.noMatches': { en: 'No matching models', 'zh-CN': '未找到匹配的模型' },
  'models.models.chipTitleEnable': {
    en: '{name} ({id}) - click to Enable',
    'zh-CN': '{name} ({id}) - 点击启用',
  },
  'models.models.chipTitleDisable': {
    en: '{name} ({id}) - click to Disable',
    'zh-CN': '{name} ({id}) - 点击停用',
  },
  'models.models.collapseList': { en: 'Collapse list', 'zh-CN': '折叠列表' },
  'models.models.expandAll': { en: 'Expand all', 'zh-CN': '展开全部' },
  'models.models.expandAllHidden': {
    en: 'Expand all ({count} hidden)',
    'zh-CN': '展开全部（省略 {count} 个）',
  },

  // Drawer footer
  'models.saving': { en: 'Saving...', 'zh-CN': '保存中...' },
  'models.saveConfig': { en: 'Save configuration', 'zh-CN': '保存配置' },
  'models.errors.customGatewayEndpointEmpty': {
    en: 'The custom gateway endpoint cannot be empty.',
    'zh-CN': '自定义网关的服务端点不能为空。',
  },
  'models.errors.customGatewayIdRequired': {
    en: 'Enter a gateway ID (lowercase letters, digits, dots, underscores or hyphens).',
    'zh-CN': '请填写网关 ID（小写字母、数字、点、下划线或连字符）。',
  },
  'models.errors.customGatewayIdInvalid': {
    en: 'Gateway ID must start with a lowercase letter or digit and use only a-z, 0-9, ., _, or - (max 64 chars).',
    'zh-CN': '网关 ID 须以小写字母或数字开头，仅允许 a-z、0-9、.、_、-（最多 64 字符）。',
  },
  'models.errors.customGatewayIdDuplicate': {
    en: 'Provider ID "{id}" already exists.',
    'zh-CN': '供应商 ID「{id}」已存在。',
  },
  'models.errors.customGatewayUrlInvalid': {
    en: 'Endpoint must be an http:// or https:// URL.',
    'zh-CN': '服务端点必须是 http:// 或 https:// 地址。',
  },
  'models.errors.customGatewayModelsRequired': {
    en: 'Provide at least one model ID (one per line or comma-separated).',
    'zh-CN': '请至少填写一个模型 ID（每行一个或用逗号分隔）。',
  },
  'models.custom.drawerTitle': { en: 'New custom gateway', 'zh-CN': '新建自定义网关' },
  'models.custom.idLabel': { en: 'Gateway ID', 'zh-CN': '网关 ID' },
  'models.custom.idPlaceholder': { en: 'e.g. local-vllm', 'zh-CN': '例如 local-vllm' },
  'models.custom.labelLabel': { en: 'Display name', 'zh-CN': '显示名称' },
  'models.custom.labelPlaceholder': { en: 'Optional friendly name', 'zh-CN': '可选显示名称' },
  'models.custom.protocolLabel': { en: 'Protocol', 'zh-CN': '接口协议' },
  'models.custom.protocolOpenai': { en: 'OpenAI-compatible', 'zh-CN': 'OpenAI 兼容协议' },
  'models.custom.protocolAnthropic': { en: 'Anthropic-compatible', 'zh-CN': 'Anthropic 兼容协议' },
  'models.custom.modelsLabel': { en: 'Exposed model IDs', 'zh-CN': '暴露模型 ID 列表' },
  'models.custom.modelsPlaceholder': {
    en: 'One model ID per line or comma-separated, e.g.\nqwen2.5-72b\ndeepseek-r1',
    'zh-CN': '每行一个或逗号分隔，例如：\nqwen2.5-72b\ndeepseek-r1',
  },
  'models.custom.modelsHint': {
    en: 'Model IDs served by this custom gateway (saved to providers.json).',
    'zh-CN': '该自定义网关提供的模型 ID 清单（保存至 providers.json）。',
  },
  'models.custom.createAction': { en: 'Create gateway', 'zh-CN': '创建网关' },
  'models.custom.deleteAction': { en: 'Delete gateway', 'zh-CN': '删除网关' },
  'models.custom.deleteConfirmTitle': { en: 'Delete custom gateway', 'zh-CN': '确认删除自定义网关' },
  'models.custom.deleteConfirmBody': {
    en: 'Delete custom gateway {name}? Models exposed by this gateway will no longer be available.',
    'zh-CN': '确定删除自定义网关 {name} 吗？删除后该网关提供的模型将不再可用。',
  },

  // Delete-credentials confirmation dialog
  'models.confirm.title': { en: 'Confirm credential deletion', 'zh-CN': '确认删除凭证' },
  'models.confirm.body': {
    en: 'Delete the local credentials of {name}? Conversations without another configured key will lose access to this provider.',
    'zh-CN': '确定要删除 {name} 的本地密钥凭据吗？删除后未单独配置其他密钥的会话将无法访问此供应商。',
  },
  'models.confirm.thisProvider': { en: 'This provider', 'zh-CN': '该供应商' },
  'models.confirm.confirm': { en: 'Confirm deletion', 'zh-CN': '确认删除' },

  // Global defaults panel form
  'models.defaults.section': { en: 'Global model rules', 'zh-CN': '全局模型规则' },
  'models.defaults.inheritanceHelp': {
    en: 'The inheritance chain for new conversations: session override > Profile model > this global default. Switching applies immediately to every conversation without an explicit model override.',
    'zh-CN': '新会话的继承链：会话临时覆盖 > Profile 模型 > 此处全局默认。切换后对所有未显式覆盖模型的会话即时生效。',
  },
  'models.defaults.modelLabel': { en: 'Default model', 'zh-CN': '默认模型' },
  'models.defaults.modelAria': { en: 'Global default model', 'zh-CN': '全局默认模型' },
  'models.defaults.modelHint': {
    en: 'Selectable models come from the catalogs of all configured and available providers.',
    'zh-CN': '可供选择的模型来自所有已配置且可用的供应商目录。',
  },
  'models.defaults.compactionLabel': { en: 'Compaction model', 'zh-CN': '压缩模型' },
  'models.defaults.compactionAria': { en: 'Global compaction model', 'zh-CN': '全局压缩模型' },
  'models.defaults.compactionHint': {
    en: 'Model used for context compaction summaries. If unset, uses the conversation\'s current model.',
    'zh-CN': '用于上下文压缩摘要的模型；未设置时使用当前会话的模型。',
  },
  'models.defaults.compactionOptionUnset': {
    en: 'Not set (use current conversation model)',
    'zh-CN': '未设置（使用当前会话模型）',
  },
  'models.defaults.save': { en: 'Save global defaults', 'zh-CN': '保存全局默认' },
  'models.defaults.reset': { en: 'Reset', 'zh-CN': '重置' },
  'models.defaults.perModelTitle': { en: 'Per-model thinking defaults', 'zh-CN': '按模型思考默认' },
  'models.defaults.perModelHelp': {
    en: 'Thinking level defaults for specific models. Resolution order: session override > per-model default > Profile > global default; levels clamp to each model\'s capabilities.',
    'zh-CN': '为特定模型设置思考档位默认。解析顺序：会话临时覆盖 > 按模型默认 > Profile > 全局默认；最终按模型能力收敛。',
  },
  'models.defaults.perModelAdd': { en: 'Add model default', 'zh-CN': '添加模型默认' },
  'models.defaults.perModelEmpty': { en: 'No per-model defaults set.', 'zh-CN': '未设置按模型默认。' },
  'models.defaults.perModelPick': { en: 'Select a model', 'zh-CN': '选择模型' },
  'models.defaults.perModelAria': { en: 'Per-model thinking default model', 'zh-CN': '按模型默认的模型' },
  'models.defaults.perModelClear': { en: 'Clear entry', 'zh-CN': '清空条目' },
  'models.defaults.perModelRemove': { en: 'Remove this entry', 'zh-CN': '移除该条目' },
  'models.defaults.perModelDuplicate': {
    en: 'Duplicate model entries for {model}',
    'zh-CN': '{model} 存在重复条目',
  },
  'models.defaults.perModelMissingLevel': {
    en: 'Set a thinking level for {model}',
    'zh-CN': '请为 {model} 选择思考档位',
  },
  'models.defaults.noticeUpdated': {
    en: 'Global default model updated',
    'zh-CN': '全局默认模型已更新',
  },
  'models.defaults.noticeSetTo': { en: 'Set to {model}', 'zh-CN': '已设置为 {model}' },
  'models.defaults.noticeCompactionSetTo': {
    en: 'Compaction model set to {model}',
    'zh-CN': '压缩模型已设置为 {model}',
  },
  'models.defaults.noticeCleared': {
    en: 'Global default model cleared',
    'zh-CN': '已清除全局默认模型',
  },

  'models.defaults.optionUnset': {
    en: 'Not set (inherits system baseline)',
    'zh-CN': '未设置（继承系统基线）',
  },

  // Merged-provider runtime copy (buildMergedProviders)
  'models.catalog.dynamicDescription': {
    en: 'LLM provider with dynamic model catalog refresh.',
    'zh-CN': '支持动态模型目录刷新的大语言模型供应商。',
  },
  'models.catalog.providerDescription': {
    en: '{name} model provider.',
    'zh-CN': '{name} 模型供应商。',
  },
  'models.gatewayDynamicDescription': {
    en: 'Model gateway registered dynamically at runtime.',
    'zh-CN': '运行时动态注册的模型网关。',
  },

  // Runtime model tags (buildMergedProviders + preset tables)
  'models.tag.thinking': { en: 'Thinking models', 'zh-CN': '思考模型' },
  'models.tag.context': { en: '{size} context', 'zh-CN': '{size} 上下文' },
  'models.tag.hybridReasoning': { en: 'Hybrid reasoning', 'zh-CN': '混合推理' },
  'models.tag.code': { en: 'Code', 'zh-CN': '代码' },
  'models.tag.generalFoundation': { en: 'General-purpose foundation', 'zh-CN': '全能基座' },
  'models.tag.fastResponse': { en: 'Fast response', 'zh-CN': '极速响应' },
  'models.tag.lightweight': { en: 'Lightweight', 'zh-CN': '轻量' },
  'models.tag.multimodal': { en: 'Multimodal', 'zh-CN': '多模态' },
  'models.tag.highIntelligence': { en: 'High intelligence', 'zh-CN': '高智能' },
  'models.tag.greatValue': { en: 'Great value', 'zh-CN': '高性价比' },
  'models.tag.fast': { en: 'Fast', 'zh-CN': '极速' },
  'models.tag.deepReasoning': { en: 'Deep reasoning', 'zh-CN': '深度推理' },
  'models.tag.mathLogic': { en: 'Math and logic', 'zh-CN': '数学逻辑' },
  'models.tag.lightweightReasoning': { en: 'Lightweight reasoning', 'zh-CN': '轻量推理' },
  'models.tag.deepThinking': { en: 'Deep thinking', 'zh-CN': '深度思考' },
  'models.tag.reinforcementLearning': {
    en: 'Reinforcement learning',
    'zh-CN': '强化学习',
  },
  'models.tag.generalConversation': { en: 'General conversation', 'zh-CN': '通用对话' },
  'models.tag.veryLongContext': { en: 'Very long context', 'zh-CN': '超长上下文' },
  'models.tag.lowLatency': { en: 'Low latency', 'zh-CN': '低延迟' },
  'models.tag.flagshipFoundation': { en: 'Flagship foundation', 'zh-CN': '旗舰基座' },
  'models.tag.codeGeneration': { en: 'Code generation', 'zh-CN': '代码生成' },
  'models.tag.edgeFast': { en: 'Edge-fast', 'zh-CN': '端侧极速' },
  'models.tag.ultraLowLatency': { en: 'Ultra-low latency', 'zh-CN': '超低延迟' },
  'models.tag.fastInference': { en: 'Fast inference', 'zh-CN': '极速推理' },

  // Static preset provider metadata (buildDefaultProviders)
  'models.preset.anthropic.description': {
    en: 'Frontier Claude models with very long context windows and deep reasoning.',
    'zh-CN': 'Claude 系列前沿模型，支持超长上下文窗口与深度逻辑推理。',
  },
  'models.preset.openai.description': {
    en: 'GPT-4o and o1/o3 deep reasoning models with top-tier general-purpose capabilities.',
    'zh-CN': 'GPT-4o 与 o1/o3 深度推理大模型，行业顶级通用基座能力。',
  },
  'models.preset.deepseek.description': {
    en: 'DeepSeek foundation models and the full-strength R1 reinforcement learning reasoner at extreme value.',
    'zh-CN': '深度求索通用基座与 R1 满血强化学习推理大模型，极致高性价比。',
  },
  'models.preset.gemini.description': {
    en: 'Native multimodal models with million-token context and native tool calling.',
    'zh-CN': '原生多模态大模型，支持百万级超长上下文与原生工具调用。',
  },
  'models.preset.ollama.description': {
    en: 'Self-hosted local model platform providing zero-dependency inference through a local daemon.',
    'zh-CN': '本地私有化大模型运行平台，通过本地守护进程提供零外部依赖推理服务。',
  },
  'models.preset.openrouter.description': {
    en: 'Unified gateway aggregating hundreds of global model providers with smart routing and elastic scheduling.',
    'zh-CN': '聚合全球数百家模型供应商的统一网关，支持智能路由与模型弹性调度。',
  },
  'models.preset.mistral.description': {
    en: 'Top European open-source and commercial model series with strong multilingual and reasoning skills.',
    'zh-CN': '欧洲顶级开源与商业大模型系列，兼具优秀的多语言与逻辑推理能力。',
  },
  'models.preset.groq.description': {
    en: 'Ultra-high-throughput inference on proprietary LPU chips, hundreds of tokens per second at very low latency.',
    'zh-CN': '基于自研 LPU 芯片的超高吞吐推理加速平台，数百 Token/s 极低延迟响应。',
  },

  // Guided setup, search, override chain, validation & remediation
  'models.guide.ariaLabel': { en: 'Provider setup checklist', 'zh-CN': '模型配置向导步骤' },
  'models.guide.stepProvider': { en: '1. Provider', 'zh-CN': '1. 选供应商' },
  'models.guide.stepConnection': { en: '2. Connection', 'zh-CN': '2. 填连接与密钥' },
  'models.guide.stepModels': { en: '3. Test & Sync', 'zh-CN': '3. 测连并拉取模型' },
  'models.guide.stepDefault': { en: '4. Set default', 'zh-CN': '4. 设为全局默认' },
  'models.guide.currentBadge': { en: 'Current', 'zh-CN': '当前步骤' },

  'models.test.saveAndTest': { en: 'Save & test', 'zh-CN': '保存并测试连接' },
  'models.test.saveCredentialsToTest': {
    en: 'Save credentials or gateway settings first to run a server-verified connection test against the configured provider.',
    'zh-CN': '请先保存 API Key 或网关配置，随后即可对该已配置供应商执行只读连接测试。',
  },
  'models.test.badgeReachable': { en: 'Catalog reachable', 'zh-CN': '目录可达' },
  'models.test.badgeUnreachable': { en: 'Unreachable', 'zh-CN': '网络不可达' },
  'models.test.badgeAuthOk': { en: 'Auth OK', 'zh-CN': '认证通过' },
  'models.test.badgeAuthFailed': { en: 'Auth failed', 'zh-CN': '认证失败' },
  'models.test.badgeAuthNone': { en: 'Auth n/a', 'zh-CN': '无鉴权/未检验' },
  'models.test.badgeModelsCount': { en: '{count} models listed', 'zh-CN': '目录返回 {count} 个模型' },
  'models.test.badgeModelsMatched': {
    en: '{matched}/{total} configured matched ({remote} listed)',
    'zh-CN': '已匹配配置模型 {matched}/{total}（远端共 {remote} 个）',
  },
  'models.test.badgeUnsupported': { en: 'Protocol catalog unsupported', 'zh-CN': '协议不支持目录测连' },
  'models.test.okWithCount': {
    en: 'Connected; {count} models available',
    'zh-CN': '连接测试成功，当前有 {count} 个可用模型',
  },
  'models.test.staticUnsupportedHint': {
    en: 'This built-in preset uses a static catalog; the backend does not expose a live probe endpoint for it. Save credentials directly and enable models below.',
    'zh-CN': '该内置预设使用静态模型目录，后端暂不提供通用探活接口；可直接保存凭据并在下方启用模型。',
  },
  'models.test.customReadinessHint': {
    en: 'Custom gateways validate the endpoint URL and model IDs locally before saving; the backend refresh endpoint only supports dynamic providers.',
    'zh-CN': '自定义网关会在保存前校验端点 URL 与模型列表格式；后端动态刷新仅适用于动态供应商。',
  },

  'models.errors.apiKeyWhitespaceOnly': {
    en: 'API key cannot consist only of whitespace characters.',
    'zh-CN': 'API Key 不能仅包含空白字符。',
  },
  'models.errors.apiKeyWhitespaceTrimHint': {
    en: 'Leading or trailing whitespace detected; it will be trimmed on save.',
    'zh-CN': '检测到首尾空白字符，保存时会自动去除。',
  },

  'models.remediation.notConfigured': {
    en: 'Save a credential or configure this gateway first; connection probing is restricted to configured providers.',
    'zh-CN': '请先保存凭据或启用网关配置；测连仅限已配置的供应商。',
  },
  'models.remediation.staticRefresh': {
    en: 'Static presets cannot fetch live remote models from the server; edit custom gateways or use a dynamic provider.',
    'zh-CN': '静态预设供应商不支持服务端动态拉取列表；请使用内置静态模型，或切换到动态供应商 / 自定义网关。',
  },
  'models.remediation.auth': {
    en: 'Check whether the API key is expired, lacks permissions, or needs to be re-saved.',
    'zh-CN': '请检查 API Key 是否正确、未过期或具备对应权限后重试。',
  },
  'models.remediation.endpoint': {
    en: 'Verify the endpoint URL, protocol prefix (http/https), and network reachability.',
    'zh-CN': '请核对端点地址（含 http/https 协议）及当前网络连通性。',
  },
  'models.remediation.conflict': {
    en: 'Another gateway or setting already uses this ID or conflicts with existing rules.',
    'zh-CN': '存在重复标识或冲突规则，请检查输入项后重新提交。',
  },
  'models.retryAction': { en: 'Retry', 'zh-CN': '重试' },

  'models.drawer.defaultModelTitle': { en: 'Global default model', 'zh-CN': '全局默认模型' },
  'models.drawer.currentGlobalDefault': {
    en: 'Current: {model}',
    'zh-CN': '当前默认: {model}',
  },
  'models.drawer.defaultSelectAria': {
    en: 'Select model to set as global default',
    'zh-CN': '选择要设为全局默认的模型',
  },
  'models.drawer.setDefaultAction': { en: 'Set as default', 'zh-CN': '设为默认' },
  'models.drawer.openDefaultsLink': { en: 'All defaults', 'zh-CN': '前往全局默认设置' },

  'models.defaults.searchPlaceholder': {
    en: 'Search default model, compaction, thinking rules…',
    'zh-CN': '搜索默认模型、压缩模型、思考规则、覆盖层…',
  },
  'models.defaults.searchAria': { en: 'Search global defaults', 'zh-CN': '搜索全局默认设置' },
  'models.defaults.searchEmptyTitle': { en: 'No matching settings', 'zh-CN': '未找到匹配的设置项' },
  'models.defaults.searchEmptyHint': {
    en: 'Try keywords like default, compaction, thinking, or override.',
    'zh-CN': '可尝试搜索：默认模型、压缩、思考级别或覆盖链。',
  },
  'models.defaults.overrideTitle': {
    en: 'Effective model & override precedence',
    'zh-CN': '生效模型与覆盖优先级',
  },
  'models.defaults.effectiveLabel': { en: 'Effective result', 'zh-CN': '当前生效' },
  'models.defaults.sourceGlobal': { en: 'Source: Global default', 'zh-CN': '来源：全局默认' },
  'models.defaults.sourceProfile': { en: 'Source: Profile ({name})', 'zh-CN': '来源：角色覆盖（{name}）' },
  'models.defaults.previewProfileLabel': {
    en: 'Preview effective result for profile',
    'zh-CN': '按角色预览最终生效值',
  },
  'models.defaults.previewAllProfiles': {
    en: 'Global baseline (no specific profile)',
    'zh-CN': '全局基线（不指定角色）',
  },
  'models.defaults.inheritGlobalTag': {
    en: 'Follows global default',
    'zh-CN': '继承全局默认',
  },
  'models.defaults.profileSummaryCount': {
    en: '{overridden} of {total} profiles pinned',
    'zh-CN': '{overridden}/{total} 个角色独立指定',
  },
  'models.defaults.activeCount': {
    en: '{count} conversations',
    'zh-CN': '{count} 个会话中生效',
  },
  'models.defaults.advancedTitle': {
    en: 'Advanced defaults (compaction & per-model thinking)',
    'zh-CN': '高级设置（上下文压缩模型与按模型思考级别）',
  },
  'models.defaults.advancedSummaryCompaction': {
    en: 'Compaction configured',
    'zh-CN': '已配压缩模型',
  },
  'models.defaults.advancedSummaryRules': {
    en: '{count} per-model rules',
    'zh-CN': '{count} 条模型思考规则',
  },
  'models.defaults.advancedSummaryDefault': { en: 'Standard', 'zh-CN': '默认策略' },

  'models.override.layerGlobal': { en: 'Global', 'zh-CN': '全局' },
  'models.override.layerProfile': { en: 'Profile', 'zh-CN': '角色' },
  'models.override.layerSession': { en: 'Session', 'zh-CN': '会话' },
  'models.override.layerTemp': { en: 'Temporary', 'zh-CN': '临时' },
  'models.override.none': { en: 'None', 'zh-CN': '无' },
} satisfies MessageTable
