/**
 * Composer / standby pane / ask dock / context usage display copy.
 * Owner: the composer partition.
 *
 * zh-CN copy for strings that existed before the en migration baseline
 * (b4a611a65) is backfilled verbatim from that commit; new strings follow the
 * project glossary. Execution copy (thrown errors, API bodies, errorText
 * output) intentionally stays out of this table.
 */
import type { MessageTable } from '../messages.js'

export const composerMessages = {
  // ---- Standby pane chrome & states ----
  'composer.standby.newTopic': { en: 'Start new topic', 'zh-CN': '开始新话题' },
  'composer.standby.profileLoadFailed': { en: 'Profile info failed to load: {error}', 'zh-CN': '角色信息加载失败：{error}' },
  'composer.standby.loadingProfile': { en: 'Loading profile info…', 'zh-CN': '正在加载角色信息…' },
  'composer.standby.profileMissing': { en: 'Profile {profileId} does not exist or was deleted', 'zh-CN': '角色 {profileId} 不存在或已删除' },
  'composer.standby.goToProfiles': { en: 'Go to profile center', 'zh-CN': '前往角色中心' },
  'composer.standby.notHumanSelectable': {
    en: 'This profile does not support manual new conversations (resident profiles are managed by their owning plugin)',
    'zh-CN': '该角色不支持手动新建对话（常驻角色由其托管插件管理）',
  },
  'composer.standby.heading': { en: 'What would you like to work on?', 'zh-CN': '今天想做什么？' },
  'composer.standby.introHint': {
    en: 'Your first message creates the conversation',
    'zh-CN': '发送首条消息后创建会话',
  },
  'composer.standby.noModelsTitle': {
    en: 'No available models configured yet',
    'zh-CN': '尚未配置可用模型',
  },
  'composer.standby.noModelsHint': {
    en: 'Configure at least one provider API key or custom gateway before sending your first message.',
    'zh-CN': '发送首条消息前，请先至少配置一个模型供应商密钥或自定义网关。',
  },
  'composer.standby.configureModels': {
    en: 'Open Models & credentials',
    'zh-CN': '前往配置模型与凭据',
  },
  'composer.standby.noDefaultModelTitle': {
    en: 'No default model selected yet',
    'zh-CN': '尚未选择默认模型',
  },
  'composer.standby.noDefaultModelHint': {
    en: 'Pick a model in the composer below for this topic, or set a global default in Models.',
    'zh-CN': '可先在下方输入框左下角为本次话题选择模型，或前往模型中心设置全局默认模型。',
  },
  'composer.standby.setDefaultModel': {
    en: 'Set default model',
    'zh-CN': '前往设置默认模型',
  },
  'composer.standby.noModelSelectedTitle': {
    en: 'Select a model before sending',
    'zh-CN': '请先选择模型再发送',
  },
  'composer.standby.noModelSelectedError': {
    en: 'No model is configured for this topic yet. Pick a model below or set a global default in Models.',
    'zh-CN': '当前话题尚未配置模型。请先在左下角选择模型，或前往模型中心设置全局默认模型。',
  },
  'composer.standby.sentInBackgroundTitle': { en: 'Sent and conversation created', 'zh-CN': '已发送并创建会话' },
  'composer.standby.sentInBackgroundBody': { en: 'First message sent to conversation #{id}', 'zh-CN': '首条消息已发送到会话 #{id}' },
  'composer.standby.attachmentRejectedTitle': { en: 'Attachment cannot be staged: {name}', 'zh-CN': '附件无法暂存：{name}' },
  'composer.standby.unnamedFile': { en: 'Unnamed file', 'zh-CN': '未命名文件' },
  'composer.draft.handleBeforeStarter': {
    en: 'Handle the current draft before picking a starter',
    'zh-CN': '请先处理当前草稿，再选择引导词',
  },
  'composer.draft.clearTextBeforeTemplate': {
    en: 'Clear or select existing text before opening a template with variables',
    'zh-CN': '请先清空或全选当前正文，再启用带变量的引导模板',
  },
  'composer.command.draftPreserved': {
    en: 'Finish or clear the current draft before inserting {command}',
    'zh-CN': '当前输入框已有未发送草稿，请先发送或清空后再使用 {command}',
  },
  'composer.standby.newDraftStartedTitle': { en: 'New draft started', 'zh-CN': '已开始新草稿' },
  'composer.standby.newDraftStartedBody': { en: 'Just keep typing the new first message', 'zh-CN': '继续输入新的首条消息即可' },
  'composer.standby.needsConversationTitle': { en: '{command} requires an existing conversation', 'zh-CN': '{command} 需要已有会话' },
  'composer.standby.needsConversationBody': {
    en: 'Send the first message to create a conversation before using this command',
    'zh-CN': '请先发送首条消息创建会话后再使用该命令',
  },
  'composer.standby.defaultEnvHasDraftTitle': { en: 'The default environment already has another draft', 'zh-CN': '默认环境已有其他草稿' },
  'composer.standby.defaultEnvHasDraftBody': {
    en: 'Draft not overwritten; it stays at its original environment coordinates',
    'zh-CN': '未覆盖该草稿；当前草稿仍保留在原环境坐标',
  },
  'composer.standby.switchProfileAria': { en: 'Switch profile (current: {name})', 'zh-CN': '切换角色（当前：{name}）' },
  'composer.standby.switchProfileTitleWithShortcut': { en: 'Switch profile ({shortcut})', 'zh-CN': '切换角色（{shortcut}）' },
  'composer.standby.switchProfileHeader': { en: 'Switch profile', 'zh-CN': '切换角色' },
  'composer.standby.searchProfilesAria': { en: 'Search profiles', 'zh-CN': '搜索角色' },
  'composer.standby.searchProfilesPlaceholder': { en: 'Search profiles…', 'zh-CN': '搜索角色…' },
  'composer.standby.noMatchingProfiles': { en: 'No matching profiles', 'zh-CN': '没有匹配的角色' },
  'composer.standby.switchProfileTargetOccupiedTitle': {
    en: 'Target profile already has an unsent draft',
    'zh-CN': '目标角色已有未发送的草稿',
  },
  'composer.standby.switchProfileTargetOccupiedBody': {
    en: 'Existing draft not overwritten; your previous draft remains preserved under the original profile',
    'zh-CN': '未覆盖该草稿；原草稿仍保留在原角色下',
  },
  'composer.standby.shortcutsAria': { en: 'Quick actions', 'zh-CN': '快捷操作' },
  'composer.standby.shortcutSearch': { en: 'Global search', 'zh-CN': '全局搜索' },
  'composer.standby.shortcutCommands': { en: 'Commands & skills', 'zh-CN': '命令与技能' },
  'composer.standby.shortcutAll': { en: 'All shortcuts', 'zh-CN': '全部快捷键' },
  'composer.standby.fixEnvFirst': { en: 'Fix the starting environment first', 'zh-CN': '请先修正起始环境' },
  'composer.standby.sendFailedRetryTitle': { en: 'Send failed; retry available (conversation created)', 'zh-CN': '发送失败，可重试（会话已创建）' },
  'composer.standby.createFailedTitle': { en: 'Failed to create conversation; draft preserved', 'zh-CN': '创建会话失败，草稿已保留' },

  // ---- Standby composer: anchored banner / attachments / textarea / send ----
  'composer.standby.anchoredNotice': {
    en: 'Conversation #{id} created: starting environment is locked with it; you can still adjust the model, text, or attachments and retry',
    'zh-CN': '已创建会话 #{id}：起始环境已随会话锁定，仍可调整模型、正文或附件后重试',
  },
  'composer.standby.startOver': { en: 'Start over', 'zh-CN': '重新开始' },
  'composer.standby.startOverHint': {
    en: 'Detach this conversation and start a fresh draft',
    'zh-CN': '解除当前会话绑定并重新开始草稿',
  },
  'composer.standby.openCreatedInPanel': { en: 'Open the created conversation in this panel', 'zh-CN': '在当前面板查看已创建的会话' },
  'composer.standby.viewConversation': { en: 'View conversation', 'zh-CN': '查看会话' },
  'composer.standby.attachmentPending': { en: 'Pending', 'zh-CN': '待发送' },
  'composer.standby.attachmentUploaded': { en: 'Uploaded', 'zh-CN': '已上传' },
  'composer.standby.removeAttachmentTitle': { en: 'Remove attachment {name}', 'zh-CN': '移除附件 {name}' },
  'composer.fileRef.removeTitle': { en: 'Remove reference {name}', 'zh-CN': '移除引用 {name}' },
  'composer.standby.firstMessageAria': { en: 'Type the first message to {name}', 'zh-CN': '向 {name} 输入首条消息' },
  'composer.standby.placeholderMobile': { en: 'Type a message to start a new topic…', 'zh-CN': '输入消息开始新话题…' },
  'composer.standby.placeholder': {
    en: 'Describe a task or paste an attachment ({modV})',
    'zh-CN': '描述任务，或用 {modV} 粘贴附件',
  },
  'composer.standby.sendTitle': { en: 'Send (Enter); the conversation is created on first send', 'zh-CN': '发送 (Enter)；会话将在首次发送时创建' },
  'composer.standby.sendTitleMobile': { en: 'Send; the conversation is created on first send', 'zh-CN': '发送；会话将在首次发送时创建' },
  'composer.standby.sendingAria': { en: 'Sending', 'zh-CN': '发送中' },

  // ---- Composer unified + menu ----
  'composer.plusMenu.aria': { en: 'More actions and attachments', 'zh-CN': '更多操作与附件' },
  'composer.plusMenu.title': { en: 'Attachments and modes ({shortcut})', 'zh-CN': '附件与模式 ({shortcut})' },
  'composer.plusMenu.titleMobile': { en: 'Attachments and modes', 'zh-CN': '附件与模式' },
  'composer.plusMenu.upload': { en: 'Upload attachment', 'zh-CN': '上传附件' },
  'composer.plusMenu.startersHeading': { en: 'Prompt templates', 'zh-CN': '引导模板' },
  'composer.plusMenu.profileTemplatesHeading': { en: 'Profile templates', 'zh-CN': '角色模板' },
  'composer.plusMenu.globalTemplatesHeading': { en: 'Global templates', 'zh-CN': '通用模板' },
  'composer.plusMenu.slashSearchHint': { en: '/ search', 'zh-CN': '/ 搜索' },
  'composer.plusMenu.slashSearchTitle': {
    en: 'Type / to search all templates and commands',
    'zh-CN': '输入 / 搜索全部模板与命令',
  },
  'composer.plusMenu.manageTemplatesShort': { en: 'Manage', 'zh-CN': '管理' },
  'composer.plusMenu.manageTemplatesTitle': { en: 'Manage prompt templates', 'zh-CN': '管理通用模板' },
  'composer.plusMenu.manageTemplatesItem': { en: 'Manage prompt templates', 'zh-CN': '管理提示模板' },
  'composer.starter.slotsCount': { en: '{count} slots', 'zh-CN': '{count} 个变量' },
  'composer.starter.autoSendBadge': { en: 'Auto-send', 'zh-CN': '直发' },

  // ---- Interactive template slot composer ----
  'composer.template.badge': { en: 'Template', 'zh-CN': '模板填空' },
  'composer.template.editAsText': { en: 'Edit as text', 'zh-CN': '自由编辑' },
  'composer.template.editAsTextTitle': {
    en: 'Switch to plain text editor and keep filled content',
    'zh-CN': '切换为普通文本编辑并保留已填内容',
  },
  'composer.template.clear': { en: 'Clear template', 'zh-CN': '清除模板' },
  'composer.template.optionalTag': { en: 'optional', 'zh-CN': '可选' },
  'composer.template.requiredMissing': { en: 'Fill in "{name}" before sending', 'zh-CN': '请先填写「{name}」' },
  'composer.template.regionAria': { en: 'Template slot editor', 'zh-CN': '模板变量填空编辑区' },
  'composer.template.presetSkippedTitle': {
    en: 'Template model preset not applied',
    'zh-CN': '未应用模板模型预设',
  },
  'composer.template.presetSkippedBody': {
    en: 'Template model presets can only be staged while the conversation is idle',
    'zh-CN': '模板模型预设仅可在会话空闲时预填，请稍后再选择或手动切换模型',
  },

  // ---- Composer placeholder (pure model) ----
  'composer.placeholder.idleMobile': { en: 'Type a message…', 'zh-CN': '输入消息…' },
  'composer.placeholder.idle': {
    en: 'Type a message; / for commands and skills, {modV} to paste attachments',
    'zh-CN': '输入消息；/ 命令与技能，{modV} 粘贴附件',
  },
  'composer.placeholder.workingMobile': { en: 'Steer or queue instructions…', 'zh-CN': '插话或排队指令…' },
  'composer.placeholder.working': {
    en: 'Add notes or type the next instruction (Enter steers · {modEnter} queues)',
    'zh-CN': '补充说明或输入下一条指令（Enter 插话引导 · {modEnter} 排队发送）',
  },

  // ---- Send / stop controls (busy steering & queueing) ----
  'composer.sendControls.updateWorkingHint': {
    en: 'Update and regenerate (overwrites this message and everything after it and stops the current execution)',
    'zh-CN': '更新并重新生成（将覆盖此条及后续对话并停止当前执行）',
  },
  'composer.sendControls.updateWorkingTitle': {
    en: 'Update and regenerate (overwrites this message and everything after it and stops the current execution) (Enter)',
    'zh-CN': '更新并重新生成（将覆盖此条及后续对话并停止当前执行） (Enter)',
  },
  'composer.sendControls.updateHint': {
    en: 'Update and regenerate (overwrites this message and everything after it)',
    'zh-CN': '更新并重新生成（将覆盖此条及后续对话）',
  },
  'composer.sendControls.updateTitle': {
    en: 'Update and regenerate (overwrites this message and everything after it) (Enter)',
    'zh-CN': '更新并重新生成（将覆盖此条及后续对话） (Enter)',
  },
  'composer.sendControls.updateShort': { en: 'Update and regenerate', 'zh-CN': '更新并重新生成' },
  'composer.sendControls.sendTitle': { en: 'Send (Enter); Shift+Enter for a newline', 'zh-CN': '发送 (Enter)；Shift+Enter 换行' },
  'composer.sendControls.uploading': { en: 'Uploading ({count})', 'zh-CN': '上传中 ({count})' },
  'composer.sendControls.send': { en: 'Send', 'zh-CN': '发送' },
  'composer.sendControls.stopExecution': { en: 'Stop the current execution', 'zh-CN': '停止当前执行' },
  'composer.sendControls.stopExecutionTitle': { en: 'Stop the current execution (Esc × 2)', 'zh-CN': '停止当前执行 (Esc × 2)' },
  'composer.sendControls.steer': { en: 'Steer', 'zh-CN': '插话引导' },
  'composer.sendControls.steerShort': { en: 'Steer', 'zh-CN': '插话' },
  'composer.sendControls.queueSend': { en: 'Queue send', 'zh-CN': '排队发送' },
  'composer.sendControls.steerHint': { en: 'Inject at the next step boundary', 'zh-CN': '下一个步骤边界注入' },
  'composer.sendControls.steerHintEnter': { en: 'Inject at the next step boundary (Enter)', 'zh-CN': '下一个步骤边界注入（Enter）' },
  'composer.sendControls.queueHint': { en: 'Handle after the current turn ends', 'zh-CN': '当前回合结束后处理' },
  'composer.sendControls.queueHintKbd': { en: 'Handle after the current turn ends ({modEnter})', 'zh-CN': '当前回合结束后处理（{modEnter}）' },
  'composer.sendControls.chooseStrategy': { en: 'Choose a send strategy', 'zh-CN': '选择发送策略' },
  'composer.sendControls.chooseStrategyTitle': { en: 'Choose a send strategy (steer / queue)', 'zh-CN': '选择发送策略（插话 / 排队）' },

  // ---- Model picker (shared by conversation & standby) ----
  'composer.model.buttonAria': { en: 'Model and thinking level: {model}{level}', 'zh-CN': '模型与思考档位：{model}{level}' },
  'composer.model.levelSuffix': { en: ' · {level}', 'zh-CN': ' · {level}' },
  'composer.model.defaultLabel': { en: 'Default model', 'zh-CN': '默认模型' },
  'composer.model.defaultModeLabel': { en: 'Session', 'zh-CN': '会话' },
  'composer.model.nextTurnModeLabel': { en: 'Temp', 'zh-CN': '临时' },
  'composer.model.nextTurnModeHint': {
    en: 'Applies to the next message only (restores baseline after turn ends)',
    'zh-CN': '仅对下一条消息生效（回合结束后恢复原模型）',
  },
  'composer.model.sessionModeHint': {
    en: 'Switches the conversation model for subsequent turns',
    'zh-CN': '切换会话模型，后续多轮持续生效',
  },
  'composer.model.tempOverrideBadge': { en: 'Temp', 'zh-CN': '临时' },
  'composer.model.sessionPresetBadge': { en: 'Session', 'zh-CN': '会话' },
  'composer.model.clearNextTurnLabel': { en: 'Clear one-turn override', 'zh-CN': '清除单轮换模' },
  'composer.model.clearStagedSessionLabel': {
    en: 'Clear staged session model switch',
    'zh-CN': '取消待切换会话模型',
  },
  'composer.model.nextTurnTitle': {
    en: 'Next turn only: {model}{thinking} (baseline: {baseline}){shortcut}',
    'zh-CN': '仅下轮生效：{model}{thinking}（基线：{baseline}）{shortcut}',
  },
  'composer.model.stagedSessionTitle': {
    en: 'Switch session model on send: {model}{thinking} (baseline: {baseline}){shortcut}',
    'zh-CN': '发送时切换会话模型：{model}{thinking}（基线：{baseline}）{shortcut}',
  },
  'composer.model.baselineDefault': { en: 'default', 'zh-CN': '默认' },
  'composer.model.runtimeOverrideTitle': {
    en: 'Temporary runtime override active: {model}{thinking} (baseline: {baseline}){shortcut}',
    'zh-CN': '临时换模生效中：{model}{thinking}（基线：{baseline}）{shortcut}',
  },
  'composer.model.runtimeOverrideDefaultTitle': {
    en: 'Temporary runtime override active: {model}{thinking} (baseline: profile/global default){shortcut}',
    'zh-CN': '临时换模生效中：{model}{thinking}（基线：角色/全局默认）{shortcut}',
  },
  'composer.model.runtimeOverrideAria': {
    en: 'Temporary runtime override active: {model}{level} (baseline: {baseline})',
    'zh-CN': '临时换模生效中：{model}{level}（基线：{baseline}）',
  },
  'composer.model.runtimeOverrideDefaultAria': {
    en: 'Temporary runtime override active: {model}{level} (baseline: profile/global default)',
    'zh-CN': '临时换模生效中：{model}{level}（基线：角色/全局默认）',
  },
  'composer.model.modeBarAria': { en: 'Model selection mode', 'zh-CN': '模型选择模式' },
  'composer.model.catalogUnavailable': { en: 'Model catalog unavailable', 'zh-CN': '模型目录不可用' },
  'composer.model.searchAria': { en: 'Search models', 'zh-CN': '搜索模型' },
  'composer.model.searchPlaceholder': { en: 'Search models…', 'zh-CN': '搜索模型…' },
  'composer.model.refreshCatalog': { en: 'Refresh dynamic model catalog', 'zh-CN': '刷新动态模型目录' },
  'composer.model.tiersHeader': { en: 'Model tiers', 'zh-CN': '模型档位' },
  'composer.model.tierRowTitle': { en: 'Use {tier} ({model})', 'zh-CN': '使用 {tier}（{model}）' },
  'composer.model.listHeader': { en: 'Model list', 'zh-CN': '模型列表' },
  'composer.model.emptyCatalog': {
    en: 'No models available; configure a provider key in Models & credentials first',
    'zh-CN': '暂无可用模型；请先在「模型与凭据」配置供应商密钥',
  },
  'composer.model.openModelsCenter': {
    en: 'Configure models',
    'zh-CN': '前往配置模型',
  },
  'composer.model.noMatches': { en: 'No matching models', 'zh-CN': '没有匹配的模型' },
  'composer.model.thinkingHeader': { en: 'Thinking level', 'zh-CN': '思考档位' },
  'composer.model.rowDefaultTitle': {
    en: 'Use {model} (thinking level follows the default)',
    'zh-CN': '使用 {model}（思考档位跟随默认）',
  },
  'composer.model.levelChipTitle': {
    en: 'Use {model} · thinking {level}',
    'zh-CN': '使用 {model} · 思考 {level}',
  },
  'composer.model.catalogPartialFailure': { en: 'Some provider catalog refreshes failed', 'zh-CN': '部分供应商目录刷新失败' },
  'composer.model.catalogRefreshed': { en: 'Model catalog refreshed', 'zh-CN': '已刷新模型目录' },
  'composer.model.catalogRefreshFailed': { en: 'Failed to refresh model catalog', 'zh-CN': '刷新模型目录失败' },
  'composer.model.currentTitle': { en: 'Current model: {model}{thinking}{shortcut}', 'zh-CN': '当前模型：{model}{thinking}{shortcut}' },
  'composer.model.followsDefaultTitle': { en: 'Follows profile/global default model{thinking}{shortcut}', 'zh-CN': '跟随角色/全局默认模型{thinking}{shortcut}' },
  'composer.model.thinkingSuffix': { en: ' · thinking {level}', 'zh-CN': ' · 思考 {level}' },
  'composer.model.lockedNote': {
    en: 'Locked with the conversation (or sending); retry reuses this configuration',
    'zh-CN': '已随会话锁定（或发送中），重试复用当前配置',
  },
  'composer.model.followProfileDefault': { en: 'Follow profile default', 'zh-CN': '跟随角色默认' },
  'composer.model.followProfileDefaultModel': { en: 'Follow profile default ({model})', 'zh-CN': '跟随角色默认（{model}）' },
  'composer.model.standbyResetTitle': {
    en: 'No model specified on creation; the server resolves it from the profile/global default',
    'zh-CN': '创建会话时不指定模型，由服务器按角色/全局默认解析',
  },
  'composer.model.clearOverride': {
    en: 'Clear the explicit override and recompute the Profile/global inheritance chain',
    'zh-CN': '清除显式覆盖，重算 Profile/全局继承链',
  },
  'composer.model.switchFailed': { en: 'Failed to switch model', 'zh-CN': '切换模型失败' },
  'composer.model.thinkingSwitchFailed': { en: 'Failed to switch thinking level', 'zh-CN': '切换思考等级失败' },
  'composer.model.restoreFailed': { en: 'Failed to restore default configuration', 'zh-CN': '恢复默认配置失败' },

  // ---- Starting environment bar (session & standby) ----
  'composer.env.saveOrCancelFirst': { en: 'Save or cancel the starting environment changes first', 'zh-CN': '请先保存或取消起始环境修改' },
  'composer.env.blockerSaving': { en: 'Saving conversation environment…', 'zh-CN': '正在保存会话环境…' },
  'composer.env.savedTitle': { en: 'Conversation environment saved', 'zh-CN': '已保存会话环境' },
  'composer.env.saveFailed': { en: 'Failed to save conversation environment', 'zh-CN': '保存会话环境失败' },
  'composer.env.nodeAria': { en: 'Conversation execution node', 'zh-CN': '会话执行节点' },
  'composer.env.cwdAria': { en: 'Conversation working directory', 'zh-CN': '会话工作目录' },
  'composer.env.browseCwdAria': { en: 'Browse working directory', 'zh-CN': '浏览工作目录' },
  'composer.env.cwdPlaceholderSameNode': { en: '/absolute/path', 'zh-CN': '/绝对路径' },
  'composer.env.cwdPlaceholder': { en: 'Absolute path on the target node, e.g. /home/user/work', 'zh-CN': '目标节点上的绝对路径，例如 /home/user/work' },
  'composer.env.nodeOfflineAfterSave': {
    en: 'Node offline; execution waits until the node comes online after saving',
    'zh-CN': '节点离线，保存后仍需节点上线才能执行',
  },
  'composer.env.lockedHint': { en: 'Locked after the first message is sent', 'zh-CN': '首条消息发送后锁定' },
  'composer.env.errorRequired': { en: 'Enter the working directory on the target node (absolute path)', 'zh-CN': '请填写目标节点上的工作目录（绝对路径）' },
  'composer.env.errorAbsolute': {
    en: 'Working directory must be an absolute path (POSIX / or Windows drive letter)',
    'zh-CN': '工作目录必须是绝对路径（POSIX / 或 Windows 盘符开头）',
  },
  'composer.env.subtitleTooltip': {
    en: 'Agent: {profileId} · Node: {nodeId} · Working directory: {cwd}',
    'zh-CN': '智能体：{profileId} · 节点：{nodeId} · 工作目录：{cwd}',
  },
  'composer.env.notSet': { en: '(not set)', 'zh-CN': '(未设置)' },
  'composer.env.nodeUnknownOption': { en: '{nodeId} (unknown)', 'zh-CN': '{nodeId}（未知）' },

  // ---- Standby environment bar specifics ----
  'composer.standby.envNodeAria': { en: 'New conversation execution node', 'zh-CN': '新会话执行节点' },
  'composer.standby.envCwdAria': { en: 'New conversation working directory', 'zh-CN': '新会话工作目录' },
  'composer.standby.envFollowsProfile': { en: 'Default environment{node}{cwd}', 'zh-CN': '默认环境{node}{cwd}' },
  'composer.standby.envSuffix': { en: ' · {value}', 'zh-CN': ' · {value}' },
  'composer.standby.customEnvButton': { en: 'Custom', 'zh-CN': '自定义' },
  'composer.standby.restoreDefaults': { en: 'Restore defaults', 'zh-CN': '恢复默认' },
  'composer.standby.envLockedTitle': { en: 'Sending or locked with the conversation', 'zh-CN': '发送中或已随会话锁定' },
  'composer.standby.clearEnvTitle': {
    en: 'Clear inherited/custom environment and follow the profile default',
    'zh-CN': '清除继承/自定义环境，跟随角色默认',
  },
  'composer.standby.envEffectOnSend': { en: 'Takes effect on first send', 'zh-CN': '首次发送时生效' },
  'composer.standby.nodeOfflineWarn': {
    en: 'Node offline; execution waits until the node comes online',
    'zh-CN': '节点离线，发送后仍需节点上线才能执行',
  },

  // ---- Session management commands & compaction notices ----
  'composer.send.newTopicFromTopBar': {
    en: 'Start new topics from the New topic action in the conversation top bar',
    'zh-CN': '请从会话顶栏「新话题」开始新话题',
  },
  'composer.compaction.resetDone': { en: 'Context reset', 'zh-CN': '上下文已重置' },
  'composer.compaction.resetFailed': { en: 'Failed to reset context', 'zh-CN': '重置上下文失败' },
  'composer.compaction.inProgress': { en: 'Context compaction in progress', 'zh-CN': '上下文精简正在进行中' },
  'composer.compaction.submitted': { en: 'Compaction submitted', 'zh-CN': '精简任务已提交' },
  'composer.compaction.failed': { en: 'Failed to compact context', 'zh-CN': '精简上下文失败' },

  // ---- Sending pipeline notices ----
  'composer.attach.uploadFailedTitle': { en: 'Attachment upload failed: {name}', 'zh-CN': '附件上传失败：{name}' },
  'composer.attach.tooLarge': { en: 'File exceeds the 15 MiB limit', 'zh-CN': '文件超过 15 MiB 上限' },
  'composer.attach.unsupportedSource': {
    en: 'Unsupported attachment source (not a readable file object); add files via picker, drag and drop, or paste',
    'zh-CN': '不支持的附件来源（非可读取的文件对象），请通过文件选择/拖拽/粘贴添加',
  },
  'composer.send.withdrawnTitle': { en: 'Queued message withdrawn', 'zh-CN': '已撤回排队消息' },
  'composer.send.withdrawnBody': { en: 'Current draft not empty; input not overwritten: {text}', 'zh-CN': '当前草稿非空，未覆盖输入：{text}' },
  'composer.send.withdrawnBodyWithSummary': { en: 'Current draft not empty; withdrawn input saved: {summary}', 'zh-CN': '当前草稿非空，已保留撤回内容：{summary}' },
  'composer.send.unsentContentText': { en: 'Unsent text: {text}', 'zh-CN': '未发送正文：{text}' },
  'composer.send.unsentContentAttachments': { en: 'Unsent attachments: {attachments}', 'zh-CN': '未发送附件：{attachments}' },
  'composer.send.unsentContentBoth': { en: 'Unsent text: {text} · Attachments: {attachments}', 'zh-CN': '未发送正文：{text} · 附件：{attachments}' },
  'composer.send.withdrawnContentText': { en: 'Withdrawn text: {text}', 'zh-CN': '撤回正文：{text}' },
  'composer.send.withdrawnContentAttachments': { en: 'Withdrawn attachments: {attachments}', 'zh-CN': '撤回附件：{attachments}' },
  'composer.send.withdrawnContentBoth': { en: 'Withdrawn text: {text} · Attachments: {attachments}', 'zh-CN': '撤回正文：{text} · 附件：{attachments}' },
  'composer.send.recoverableBannerFailed': { en: 'Unsent draft saved', 'zh-CN': '有未发送草稿可恢复' },
  'composer.send.recoverableBannerWithdrawn': { en: 'Withdrawn queued draft saved', 'zh-CN': '有已撤回草稿可恢复' },
  'composer.send.restoreDraft': { en: 'Restore draft', 'zh-CN': '恢复草稿' },
  'composer.send.dismissDraft': { en: 'Dismiss', 'zh-CN': '忽略' },
  'composer.send.enteredExecutionTitle': { en: 'Message entered execution', 'zh-CN': '消息已进入执行' },
  'composer.send.enteredExecutionBody': { en: 'Current draft not empty; not entering history message editing', 'zh-CN': '当前草稿非空，未进入历史消息编辑' },
  'composer.send.cannotWithdrawTitle': { en: 'Cannot withdraw queued message', 'zh-CN': '无法撤回排队消息' },
  'composer.send.cannotWithdrawBody': { en: 'Submission entered execution (status={status})', 'zh-CN': '提交已进入执行（status={status}）' },
  'composer.send.withdrawFailed': { en: 'Failed to withdraw queued message', 'zh-CN': '撤回排队消息失败' },
  'composer.send.updateFailed': { en: 'Failed to update message', 'zh-CN': '更新消息失败' },
  'composer.send.sendFailed': { en: 'Send failed', 'zh-CN': '发送失败' },
  'composer.send.busyOrEmpty': {
    en: 'Current draft empty or a composer operation is already in flight',
    'zh-CN': '当前草稿为空或发送操作正在进行中',
  },

  // ---- Slash command popover ----
  'composer.command.newHint': { en: 'Start new topic', 'zh-CN': '开始新话题' },
  'composer.command.clearHint': { en: 'Reset context', 'zh-CN': '重置上下文' },
  'composer.command.compactHint': { en: 'Compact context', 'zh-CN': '精简上下文' },
  'composer.command.header': { en: 'Commands, templates & skills', 'zh-CN': '命令、模板与技能' },
  'composer.command.noMatches': { en: 'No matching commands, templates, or skills', 'zh-CN': '没有匹配的命令、模板或技能' },
  'composer.command.templateProfileBadge': { en: 'Profile', 'zh-CN': '角色' },
  'composer.command.templateGlobalBadge': { en: 'Global', 'zh-CN': '通用' },
  'composer.command.running': { en: 'Running {label}…', 'zh-CN': '正在执行 {label}…' },
  'composer.command.runningAria': { en: 'Running command', 'zh-CN': '命令执行中' },
  'composer.command.executed': { en: 'Command executed', 'zh-CN': '命令已执行' },
  'composer.command.failed': { en: 'Command failed: {command}', 'zh-CN': '命令执行失败：{command}' },

  // ---- Completion popover & sources ----
  'composer.completion.triggerMentions': { en: 'Mentions and completion', 'zh-CN': '引用与补全' },
  'composer.completion.triggerCompletion': { en: 'Completion', 'zh-CN': '补全' },
  'composer.completion.candidatesAria': { en: '{title} candidates', 'zh-CN': '{title}候选' },
  'composer.completion.listAria': { en: '{title} candidate list', 'zh-CN': '{title}候选列表' },
  'composer.completion.querying': { en: 'Querying candidates…', 'zh-CN': '正在查询候选…' },
  'composer.completion.sourceError': { en: 'Source {source}: {message}', 'zh-CN': '源 {source}：{message}' },
  'composer.completion.noMatches': { en: 'No matching candidates', 'zh-CN': '没有匹配的候选' },
  'composer.completion.tooManyTitle': {
    en: 'Too many candidates; showing the first {limit}; keep typing to filter',
    'zh-CN': '候选过多，仅显示前 {limit} 项，可继续输入过滤',
  },
  'composer.completion.tooMany': { en: 'Too many candidates; showing the first {limit}', 'zh-CN': '候选超过上限，仅显示前 {limit} 项' },
  'composer.completion.tooManyTotal': {
    en: 'Too many candidates; showing the first {limit} ({total} in total)',
    'zh-CN': '候选超过上限，仅显示前 {limit} 项（共 {total} 项）',
  },
  'composer.completion.fallbackUnsupported': { en: 'The current context does not support this completion action', 'zh-CN': '当前上下文不支持该补全动作' },
  'composer.completion.fallbackInvalidResult': { en: 'Completion action returned an invalid result', 'zh-CN': '补全动作返回无效' },
  'composer.completion.docLoadFailed': { en: 'Failed to load document: {error}', 'zh-CN': '文档读取失败：{error}' },
  'composer.completion.sessionDocNeedsConversation': {
    en: 'Conversation document completion requires an existing conversation (available after the first message creates one)',
    'zh-CN': '会话文档补全源需要已有会话（发送首条消息创建后可用）',
  },
  'composer.completion.docNotObject': { en: 'Document value is not an object', 'zh-CN': '文档值不是对象' },
  'composer.completion.docMissingField': { en: 'Document missing array field {field}', 'zh-CN': '文档缺少数组字段 {field}' },
  'composer.completion.droppedItems': { en: '{count} invalid candidates dropped', 'zh-CN': '已丢弃 {count} 个非法候选' },
  'composer.completion.invalidActionResult': { en: 'Completion action returned an invalid format', 'zh-CN': '补全动作返回格式无效' },
  'composer.completion.missingItemsArray': { en: 'Completion action response missing the items array', 'zh-CN': '补全动作返回缺少 items 数组' },
  'composer.completion.actionNotRegistered': {
    en: 'Action {pluginId}/{actionId} not registered or plugin disabled',
    'zh-CN': '动作 {pluginId}/{actionId} 未注册或插件已停用',
  },
  'composer.completion.actionNotIdempotent': {
    en: 'Action {pluginId}/{actionId} does not declare idempotent; forbidden as a completion source',
    'zh-CN': '动作 {pluginId}/{actionId} 未声明 idempotent，禁止作为补全源',
  },
  'composer.completion.actionNeedsConversation': {
    en: 'Action {pluginId}/{actionId} requires an existing conversation (available after the first message creates one)',
    'zh-CN': '动作 {pluginId}/{actionId} 需要已有会话（发送首条消息创建后可用）',
  },

  // ---- Keyboard hints ----
  'composer.kbd.navConfirmClose': { en: '↑↓ select · Enter confirm · Esc close', 'zh-CN': '↑↓ 选择 · Enter 确认 · Esc 关闭' },
  'composer.kbd.navConfirm': { en: '↑↓ select · Enter confirm', 'zh-CN': '↑↓ 选择 · Enter 确认' },

  // ---- Conversation duration readout（状态行仅保留等待审批秒表；累计时长归标题浮层与大纲）----
  'composer.duration.waiting': { en: 'Waiting {duration}', 'zh-CN': '等待审批 {duration}' },

  // ---- Ask dock ----
  'composer.ask.selectPlaceholder': { en: 'Select…', 'zh-CN': '请选择…' },
  'composer.ask.awaitingQuestion': { en: 'Awaiting reply', 'zh-CN': '等待回复' },
  'composer.ask.approve': { en: 'Approve', 'zh-CN': '确认' },
  'composer.ask.reject': { en: 'Reject', 'zh-CN': '拒绝' },
  'composer.ask.confirmYes': { en: 'Yes', 'zh-CN': '是' },
  'composer.ask.confirmNo': { en: 'No', 'zh-CN': '否' },
  'composer.ask.submit': { en: 'Submit', 'zh-CN': '提交' },
  'composer.ask.confirm': { en: 'Confirm', 'zh-CN': '确认' },
  'composer.ask.skip': { en: 'Skip', 'zh-CN': '跳过' },
  'composer.ask.recommended': { en: 'Recommended', 'zh-CN': '推荐' },
  'composer.ask.otherOption': { en: 'Other', 'zh-CN': '其他' },
  'composer.ask.otherPlaceholder': { en: 'Type your own answer…', 'zh-CN': '输入自定义回答…' },
  'composer.ask.stepCounter': { en: '{current} / {total}', 'zh-CN': '{current} / {total}' },
  'composer.ask.stepPrev': { en: 'Previous', 'zh-CN': '上一题' },
  'composer.ask.stepNext': { en: 'Next', 'zh-CN': '下一题' },
  'composer.ask.multiHint': { en: 'Select one or more', 'zh-CN': '可多选' },
  'composer.ask.shortcutHint': { en: '↑↓ · 1–9 · Enter · Esc', 'zh-CN': '↑↓ · 1–9 · Enter · Esc' },
  'composer.ask.shortcutHintMulti': { en: '↑↓ · Space / 1–9 · Enter · Esc', 'zh-CN': '↑↓ · Space / 1–9 · Enter · Esc' },
  'composer.ask.shortcutHintStepper': { en: '↑↓ · ←→ step · Enter · Esc', 'zh-CN': '↑↓ · ←→ 切题 · Enter · Esc' },
  'composer.ask.openChildTitle': { en: 'Open child conversation #{id} ({title})', 'zh-CN': '打开子会话 #{id}（{title}）' },
  'composer.ask.openChildDrawer': { en: 'Open child conversation #{id} drawer', 'zh-CN': '打开子会话 #{id}抽屉' },
  'composer.ask.fromSource': { en: 'From #{id}', 'zh-CN': '来自 #{id}' },
  'composer.ask.terminalSnapshot': { en: 'Terminal snapshot (last 40 lines)', 'zh-CN': '终端快照（最后 40 行）' },
  'composer.ask.modelKeepCurrent': { en: 'Keep current model', 'zh-CN': '沿用当前模型' },
  'composer.ask.modelResetTitle': { en: 'Clear override and keep the conversation model', 'zh-CN': '清除覆盖并沿用会话当前模型' },
  'composer.ask.conflictLockedHint': {
    en: 'Prompt state changed or was handled elsewhere; cancel or refresh before retrying.',
    'zh-CN': '审批状态已变更或在别处处理，请取消或刷新后再试。',
  },

  // ---- Drag-drop, upload status & retry ----
  'composer.dnd.dropHint': {
    en: 'Drop files, images, or workspace items to attach',
    'zh-CN': '拖放文件、图片或工作区对象以添加',
  },
  'composer.attach.crossConversationRejected': {
    en: 'Cannot attach artifact from an unrelated conversation directly',
    'zh-CN': '无法直接挂载非关联会话的产物',
  },
  'composer.attach.untrustedSource': {
    en: 'Cannot attach artifact without verified source metadata',
    'zh-CN': '缺少可验证来源信息，无法挂载该产物',
  },
  'composer.attach.uploadingBadge': { en: 'Uploading…', 'zh-CN': '上传中…' },
  'composer.attach.failedBadge': { en: 'Failed', 'zh-CN': '失败' },
  'composer.attach.retryUploadTitle': { en: 'Retry upload {name}', 'zh-CN': '重试上传 {name}' },
  'composer.attach.dismissUploadTitle': { en: 'Dismiss failed upload {name}', 'zh-CN': '移除失败项 {name}' },

  // ---- Slash favorites, recents & pinned quick actions ----
  'composer.command.favoritesGroup': { en: 'Favorites', 'zh-CN': '收藏' },
  'composer.command.recentGroup': { en: 'Recent', 'zh-CN': '最近使用' },
  'composer.command.allGroup': { en: 'All commands, templates & skills', 'zh-CN': '全部命令、模板与技能' },
  'composer.command.favoriteAdd': { en: 'Add {name} to favorites', 'zh-CN': '收藏 {name}' },
  'composer.command.favoriteRemove': { en: 'Remove {name} from favorites', 'zh-CN': '取消收藏 {name}' },
  'composer.command.pinAdd': { en: 'Pin {name} to quick bar', 'zh-CN': '固定 {name} 到快捷栏' },
  'composer.command.pinRemove': { en: 'Unpin {name} from quick bar', 'zh-CN': '取消固定 {name}' },
  'composer.pinned.barAria': { en: 'Pinned quick actions', 'zh-CN': '固定常用操作' },
  'composer.pinned.unpin': { en: 'Unpin {name}', 'zh-CN': '取消固定 {name}' },

  // ---- Expandable large editor ----
  'composer.expand.open': { en: 'Expand editor ({shortcut})', 'zh-CN': '展开大编辑器 ({shortcut})' },
  'composer.expand.openLabel': { en: 'Expand editor', 'zh-CN': '展开大编辑器' },
  'composer.expand.close': { en: 'Collapse editor (Esc)', 'zh-CN': '收起大编辑器 (Esc)' },
  'composer.expand.closeLabel': { en: 'Collapse editor', 'zh-CN': '收起大编辑器' },
  'composer.expand.title': { en: 'Expanded editor', 'zh-CN': '大编辑器' },
  'composer.expand.stats': { en: '{chars} chars · {lines} lines', 'zh-CN': '{chars} 字 · {lines} 行' },

  // ---- Input history & session draft recovery ----
  'composer.history.buttonTitle': { en: 'Input history', 'zh-CN': '输入历史' },
  'composer.history.header': { en: 'Input history', 'zh-CN': '输入历史' },
  'composer.history.searchPlaceholder': { en: 'Search sent prompts…', 'zh-CN': '搜索历史输入…' },
  'composer.history.empty': { en: 'No sent prompts in this session yet', 'zh-CN': '当前会话暂无历史输入' },
  'composer.history.noMatches': { en: 'No matching history entries', 'zh-CN': '没有匹配的历史输入' },
  'composer.history.useEntry': { en: 'Fill draft', 'zh-CN': '填入草稿' },
  'composer.history.appendEntry': { en: 'Append to draft', 'zh-CN': '追加到草稿' },
  'composer.draft.restoredBanner': {
    en: 'Restored unsent draft from this session',
    'zh-CN': '已恢复本会话未发送草稿',
  },
  'composer.draft.savedSessionBanner': {
    en: 'Unsent draft from this session: {preview}',
    'zh-CN': '发现本会话未发送草稿：{preview}',
  },
  'composer.draft.clearRestored': { en: 'Clear', 'zh-CN': '清空' },

  // ---- Toolbar quick triggers & environment/mode telemetry ----
  'composer.toolbar.mentionTrigger': { en: 'Mention (@)', 'zh-CN': '引用 (@)' },
  'composer.toolbar.slashTrigger': { en: 'Commands (/)', 'zh-CN': '命令 (/)' },
  'composer.env.nodeOfflineTag': { en: 'offline', 'zh-CN': '离线' },
  'composer.mode.busySummary': {
    en: 'Running: Enter steers · {modEnter} queues',
    'zh-CN': '运行中：Enter 插话 · {modEnter} 排队',
  },

  // ---- Busy queue panel & controls ----
  'composer.queue.header': { en: 'Queued ({count})', 'zh-CN': '待发送队列 ({count})' },
  'composer.queue.toggleExpand': { en: 'Toggle queue list', 'zh-CN': '展开或收起队列' },
  'composer.queue.modeSteer': { en: 'Steer', 'zh-CN': '插话' },
  'composer.queue.modeFollowUp': { en: 'Queued', 'zh-CN': '排队中' },
  'composer.queue.modePaused': { en: 'Paused', 'zh-CN': '已暂停' },
  'composer.queue.promoteAction': {
    en: 'Promote to steer',
    'zh-CN': '转为插话',
  },
  'composer.queue.editAction': { en: 'Withdraw and edit', 'zh-CN': '撤回并编辑' },
  'composer.queue.cancelAction': { en: 'Cancel queued message', 'zh-CN': '取消排队消息' },
  'composer.queue.cancelDone': { en: 'Queued message cancelled', 'zh-CN': '已取消排队消息' },
  'composer.queue.promoteDone': { en: 'Promoted to steer', 'zh-CN': '已转为插话' },
  'composer.queue.attachmentsCount': { en: '{count} attachments', 'zh-CN': '{count} 个附件' },
  'composer.queue.referencesCount': { en: '{count} refs', 'zh-CN': '{count} 个引用' },

  // ---- Model switch confirmation ----
  'composer.model.switchedSessionTitle': {
    en: 'Session model updated: {model}',
    'zh-CN': '已持续切换会话模型：{model}',
  },
  'composer.model.thinkingSwitchedTitle': {
    en: 'Thinking level updated: {level}',
    'zh-CN': '已切换思考档位：{level}',
  },
  'composer.model.stagedNextTurnNotice': {
    en: 'Next turn only: {model}',
    'zh-CN': '已设仅下轮生效：{model}',
  },
  'composer.model.restoredDefaultNotice': {
    en: 'Restored profile/global default model',
    'zh-CN': '已恢复角色/全局默认模型',
  },
} satisfies MessageTable
