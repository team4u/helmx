/**
 * Conversation timeline / tool bodies / markdown / outline display copy.
 * Owner: the timeline partition.
 *
 * zh-CN copy is backfilled verbatim from the pre-English-migration baseline
 * (b4a611a65^) wherever the same string existed; new strings follow the
 * product glossary. Server/execution error text is never routed through this
 * table — it only enters as an interpolated {param}.
 */
import type { MessageTable } from '../messages.js'

export const conversationMessages = {
  // --- Attachments (timeline chips + inline media) -------------------------
  'conv.attachment.imageFailed': { en: 'Image failed to load: {reason}', 'zh-CN': '图片加载失败：{reason}' },
  'conv.attachment.clickToEnlarge': { en: 'Click to enlarge: {name}', 'zh-CN': '点击放大：{name}' },
  'conv.attachment.previewName': { en: 'Preview {name}', 'zh-CN': '预览 {name}' },
  'conv.attachment.clickToPreview': { en: 'Click to preview: {label}', 'zh-CN': '点击预览：{label}' },
  'conv.attachment.clickToPreviewArtifact': { en: 'Click to preview artifact', 'zh-CN': '点击预览产物' },
  'conv.attachment.clickToPreviewWorkspaceFile': { en: 'Click to preview file: {path}', 'zh-CN': '点击预览文件：{path}' },
  'conv.attachment.clickToOpenTarget': { en: 'Click to open ({target})', 'zh-CN': '点击打开（{target}）' },
  'conv.attachment.targetUnavailable': {
    en: 'Unavailable: plugin or view is disabled ({target})',
    'zh-CN': '不可用：插件未启用或视图不存在（{target}）',
  },
  'conv.attachment.fallbackLabel': { en: 'Artifacts', 'zh-CN': '产物' },
  'conv.attachment.workspaceFileFallback': { en: 'File', 'zh-CN': '文件' },
  'conv.attachment.disallowedFileLabel': { en: 'Local file (unavailable)', 'zh-CN': '本地文件（不可访问）' },

  // --- Input origin / queued-input badges -----------------------------------
  'conv.origin.agentReport': { en: 'From agent report', 'zh-CN': '来自智能体汇报' },
  'conv.origin.trigger': { en: 'From trigger', 'zh-CN': '来自触发器' },
  'conv.origin.channel': { en: 'Via {channel}', 'zh-CN': '来自 {channel}' },
  'conv.origin.channelTitle': {
    en: 'Human channel: {label} ({pluginId})',
    'zh-CN': '人类交互渠道：{label}（{pluginId}）',
  },
  'conv.queued.steer': { en: 'Steer · injected at the next step boundary', 'zh-CN': '插话引导 · 待当前步骤后注入' },
  'conv.queued.followUp': { en: 'Queued · sent after the current turn ends', 'zh-CN': '排队中 · 待当前回合结束后发送' },
  'conv.queued.paused': { en: 'Queued · paused until next send', 'zh-CN': '已保留在队列 · 待继续发送' },
  'conv.queued.idleNotice': {
    en: 'Paused with {count} queued message(s). Send a new message to include them, or send now.',
    'zh-CN': '已暂停，还有 {count} 条排队消息。发新消息会一并带入，也可直接发送。',
  },
  'conv.queued.continueNow': { en: 'Send queued', 'zh-CN': '立即发送' },
  'conv.queued.continueTitle': { en: 'Send the queued messages now', 'zh-CN': '立即发送队列中的消息' },
  'conv.queued.continueFailedTitle': { en: 'Failed to send queued messages', 'zh-CN': '发送排队消息失败' },
  'conv.queued.flushNow': { en: 'Flush now', 'zh-CN': '立即冲刷' },
  'conv.queued.flushNowHint': {
    en: 'Deliver this report at the next step boundary',
    'zh-CN': '在下一工具步骤边界立即注入此汇报',
  },
  'conv.queued.flushFailed': { en: 'Failed to flush queued report', 'zh-CN': '立即冲刷失败' },

  // --- Human message row -----------------------------------------------------
  'conv.human.expandFullText': { en: 'Expand full text ({count} chars)', 'zh-CN': '展开全文（{count} 字符）' },
  'conv.human.cannotEditTitle': { en: 'Cannot edit this message', 'zh-CN': '无法编辑该消息' },
  'conv.human.cannotEditBody': {
    en: 'Message anchor invalid (entryId={entryId}); edit cancelled.',
    'zh-CN': '消息锚点无效（entryId={entryId}），已取消编辑。',
  },
  'conv.human.withdrawQueueAndEdit': { en: 'Withdraw queue and edit', 'zh-CN': '撤回排队并编辑' },
  'conv.human.discardQueued': { en: 'Discard queued message', 'zh-CN': '丢弃排队消息' },
  'conv.human.editAndResend': { en: 'Edit and resend', 'zh-CN': '编辑并重发' },
  'conv.human.forkFromMessage': { en: 'Fork a new conversation from this message', 'zh-CN': '从此消息分叉新会话' },
  'conv.human.sentAt': { en: 'Sent at {time}', 'zh-CN': '发送于 {time}' },
  'conv.human.editingBadge': { en: 'Editing…', 'zh-CN': '正在编辑…' },
  'conv.human.expandLongMessage': { en: 'Show full message', 'zh-CN': '展开完整消息' },
  'conv.human.viewSkill': { en: 'View skill: /skill:{skillId}', 'zh-CN': '查看技能：/skill:{skillId}' },

  // --- Context dividers -------------------------------------------------------
  'conv.divider.handoffSummary': { en: 'Handoff summary', 'zh-CN': '交接摘要' },
  'conv.divider.compactionSummary': { en: 'Compaction summary', 'zh-CN': '精简摘要' },
  'conv.divider.compacting': { en: 'Compacting context…', 'zh-CN': '正在精简上下文…' },
  'conv.divider.reset': { en: 'Context reset', 'zh-CN': '上下文已重置' },
  'conv.divider.compacted': { en: 'Context compacted', 'zh-CN': '上下文已精简' },
  'conv.divider.collapse': { en: 'Collapse {label}', 'zh-CN': '收起{label}' },
  'conv.divider.expand': { en: 'Expand {label}', 'zh-CN': '展开{label}' },
  'conv.forkContext.collapsed': {
    en: 'Inherited context ({count})',
    'zh-CN': '已折叠继承上下文（{count} 条）',
  },
  'conv.forkContext.collapsedMore': {
    en: 'Inherited context ({count}+)',
    'zh-CN': '已折叠继承上下文（{count}+ 条）',
  },
  'conv.forkContext.collapse': {
    en: 'Collapse inherited context ({count})',
    'zh-CN': '收起继承上下文（{count} 条）',
  },
  'conv.forkContext.collapseMore': {
    en: 'Collapse inherited context ({count}+)',
    'zh-CN': '收起继承上下文（{count}+ 条）',
  },
  'conv.forkContext.aboveLabel': {
    en: 'Inherited context above',
    'zh-CN': '以上为分叉前上下文',
  },

  // --- Resolved asks & ask_user tool body -------------------------------------
  'conv.ask.replied': { en: 'Replied', 'zh-CN': '已回复' },
  'conv.ask.skipped': { en: 'Skipped', 'zh-CN': '已跳过' },
  'conv.ask.questionRowTitle': { en: 'Question', 'zh-CN': '问题' },
  'conv.ask.toolQuestionSingle': { en: '1 question', 'zh-CN': '1 个问题' },
  'conv.ask.toolQuestionsCount': { en: '{count} questions', 'zh-CN': '{count} 个问题' },
  'conv.ask.outcomeAnswered': { en: 'Answered', 'zh-CN': '已回答' },
  'conv.ask.outcomeCancelled': { en: 'Skipped / Cancelled', 'zh-CN': '已跳过 / 取消' },
  'conv.ask.outcomeSuperseded': { en: 'Superseded', 'zh-CN': '已取代' },
  'conv.ask.outcomeError': { en: 'Failed', 'zh-CN': '失败' },

  // --- Turn failure ------------------------------------------------------------
  'conv.turnFailed.label': { en: 'This turn failed', 'zh-CN': '本回合失败' },
  'conv.turnFailed.fallback': {
    en: 'The model or service request failed; no reply was produced.',
    'zh-CN': '模型或服务请求未成功，未产生回答。',
  },
  'conv.turnFailed.editLatest': { en: 'Edit and resend the latest message', 'zh-CN': '编辑并重发最近一条消息' },
  'conv.turnFailed.retryNow': { en: 'Retry', 'zh-CN': '立即重试' },
  'conv.turnFailed.retryTitle': { en: 'Continue retrying from the current progress', 'zh-CN': '基于当前进度继续重试' },
  'conv.turnFailed.retryFailedTitle': { en: 'Retry failed', 'zh-CN': '重试失败' },
  'conv.turnFailed.ignore': { en: 'Ignore', 'zh-CN': '忽略' },
  'conv.turnFailed.ignoreTitle': {
    en: 'Clear the error status, sidebar status light and reminders for this conversation; the next failure shows up again',
    'zh-CN': '清除该会话的报错状态、侧栏状态灯与待关注提醒；下次失败会重新出现',
  },
  'conv.turnFailed.ignoreFailedTitle': { en: 'Failed to dismiss the error', 'zh-CN': '忽略报错未成功' },
  'conv.turnFailed.hintAuth': {
    en: 'Model authentication or API key failed. Check your provider credentials before retrying.',
    'zh-CN': '模型鉴权或 API 密钥校验失败，请先检查凭据或网关配置后重试。',
  },
  'conv.turnFailed.hintRateLimit': {
    en: 'Upstream rate limit or quota reached. Wait briefly, or switch to another model.',
    'zh-CN': '触发上游限流或配额限制，请稍等后重试，或切换其他模型。',
  },
  'conv.turnFailed.hintContextLimit': {
    en: 'Context exceeded the model window limit. Compact context to continue without losing history.',
    'zh-CN': '上下文长度超出模型上限，可先精简上下文再继续运行。',
  },
  'conv.turnFailed.hintNodeOffline': {
    en: 'Execution node "{nodeId}" is offline or unreachable. Verify the node connection before retrying.',
    'zh-CN': '执行节点「{nodeId}」当前离线或不可达，请检查节点状态后重试。',
  },
  'conv.turnFailed.hintNetwork': {
    en: 'Temporary network or upstream interruption. Retrying continues from current progress.',
    'zh-CN': '发生临时网络或上游服务中断，立即重试将从当前进度继续。',
  },
  'conv.turnFailed.hintModel': {
    en: 'Model request failed. Verify model configuration or switch models before retrying.',
    'zh-CN': '模型请求异常，请检查模型配置或切换模型后重试。',
  },
  'conv.turnFailed.actionCheckModels': { en: 'Models & credentials', 'zh-CN': '检查模型与凭据' },
  'conv.turnFailed.actionInspectNode': { en: 'Inspect node', 'zh-CN': '查看节点' },
  'conv.turnFailed.actionCompact': { en: 'Compact context', 'zh-CN': '精简上下文' },
  'conv.turnFailed.actionSwitchModel': { en: 'Switch model', 'zh-CN': '切换模型' },
  'conv.turnFailed.copyError': { en: 'Copy error', 'zh-CN': '复制错误' },
  'conv.turnFailed.compactSubmitted': { en: 'Compaction submitted', 'zh-CN': '已提交精简上下文' },
  'conv.turnFailed.compactFailedTitle': { en: 'Failed to compact context', 'zh-CN': '精简上下文失败' },

  // --- Timeline leading states -------------------------------------------------
  'conv.timeline.loadingHistory': { en: 'Loading history…', 'zh-CN': '正在加载历史…' },
  'conv.timeline.loadEarlier': { en: 'Load earlier messages', 'zh-CN': '加载更早的消息' },
  'conv.timeline.loadingConversation': { en: 'Loading conversation…', 'zh-CN': '正在加载会话…' },
  'conv.timeline.empty': {
    en: 'Describe your goal to the assistant, or pick a conversation on the left to start',
    'zh-CN': '向助理描述目标，或从左侧选择会话开始',
  },
  'conv.timeline.generating': { en: 'Generating', 'zh-CN': '正在生成' },
  'conv.timeline.generatingShort': { en: 'Generating…', 'zh-CN': '生成中…' },
  'conv.timeline.newUpdates': { en: 'New updates', 'zh-CN': '有新消息' },
  'conv.timeline.backToBottom': { en: 'Back to bottom', 'zh-CN': '回到底部' },
  'conv.timeline.regionLabel': {
    en: 'Conversation messages (PageUp / PageDown to scroll)',
    'zh-CN': '会话消息（PageUp / PageDown 翻页阅读）',
  },
  'conv.timeline.cardsLabel': { en: 'Timeline cards', 'zh-CN': '时间线卡片' },

  // --- Tool trace rows ----------------------------------------------------------
  'conv.tool.statusFailed': { en: 'Failed', 'zh-CN': '失败' },
  'conv.tool.statusCompleted': { en: 'Completed', 'zh-CN': '完成' },
  'conv.tool.viewLabel': { en: 'Tool view {name}', 'zh-CN': '工具视图 {name}' },
  'conv.tool.showIo': { en: 'Show input & output', 'zh-CN': '查看输入与输出' },
  'conv.tool.hideIo': { en: 'Hide input & output', 'zh-CN': '收起输入与输出' },
  'conv.tool.showIoAria': { en: 'Show input & output for {name}', 'zh-CN': '查看 {name} 的输入与输出' },
  'conv.tool.hideIoAria': { en: 'Hide input & output for {name}', 'zh-CN': '收起 {name} 的输入与输出' },

  // --- Thinking / step groups ----------------------------------------------------
  'conv.thinking.stepsActive': { en: 'Thinking ({count} steps)…', 'zh-CN': '正在思考 ({count} 步)…' },
  'conv.thinking.steps': { en: 'Thinking ({count} steps)', 'zh-CN': '思考过程 ({count} 步)' },
  'conv.thinking.execActive': { en: 'Thinking and executing ({count} steps)…', 'zh-CN': '正在思考与执行 ({count} 步)…' },
  'conv.thinking.exec': { en: 'Thinking and execution ({count} steps)', 'zh-CN': '思考与执行过程 ({count} 步)' },
  'conv.thinking.collapseExec': { en: 'Collapse thinking and execution', 'zh-CN': '收起思考与执行过程' },
  'conv.thinking.expandExec': { en: 'Expand thinking and execution', 'zh-CN': '展开思考与执行过程' },
  'conv.thinking.errorCount': { en: '{count} failed', 'zh-CN': '{count} 失败' },
  'conv.thinking.collapseThinking': { en: 'Collapse thinking', 'zh-CN': '收起思考过程' },
  'conv.thinking.expandThinking': { en: 'Expand thinking', 'zh-CN': '展开思考过程' },
  'conv.thinking.toggleShortcutHint': { en: 'Toggle process steps (Ctrl+O)', 'zh-CN': '展开 / 收起过程步骤 (Ctrl+O)' },
  'conv.thinking.activeLabel': { en: 'Thinking…', 'zh-CN': '正在思考…' },
  'conv.thinking.label': { en: 'Thinking', 'zh-CN': '思考过程' },
  'conv.thinking.modelTime': { en: 'Model {duration}', 'zh-CN': '模型 {duration}' },
  'conv.thinking.toolsTime': { en: 'Tools {duration}', 'zh-CN': '工具 {duration}' },
  'conv.thinking.toolsWallWithCumulative': {
    en: 'Tools {wall} (parallel cumulative {cumulative})',
    'zh-CN': '工具 {wall}（并行累计 {cumulative}）',
  },
  'conv.thinking.totalTimeTitle': {
    en: 'Recorded cumulative time, not elapsed time; parallel tools count separately.',
    'zh-CN': '已记录的累计耗时；并行工具分别计时，并非实际经过时间。',
  },

  // --- Assistant turn footer / model identity ------------------------------------
  'conv.model.boundarySwitchedTo': { en: 'Effective model switched to {model}', 'zh-CN': '实际生成模型切换为 {model}' },
  'conv.model.boundarySwitched': { en: 'Effective model switched: {model}', 'zh-CN': '实际生成模型已切换：{model}' },
  'conv.model.effective': { en: 'Effective model: {model}', 'zh-CN': '实际生成模型：{model}' },
  'conv.model.thinkingSuffix': { en: '{base} · thinking {level}', 'zh-CN': '{base} · 思考 {level}' },
  'conv.turn.completedAtTook': { en: 'Completed at {time} · took {duration}', 'zh-CN': '完成于 {time} · 耗时 {duration}' },
  'conv.turn.completedAt': { en: 'Completed at {time}', 'zh-CN': '完成于 {time}' },
  'conv.turn.took': { en: 'Took {duration}', 'zh-CN': '耗时 {duration}' },
  'conv.turn.generatingShort': { en: 'Generating', 'zh-CN': '生成中' },
  'conv.turn.awaitingApproval': { en: 'Waiting for approval', 'zh-CN': '等待审批' },
  'conv.turn.modelDuration': { en: 'Model {duration}', 'zh-CN': '模型 {duration}' },
  'conv.turn.toolsDuration': { en: 'Tools cumulative {duration}', 'zh-CN': '工具累计 {duration}' },
  'conv.turn.toolsWallDuration': { en: 'Tools {duration}', 'zh-CN': '工具 {duration}' },
  'conv.turn.toolsWallWithCumulative': {
    en: 'Tools {wall} (cumulative {cumulative})',
    'zh-CN': '工具 {wall}（累计 {cumulative}）',
  },
  'conv.turn.retriedBadge': { en: 'Retried {count}x', 'zh-CN': '重试 {count} 次' },
  'conv.turn.retryDuration': { en: 'Retries {count}x ({duration})', 'zh-CN': '重试 {count} 次 ({duration})' },
  'conv.turn.forkFromHere': { en: 'Fork a new conversation from here', 'zh-CN': '从此处分叉新会话' },
  'conv.turn.regenerate': { en: 'Regenerate response', 'zh-CN': '重新生成回复' },
  'conv.turn.copyFinalReply': { en: 'Copy final reply', 'zh-CN': '复制最终回复' },
  'conv.turn.copyFinalReplyDesc': { en: 'Only the last reply segment', 'zh-CN': '仅最后一段正文' },
  'conv.turn.copyFullResponse': { en: 'Copy full response', 'zh-CN': '复制完整回答' },
  'conv.turn.copyFullResponseDesc': { en: 'All {count} text segments', 'zh-CN': '包含全部 {count} 段正文' },
  'conv.turn.metaDetailsAria': { en: 'Message model and timing details', 'zh-CN': '查看模型与耗时详情' },
  'conv.turn.metaModel': { en: 'Model', 'zh-CN': '模型' },
  'conv.turn.metaCompletedAt': { en: 'Completed', 'zh-CN': '完成时间' },
  'conv.turn.metaDuration': { en: 'Duration', 'zh-CN': '总耗时' },
  'conv.turn.metaModelTime': { en: 'Model time', 'zh-CN': '模型耗时' },
  'conv.turn.metaRetryTime': { en: 'Retry overhead', 'zh-CN': '重试开销' },
  'conv.turn.metaRetryValueWithDuration': { en: '{duration} ({count}x)', 'zh-CN': '{duration}（{count} 次）' },
  'conv.turn.metaRetryValueCountOnly': { en: '{count}x', 'zh-CN': '{count} 次' },
  'conv.turn.metaRetryReason': { en: 'Last retry reason', 'zh-CN': '上次重试原因' },
  'conv.turn.metaToolsWallTime': { en: 'Tools time', 'zh-CN': '工具耗时' },
  'conv.turn.metaToolsWallValueWithCumulative': { en: '{wall} (cumulative {cumulative})', 'zh-CN': '{wall}（累计 {cumulative}）' },
  'conv.turn.metaToolsTime': { en: 'Tools cumulative', 'zh-CN': '工具累计' },

  // --- Conversation pane header / errors ---------------------------------------------
  'conv.pane.loadFailed': { en: 'Conversation #{id} failed to load: {error}', 'zh-CN': '会话 #{id} 加载失败：{error}' },
  'conv.pane.retrying': { en: 'Retrying…', 'zh-CN': '正在重试…' },
  'conv.pane.backToOverview': { en: 'Back to overview', 'zh-CN': '返回总览' },
  'conv.pane.loadFailedOfflineHint': {
    en: 'Live connection is currently unavailable; retry once connection recovers.',
    'zh-CN': '当前实时连接不可用，可在连接恢复后重试。',
  },
  'conv.pane.loadFailedNotFoundHint': {
    en: 'This conversation may have been deleted.',
    'zh-CN': '该会话可能已被删除。',
  },
  'conv.pane.loading': { en: 'Loading conversation #{id}…', 'zh-CN': '正在加载会话 #{id}…' },
  'conv.pane.actionFailedTitle': { en: '{title} failed', 'zh-CN': '{title}失败' },
  'conv.pane.conversationRenamed': { en: 'Conversation renamed', 'zh-CN': '已重命名会话' },
  'conv.pane.titleFallback': { en: 'Conversation #{id}', 'zh-CN': '会话 #{id}' },
  'conv.pane.openParent': { en: 'Open parent conversation: {title}', 'zh-CN': '打开父会话：{title}' },
  'conv.pane.forkedFromLabel': { en: 'Forked from {title}', 'zh-CN': '分叉自 {title}' },
  'conv.pane.openForkSource': { en: 'Open source conversation: {title}', 'zh-CN': '打开源会话：{title}' },
  'conv.pane.forkedFromDeleted': { en: 'Forked from #{id} (deleted)', 'zh-CN': '分叉自 #{id}（已删除）' },
  'conv.pane.metaConversationId': { en: 'Conversation ID', 'zh-CN': '会话 ID' },
  'conv.pane.metaParentConversation': { en: 'Parent conversation', 'zh-CN': '父会话' },
  'conv.pane.metaForkedFrom': { en: 'Forked from', 'zh-CN': '分叉自' },
  'conv.pane.metaForkedFromEntry': { en: '#{id} · entry #{entryId}', 'zh-CN': '#{id} · 条目 #{entryId}' },
  'conv.pane.metaForkedFromDeleted': { en: '#{id} (deleted)', 'zh-CN': '#{id}（已删除）' },
  'conv.pane.metaForkedFromEntryDeleted': {
    en: '#{id} · entry #{entryId} (deleted)',
    'zh-CN': '#{id} · 条目 #{entryId}（已删除）',
  },
  'conv.pane.metaAgents': { en: 'Agents', 'zh-CN': '智能体' },
  'conv.pane.metaNode': { en: 'Node', 'zh-CN': '节点' },
  'conv.pane.metaCwd': { en: 'Working directory', 'zh-CN': '工作目录' },
  'conv.pane.cwdNotSet': { en: '(not set)', 'zh-CN': '(未设置)' },
  'conv.pane.metaOwnership': { en: 'Ownership', 'zh-CN': '归属' },
  'conv.pane.metaModel': { en: 'Model', 'zh-CN': '模型' },
  'conv.pane.metaCreatedAt': { en: 'Created', 'zh-CN': '创建时间' },
  'conv.pane.metaTotalRun': { en: 'Total run', 'zh-CN': '累计运行' },
  'conv.pane.metaCurrentRun': { en: 'Current turn', 'zh-CN': '当前运行' },
  'conv.pane.metaWaitingApproval': { en: 'Waiting for approval', 'zh-CN': '等待审批' },
  'conv.pane.metaSettledTurns': { en: 'Settled turns', 'zh-CN': '已结算轮次' },
  'conv.pane.newTopic': { en: 'New topic', 'zh-CN': '新话题' },
  'conv.pane.newTopicWithShortcut': { en: 'New topic ({shortcut})', 'zh-CN': '新话题 ({shortcut})' },
  'conv.pane.newTopicTitle': {
    en: 'Start a new topic under the current agent ({shortcut})',
    'zh-CN': '在当前智能体下开始新话题 ({shortcut})',
  },
  'conv.pane.workbenchWithCount': { en: 'Workbench ({count})', 'zh-CN': '工作台（{count}）' },
  'conv.pane.workbench': { en: 'Workbench', 'zh-CN': '工作台' },
  'conv.pane.workbenchTitle': {
    en: 'Toggle workbench ({shortcut})',
    'zh-CN': '展开 / 收起右侧工作台 ({shortcut})',
  },
  'conv.pane.moreActions': { en: 'More conversation actions', 'zh-CN': '更多会话操作' },
  'conv.pane.renameConversation': { en: 'Rename conversation', 'zh-CN': '重命名会话' },
  'conv.pane.compactionSubmitted': { en: 'Compaction submitted', 'zh-CN': '精简任务已提交' },
  'conv.pane.compactContext': { en: 'Compact context (/compact)', 'zh-CN': '精简上下文 (/compact)' },
  'conv.pane.restored': { en: 'Conversations restored', 'zh-CN': '已恢复会话' },
  'conv.pane.archived': { en: 'Conversations archived', 'zh-CN': '已归档会话' },
  'conv.pane.restoreConversation': { en: 'Restore conversation', 'zh-CN': '恢复会话' },
  'conv.pane.archiveConversation': { en: 'Archive conversation', 'zh-CN': '归档会话' },
  'conv.pane.resetContextCmd': { en: 'Reset context (/reset)', 'zh-CN': '重置上下文 (/reset)' },
  'conv.pane.deleteConversation': { en: 'Delete conversation', 'zh-CN': '删除会话' },
  'conv.pane.resetConfirmTitle': { en: 'Reset the context of conversation #{id}?', 'zh-CN': '重置会话 #{id} 的上下文？' },
  'conv.pane.resetConfirmDesc': {
    en: 'History is preserved; the model starts from a fresh context.',
    'zh-CN': '历史消息保留，模型将从全新上下文开始。',
  },
  'conv.pane.resetConfirmAction': { en: 'Reset context', 'zh-CN': '重置上下文' },
  'conv.pane.contextReset': { en: 'Context reset', 'zh-CN': '上下文已重置' },
  'conv.pane.deleteConfirmTitle': { en: 'Delete conversation #{id}?', 'zh-CN': '确定删除会话 #{id} 吗？' },
  'conv.pane.deleteConfirmDesc': { en: 'This action cannot be undone.', 'zh-CN': '此操作无法撤销。' },
  'conv.pane.deleteImpactTarget': { en: 'Target: #{id} {title}', 'zh-CN': '目标会话：#{id} {title}' },
  'conv.pane.deleteImpactChildren': {
    en: 'Cascade deletes {count} derived sub-conversation(s).',
    'zh-CN': '将级联删除 {count} 个派生子会话。',
  },
  'conv.pane.deleteImpactActive': {
    en: '{count} active run(s) will be aborted.',
    'zh-CN': '其中 {count} 个正在运行的任务将被中止。',
  },
  'conv.pane.deleteImpactPendingAsks': {
    en: '{count} pending approval(s) will be cancelled.',
    'zh-CN': '将取消 {count} 个待处理审批。',
  },
  'conv.pane.deleteImpactArtifacts': {
    en: 'Deletes {count} uploaded attachment(s)/artifact(s) unless shared with a fork.',
    'zh-CN': '将删除 {count} 个上传附件/产物（未被分叉引用的部分）。',
  },
  'conv.pane.deleteImpactWorkspaceSafe': {
    en: 'Conversation history is permanently removed; workspace files on disk are kept.',
    'zh-CN': '会话历史将被永久清除，磁盘工作区文件不受影响。',
  },
  'conv.pane.conversationDeleted': { en: 'Conversation deleted', 'zh-CN': '已删除会话' },
  'conv.pane.conversationDeletedBody': { en: 'Conversation #{id} deleted', 'zh-CN': '会话 #{id} 已删除' },
  'conv.pane.deleteFailed': { en: 'Failed to delete conversation', 'zh-CN': '删除会话失败' },

  // --- Unified right stage & flattened tabs --------------------------------------------
  'conv.rightStage.moveToPrimary': { en: 'Move to main', 'zh-CN': '移至主屏' },
  'conv.rightStage.moveToPrimaryTitle': {
    en: 'Promote this conversation to the main pane',
    'zh-CN': '将此会话移至主屏显示',
  },
  'conv.rightStage.swapWithPrimary': { en: 'Swap left and right', 'zh-CN': '左右交换' },
  'conv.rightStage.swapWithPrimaryUnsupported': {
    en: 'Workbench panels and previews cannot be swapped to the main pane',
    'zh-CN': '工作台面板与文件预览不可交换到主屏',
  },
  'conv.rightStage.swapWithPrimaryDirty': {
    en: 'Save or clear unsaved edits before swapping panes',
    'zh-CN': '请先处理当前未保存内容后再交换左右分屏',
  },
  'conv.rightStage.openParentConversation': {
    en: 'Open parent (#{id})',
    'zh-CN': '打开父会话 (#{id})',
  },
  'conv.rightStage.subtaskOfParent': {
    en: 'Subtask of #{id} · {title}',
    'zh-CN': '子任务 · 来自父会话 #{id} {title}',
  },
  'conv.rightStage.lockedConvBadge': {
    en: 'Locked #{id}',
    'zh-CN': '已锁定 #{id}',
  },
  'conv.rightStage.stageAria': { en: 'Right panel', 'zh-CN': '右侧面板' },
  'conv.rightStage.tabStripAria': { en: 'Right panel tabs', 'zh-CN': '右侧面板标签页' },
  'conv.rightStage.openWorkbenchPanel': { en: 'Open workbench panel', 'zh-CN': '打开工作台面板' },
  'conv.rightStage.openSplitMenu': { en: 'Open in right panel', 'zh-CN': '在右侧分屏打开' },
  'conv.rightStage.lockSplit': {
    en: 'Lock right panel across tabs',
    'zh-CN': '锁定右侧分屏（切换左侧标签保持不变）',
  },
  'conv.rightStage.unlockSplit': { en: 'Unlock right panel', 'zh-CN': '取消锁定右侧分屏' },
  'conv.rightStage.collapse': { en: 'Collapse right panel', 'zh-CN': '收起右侧面板' },
  'conv.rightStage.collapseTitle': {
    en: 'Collapse right panel ({shortcut})',
    'zh-CN': '收起右侧面板 ({shortcut})',
  },
  'conv.rightStage.exitMaximize': { en: 'Exit full width', 'zh-CN': '退出放大' },
  'conv.rightStage.exitMaximizeTitle': { en: 'Exit full width (Esc)', 'zh-CN': '退出放大 (Esc)' },
  'conv.rightStage.workbenchLabel': { en: 'Workbench', 'zh-CN': '工作台' },
  'conv.rightStage.workbenchAria': { en: 'Workbench panel', 'zh-CN': '工作台面板' },
  'conv.rightStage.fileAria': { en: 'File {path}', 'zh-CN': '文件 {path}' },
  'conv.rightStage.artifactLabel': { en: 'Artifact {id}', 'zh-CN': '产物 {id}' },
  'conv.rightStage.artifactAria': { en: 'Artifact {id}', 'zh-CN': '产物 {id}' },
  'conv.rightStage.convLabel': { en: '#{id}', 'zh-CN': '#{id}' },
  'conv.rightStage.convLabelWithName': { en: '#{id} {title}', 'zh-CN': '#{id} {title}' },
  'conv.rightStage.convAria': { en: 'Conversation #{id}', 'zh-CN': '会话 #{id}' },
  'conv.rightStage.convAriaWithName': {
    en: 'Conversation #{id} · {title}',
    'zh-CN': '会话 #{id} · {title}',
  },

  // --- Outline popover ---------------------------------------------------------------
  'conv.outline.trigger': { en: 'Outline', 'zh-CN': '大纲' },
  'conv.outline.searchPlaceholder': { en: 'Search questions, replies and cards…', 'zh-CN': '搜索提问、回复与卡片…' },
  'conv.outline.accessibility': { en: 'Conversation outline', 'zh-CN': '会话大纲' },
  'conv.outline.nav': { en: '{label} navigation', 'zh-CN': '{label}导航' },
  'conv.outline.triggerTitle': {
    en: 'Conversation outline navigation ({count} question turns)',
    'zh-CN': '会话大纲导航（共 {count} 轮提问）',
  },
  'conv.outline.filter': { en: 'Filter {label}', 'zh-CN': '筛选{label}' },
  'conv.outline.clearSearchAria': { en: 'Clear outline search', 'zh-CN': '清空大纲搜索' },
  'conv.outline.modeSwitch': { en: 'Outline level switch', 'zh-CN': '大纲层级切换' },
  'conv.outline.modeDialogue': { en: 'Conversation', 'zh-CN': '对话' },
  'conv.outline.modeQuestions': { en: 'Questions only', 'zh-CN': '仅提问' },
  'conv.outline.loadingEarlier': { en: 'Loading earlier history…', 'zh-CN': '正在加载更早历史…' },
  'conv.outline.loadEarlier': {
    en: 'Load earlier messages to complete the outline',
    'zh-CN': '加载更早的消息以补全大纲',
  },
  'conv.outline.entries': { en: 'Conversation outline entries', 'zh-CN': '会话大纲条目' },
  'conv.outline.noMatches': { en: 'No matching outline entries', 'zh-CN': '没有匹配的大纲条目' },
  'conv.outline.summaryTurnsAndTotal': { en: '{count} turns · Total {duration}', 'zh-CN': '共 {count} 轮 · 累计 {duration}' },
  'conv.outline.summaryTotalOnly': { en: 'Total {duration}', 'zh-CN': '累计 {duration}' },
  'conv.outline.markdownTitle': { en: 'Markdown outline ({count} sections)', 'zh-CN': 'Markdown 大纲（共 {count} 个章节）' },
  'conv.outline.markdownSearch': { en: 'Search section titles…', 'zh-CN': '搜索章节标题…' },
  'conv.outline.markdownAccessibility': { en: 'Markdown outline', 'zh-CN': 'Markdown 大纲' },
  'conv.outline.assistantGenerating': { en: 'Generating…', 'zh-CN': '生成中…' },
  'conv.outline.assistantNoContent': { en: 'No content', 'zh-CN': '无正文' },
  'conv.outline.attachmentLabel': { en: '[attachment ×{count}]', 'zh-CN': '[附件 ×{count}]' },
  'conv.outline.emptyMessage': { en: '(empty message)', 'zh-CN': '（空消息）' },

  // --- Code blocks ---------------------------------------------------------------------
  'conv.markdown.alertNote': { en: 'Note', 'zh-CN': '说明' },
  'conv.markdown.alertTip': { en: 'Tip', 'zh-CN': '提示' },
  'conv.markdown.alertImportant': { en: 'Important', 'zh-CN': '重要' },
  'conv.markdown.alertWarning': { en: 'Warning', 'zh-CN': '警告' },
  'conv.markdown.alertCaution': { en: 'Caution', 'zh-CN': '警示' },
  'conv.codeblock.renderFailed': { en: 'Code block extension render failed', 'zh-CN': '代码块扩展渲染失败' },
  'conv.codeblock.retryLoading': { en: 'Retry loading', 'zh-CN': '重试加载' },
  'conv.codeblock.loadingRenderer': { en: 'Loading {language} renderer...', 'zh-CN': '正在加载 {language} 渲染组件...' },
  'conv.codeblock.enableWrap': { en: 'Enable word wrap', 'zh-CN': '开启自动换行' },
  'conv.codeblock.disableWrap': { en: 'Disable word wrap', 'zh-CN': '关闭自动换行' },
  'conv.codeblock.viewBoundary': { en: '{language} render', 'zh-CN': '{language} 渲染' },
  'conv.codeblock.highlightFailed': {
    en: 'Syntax highlighting failed to load; full source shown below.',
    'zh-CN': '语法高亮加载失败，以下显示完整源码。',
  },

  // --- Edit diff views ------------------------------------------------------------------
  'conv.diff.expandRemaining': { en: 'Expand remaining {count} lines', 'zh-CN': '展开剩余 {count} 行' },
  'conv.diff.missingArgs': {
    en: 'Missing oldText/newText arguments; cannot compute change hunks (see raw data below).',
    'zh-CN': '缺少 oldText/newText 入参，无法计算变更片段（见下方原始数据）。',
  },
  'conv.diff.skipped': {
    en: 'Hunk diff not computed: {reason}. Diff computation was skipped to keep the UI responsive; expand the raw data for the full oldText/newText.',
    'zh-CN': '片段差异未计算：{reason}。为避免阻塞界面已跳过差异计算，可展开原始数据查看完整 oldText/newText。',
  },
  'conv.diff.tooLong': {
    en: 'Hunk diff too long; only the first {count} lines kept; +{added} −{removed}',
    'zh-CN': '片段差异过长，仅保留前 {count} 行；+{added} −{removed}',
  },
  'conv.diff.statsCoverAll': {
    en: 'Stats cover all changed lines; see raw data below for the full content.',
    'zh-CN': '统计覆盖全部变更行，完整内容见下方原始数据。',
  },
  'conv.diff.unchangedOmitted': { en: '… unchanged lines omitted …', 'zh-CN': '… 已省略未改动的行 …' },
  'conv.diff.someOmitted': {
    en: 'Some diff content was omitted due to length limits or redaction and cannot be recovered by expanding; +{added} −{removed} stats cover the whole replacement.',
    'zh-CN': '部分差异因长度限制或脱敏省略，展开也无法取回未传输内容；+{added} −{removed} 统计覆盖整个替换。',
  },

  // --- Server truncation / full-text fetch ------------------------------------------------
  'conv.trunc.fetchFailed': {
    en: 'Failed to fetch full text: {error}. The content above is still the server preview, not the full output.',
    'zh-CN': '取回全文失败：{error}。以上仍为服务端预览，不代表完整输出。',
  },
  'conv.trunc.unknownError': { en: 'Unknown error', 'zh-CN': '未知错误' },
  'conv.trunc.retryFetch': { en: 'Retry fetch', 'zh-CN': '重试取回' },
  'conv.trunc.stillTruncated': {
    en: 'The server entry was fetched but is still marked truncated; no extra content was obtained.',
    'zh-CN': '已取回服务端条目，但服务端仍标记截断，未能获得更多内容。',
  },
  'conv.trunc.artifactPreviewOnly': {
    en: 'Output too long; full content saved as an artifact — showing a short preview',
    'zh-CN': '输出超长，完整内容已存为产物，当前仅显示片段预览',
  },
  'conv.trunc.loadMorePreview': { en: 'Load more preview', 'zh-CN': '加载更多预览' },
  'conv.trunc.loadingMorePreview': { en: 'Loading more preview…', 'zh-CN': '正在加载更多预览…' },
  'conv.trunc.fetchingFullText': { en: 'Fetching full text…', 'zh-CN': '正在取回全文…' },
  'conv.trunc.expandFullText': { en: 'Expand full text', 'zh-CN': '展开全文' },
  'conv.trunc.previewOnly': {
    en: 'Output too long; showing a preview only',
    'zh-CN': '输出超长，当前仅显示预览',
  },
  'conv.trunc.previewOnlyWithTotal': {
    en: 'Output too long; showing a preview only ({total})',
    'zh-CN': '输出超长，当前仅显示预览（{total}）',
  },
  'conv.trunc.linesTotal': { en: '{count} lines in total', 'zh-CN': '共 {count} 行' },
  'conv.trunc.charsTotal': { en: '{count} chars in total', 'zh-CN': '共 {count} 字符' },

  // --- Copy gate (preview must never be copied as full text) -------------------------------
  'conv.copy.spillPreviewTitle': {
    en: 'This is an artifact preview; open the full artifact to view or copy the whole text',
    'zh-CN': '当前为产物预览，请打开完整产物查看或复制全文',
  },
  'conv.copy.fetchingTitle': {
    en: 'Fetching full text from the server; copy becomes available once done',
    'zh-CN': '正在从服务端取回全文，完成后可复制',
  },
  'conv.copy.truncatedTitle': {
    en: 'Output is a server-truncated preview; the full text must be fetched before copying',
    'zh-CN': '输出为服务端截断预览，展开全文取回原文后才可复制',
  },
  'conv.copy.disabledAria': { en: '{label} (disabled: preview content)', 'zh-CN': '{label}（已禁用：内容为预览）' },

  // --- Raw tool data --------------------------------------------------------------------
  'conv.raw.toggle': { en: 'Raw data', 'zh-CN': '原始数据' },
  'conv.raw.inputJson': { en: 'Input (JSON)', 'zh-CN': '入参（JSON）' },
  'conv.raw.copyInputJson': { en: 'Copy input JSON', 'zh-CN': '复制入参 JSON' },
  'conv.raw.output': { en: 'Raw output', 'zh-CN': '原始输出' },
  'conv.raw.copyOutput': { en: 'Copy raw output', 'zh-CN': '复制原始输出' },
  'conv.raw.structuredJson': { en: 'Structured result (JSON)', 'zh-CN': '结构化结果（JSON）' },
  'conv.raw.copyStructured': { en: 'Copy structured result', 'zh-CN': '复制结构化结果' },

  // --- Edit tool body ----------------------------------------------------------------------
  'conv.edit.pendingHunks': { en: 'Pending change hunks{path}', 'zh-CN': '待执行的变更片段{path}' },
  'conv.edit.errorLabel': { en: 'Error{path}', 'zh-CN': '错误{path}' },
  'conv.edit.noErrorDetails': { en: '(no error details)', 'zh-CN': '（无错误详情）' },
  'conv.edit.requestedHunksFailed': {
    en: 'Requested change hunks (execution failed; file state undetermined)',
    'zh-CN': '请求的变更片段（执行失败，不判定文件是否已变）',
  },
  'conv.edit.appliedDiffLabel': { en: 'Applied diff', 'zh-CN': '已应用的差异' },
  'conv.edit.succeededNoDiff': { en: 'Execution succeeded · diff data unavailable', 'zh-CN': '执行成功 · 差异数据不可用' },
  'conv.edit.invalidMeta': {
    en: 'edit succeeded but diff metadata is missing or invalid ({reason}), so the real file diff cannot be shown; the raw input and output are kept below without fabricating file context.',
    'zh-CN': 'edit 成功但差异元数据缺失或非法（{reason}），无法展示真实文件差异；以下保留原始入参与输出，不伪造文件上下文。',
  },
  'conv.edit.missingStructured': { en: 'missing presentationMeta', 'zh-CN': '缺少 presentationMeta' },
  'conv.edit.resultUnknown': { en: 'Result unknown{path}', 'zh-CN': '结果未知{path}' },
  'conv.edit.noResult': {
    en: 'The tool returned no result (possibly not executed or interrupted); whether the change applied is undetermined; raw input below.',
    'zh-CN': '工具未返回结果（可能未执行或已中断），不判定变更是否已应用；原始入参如下。',
  },

  // --- Write tool body ------------------------------------------------------------------------
  'conv.write.pending': { en: 'Pending write', 'zh-CN': '待写入' },
  'conv.write.contentFailed': { en: 'Write content (execution failed)', 'zh-CN': '写入内容（执行失败）' },
  'conv.write.content': { en: 'Write content', 'zh-CN': '写入内容' },
  'conv.write.contentUnknown': { en: 'Write content (result unknown)', 'zh-CN': '写入内容（结果未知）' },
  'conv.write.wroteBytes': { en: ' · wrote {bytes}', 'zh-CN': ' · 已写入 {bytes}' },
  'conv.write.missingContent': { en: 'Missing content argument (see raw data below).', 'zh-CN': '缺少 content 入参（见下方原始数据）。' },
  'conv.write.copySource': { en: 'Copy source', 'zh-CN': '复制源码' },

  // --- Shared tool-body counters -----------------------------------------------------------------
  'conv.tool.linesTotal': { en: '{count} lines in total', 'zh-CN': '共 {count} 行' },
  'conv.tool.firstOfLines': { en: 'first {shown} / {total} lines', 'zh-CN': '前 {shown} / {total} 行' },
  'conv.tool.linesPreviewed': { en: '{count} lines previewed', 'zh-CN': '预览 {count} 行' },
  'conv.tool.firstOfPreview': { en: 'first {shown} / {total} lines previewed', 'zh-CN': '预览前 {shown} / {total} 行' },
  'conv.tool.expandAll': { en: 'Expand all ({count} lines)', 'zh-CN': '展开全部（共 {count} 行）' },
  'conv.tool.collapsedBelow': { en: '{count} lines collapsed below', 'zh-CN': '已折叠后 {count} 行' },
  'conv.tool.collapsedAbove': { en: '{count} lines collapsed above', 'zh-CN': '已折叠前 {count} 行' },
  'conv.tool.openFullArtifact': { en: 'Open full artifact', 'zh-CN': '打开完整产物' },

  // --- Read tool body ------------------------------------------------------------------------------
  'conv.read.failed': { en: 'Read failed', 'zh-CN': '读取失败' },
  'conv.read.reading': { en: 'Reading', 'zh-CN': '读取中' },
  'conv.read.result': { en: 'Read result', 'zh-CN': '读取结果' },
  'conv.read.imageResult': { en: 'Image attachment', 'zh-CN': '图片附件' },
  'conv.read.imageAttached': {
    en: 'Image loaded into model context; inline image payload preview is omitted in the timeline.',
    'zh-CN': '图片已加载至模型上下文；时间线省略二进制载荷预览。',
  },
  'conv.read.imageUnsupported': {
    en: 'Active model ({model}) does not accept image inputs; metadata note returned only.',
    'zh-CN': '当前模型（{model}）不支持图片输入，仅返回提示信息。',
  },
  'conv.read.nothingYet': { en: 'Nothing read yet.', 'zh-CN': '尚无读取内容。' },
  'conv.read.noOutput': { en: 'No content output.', 'zh-CN': '无内容输出。' },
  'conv.read.withArtifacts': { en: 'Read result (with artifact references)', 'zh-CN': '读取结果（含产物引用）' },
  'conv.read.headPreviewNote': {
    en: 'Showing a head preview only; full content is saved as an artifact.',
    'zh-CN': '当前仅显示头部预览，完整内容已存为产物。',
  },
  'conv.read.copyContent': { en: 'Copy content', 'zh-CN': '复制内容' },

  // --- Bash tool body -------------------------------------------------------------------------------
  'conv.bash.command': { en: 'Command', 'zh-CN': '命令' },
  'conv.bash.noExitCode': { en: 'No exit code', 'zh-CN': '无退出码' },
  'conv.bash.exitCode': { en: 'Exit code {code}', 'zh-CN': '退出码 {code}' },
  'conv.bash.exitCodeNonZero': { en: 'Exit code {code}(non-zero)', 'zh-CN': '退出码 {code}（非 0）' },
  'conv.bash.timedOut': { en: ' · timed out', 'zh-CN': ' · 已超时' },
  'conv.bash.executing': { en: 'Executing; no output yet.', 'zh-CN': '执行中，暂无输出。' },
  'conv.bash.noOutput': { en: '(no output)', 'zh-CN': '（无输出）' },
  'conv.bash.output': { en: 'Output', 'zh-CN': '输出' },
  'conv.bash.outputExecuting': { en: 'Output (executing)', 'zh-CN': '输出（执行中）' },
  'conv.bash.copyOutput': { en: 'Copy output', 'zh-CN': '复制输出' },

  // --- Generic tool body ------------------------------------------------------------------------------
  'conv.generic.input': { en: 'Input', 'zh-CN': '入参' },
  'conv.generic.output': { en: 'Output', 'zh-CN': '输出' },
  'conv.generic.copyOutput': { en: 'Copy output', 'zh-CN': '复制输出' },
  'conv.generic.executing': { en: 'Executing; no output yet.', 'zh-CN': '执行中，暂无输出。' },
  'conv.generic.noOutput': { en: '(no output)', 'zh-CN': '（无输出）' },

  // --- Tool row stats (tool-body-model) ------------------------------------------------------------------
  'conv.stats.appliedDiff': { en: 'Applied diff stats', 'zh-CN': '已应用差异统计' },
  'conv.stats.pendingHunks': { en: 'Pending change hunks (not applied yet)', 'zh-CN': '待执行变更片段统计（尚未应用）' },
  'conv.stats.writtenLines': { en: 'Written lines', 'zh-CN': '写入内容行数' },
  'conv.stats.linesCount': { en: '{count} lines', 'zh-CN': '{count} 行' },

  // --- Timeline entry actions (notices) -------------------------------------------------------------------
  'conv.fork.createdTitle': { en: 'Forked conversation created', 'zh-CN': '已创建分叉会话' },
  'conv.fork.failedTitle': { en: 'Fork failed', 'zh-CN': '分叉失败' },
  'conv.withdraw.cannotTitle': { en: 'Cannot withdraw queued message', 'zh-CN': '无法撤回排队消息' },
  'conv.withdraw.enteredExecutionBody': {
    en: 'Submission entered execution (status={status})',
    'zh-CN': '提交已进入执行（status={status}）',
  },
  'conv.withdraw.failedTitle': { en: 'Failed to withdraw queued message', 'zh-CN': '撤回排队消息失败' },
  'conv.withdraw.discardFailedTitle': { en: 'Failed to discard queued message', 'zh-CN': '丢弃排队消息失败' },

  // --- Shell lazy loading fallbacks (App.tsx) -------------------------------------------------------------
  'conv.shell.loadViewFailed': { en: 'Failed to load view', 'zh-CN': '加载视图失败' },
  'conv.shell.loadingView': { en: 'Loading view…', 'zh-CN': '正在加载视图…' },
  'conv.shell.loadingWorkspace': { en: 'Loading workspace', 'zh-CN': '正在加载工作区' },
  'conv.shell.loadingCommandPalette': { en: 'Loading command palette…', 'zh-CN': '正在加载命令面板…' },
  'conv.shell.loadingPreview': { en: 'Loading preview…', 'zh-CN': '正在加载预览…' },

  // --- Composer chrome (Composer.tsx) ---------------------------------------------------------------------
  'conv.composer.abortFailed': { en: 'Failed to abort turn', 'zh-CN': '中止回合失败' },
  'conv.composer.editingWorking': {
    en: 'Editing a history message · resending overwrites this message and everything after it, and stops the current execution',
    'zh-CN': '正在编辑历史消息 · 重新发送将覆盖此条及后续对话，并停止当前执行',
  },
  'conv.composer.editingIdle': {
    en: 'Editing a history message · resending overwrites this message and everything after it (including later human messages)',
    'zh-CN': '正在编辑历史消息 · 重新发送将覆盖此条及后续对话（含之后的人类消息）',
  },
  'conv.composer.cancelEditTitle': { en: 'Cancel editing (Esc)', 'zh-CN': '取消编辑 (Esc)' },
  'conv.composer.inputAria': { en: 'Type a message', 'zh-CN': '输入消息' },

  // --- Artifact preview modal -----------------------------------------------------------------------------
  'conv.artifact.downloadFailed': { en: 'Download failed', 'zh-CN': '下载失败' },
  'conv.artifact.previewAria': { en: 'Artifact preview: {name}', 'zh-CN': '产物预览：{name}' },
  'conv.artifact.viewModeAria': { en: 'View mode', 'zh-CN': '视图模式' },
  'conv.artifact.viewRich': { en: 'Rich text', 'zh-CN': '富文本' },
  'conv.artifact.viewSource': { en: 'Source', 'zh-CN': '源码' },
  'conv.artifact.toolbarAria': { en: 'Preview actions', 'zh-CN': '预览操作' },
  'conv.artifact.copy': { en: 'Copy', 'zh-CN': '复制' },
  'conv.artifact.closeAria': { en: 'Close preview', 'zh-CN': '关闭预览' },
  'conv.artifact.loading': { en: 'Loading artifact…', 'zh-CN': '正在加载产物…' },
  'conv.artifact.loadFailed': { en: 'Artifact failed to load: {message}', 'zh-CN': '产物加载失败：{message}' },
  'conv.artifact.noInlinePreview': {
    en: 'This file type has no inline preview; download it to view.',
    'zh-CN': '此文件类型暂不支持在线预览，请下载后查看。',
  },
  'conv.artifact.textExceededDefault': {
    en: 'Text exceeds the {limit} preview limit; decoding stopped. Download the file for the full content.',
    'zh-CN': '文本内容超过 {limit} 预览上限，已停止解码。请下载文件查看完整内容。',
  },
  'conv.artifact.readingText': { en: 'Reading text…', 'zh-CN': '正在读取文本…' },
  'conv.preview.zoomIn': { en: 'Zoom in', 'zh-CN': '放大' },
  'conv.preview.zoomOut': { en: 'Zoom out', 'zh-CN': '缩小' },
  'conv.preview.zoomReset': { en: 'Reset', 'zh-CN': '重置' },
  'conv.preview.openOriginal': { en: 'Open original', 'zh-CN': '打开原图' },
  'conv.preview.metadataHeading': { en: 'Metadata', 'zh-CN': '元数据' },
  'conv.preview.askSelection': { en: 'Ask about selection', 'zh-CN': '针对选中提问' },
  'conv.preview.askSelectionShort': { en: 'Ask', 'zh-CN': '提问' },
  'conv.preview.selectionBarAria': { en: 'Selection actions', 'zh-CN': '选中内容操作' },
  'conv.preview.selectionChars': { en: '{count} chars selected', 'zh-CN': '已选 {count} 字符' },
  'conv.preview.clearSelection': { en: 'Clear selection', 'zh-CN': '清除选中' },
  'conv.preview.referenceInComposer': { en: 'Reference', 'zh-CN': '引用到输入框' },
  'conv.preview.referenceInComposerTitle': {
    en: 'Reference in composer input',
    'zh-CN': '引用到当前对话输入框',
  },
  'conv.preview.referencedNotice': {
    en: 'Added reference to composer',
    'zh-CN': '已引用到输入框',
  },
  'conv.preview.outsideCwdTextRefNotice': {
    en: 'Inserted file path into composer (outside workspace cwd)',
    'zh-CN': '文件在工作区外，已将路径插入输入框',
  },

  // --- Workspace file preview modal ----------------------------------------------------------------------
  'conv.workspaceFile.previewAria': { en: 'Workspace file preview: {path}', 'zh-CN': '工作区文件预览：{path}' },
  'conv.workspaceFile.loading': { en: 'Loading file…', 'zh-CN': '正在加载文件…' },
  'conv.workspaceFile.loadFailed': { en: 'File failed to load: {message}', 'zh-CN': '文件加载失败：{message}' },
  'conv.workspaceFile.openFailed': { en: 'Cannot open file', 'zh-CN': '无法打开文件' },
  'conv.workspaceFile.outsideCwdBadge': { en: 'Outside cwd', 'zh-CN': '工作区外' },
  'conv.workspaceFile.refresh': { en: 'Refresh file', 'zh-CN': '刷新文件' },
  'conv.workspaceFile.refreshFailed': { en: 'Failed to refresh file', 'zh-CN': '刷新文件失败' },
  'conv.workspaceFile.staleBadge': { en: 'Sync failed', 'zh-CN': '同步失败' },
  'conv.workspaceFile.lineSingle': { en: 'L{line}', 'zh-CN': '第 {line} 行' },
  'conv.workspaceFile.lineRange': { en: 'L{start}-{end}', 'zh-CN': '第 {start}-{end} 行' },
  'conv.workspaceFile.clearLineSelection': { en: 'Clear line highlight', 'zh-CN': '取消行定位' },
  'conv.turn.modifiedFilesAria': { en: 'Modified files in this turn', 'zh-CN': '本轮修改的文件' },
  'conv.turn.moreModifiedFiles': { en: '+{count} more', 'zh-CN': '+{count} 个文件' },
  'conv.turn.clickToInspectDiff': { en: 'Inspect turn diff: {path}', 'zh-CN': '查看本轮改动：{path}' },
  'conv.turn.clickToInspectDiffMulti': {
    en: 'Inspect turn diff ({count} edits): {path}',
    'zh-CN': '查看本轮改动（共 {count} 次编辑）：{path}',
  },
  'conv.turn.openFullFile': { en: 'Open file', 'zh-CN': '打开完整文件' },
  'conv.turn.editStepsCount': { en: '{count} edits', 'zh-CN': '{count} 次编辑' },
  'conv.turn.editStepHeading': { en: 'Edit #{index}', 'zh-CN': '第 {index} 次编辑' },
  'conv.turn.diffPreviewAria': { en: 'Turn diff preview: {path}', 'zh-CN': '本轮改动预览：{path}' },

  // --- Workbench drawer & model ---------------------------------------------------------------------------
  'conv.workbench.artifactsTab': { en: 'Artifacts', 'zh-CN': '产物' },
  'conv.workbench.kindRegistered': { en: 'Registered artifact', 'zh-CN': '注册产物' },
  'conv.workbench.kindUpload': { en: 'Uploaded attachment', 'zh-CN': '上传附件' },
  'conv.workbench.kindSpill': { en: 'Output snapshot', 'zh-CN': '输出快照' },
  'conv.workbench.formatImage': { en: 'Image', 'zh-CN': '图片' },
  'conv.workbench.formatText': { en: 'Text', 'zh-CN': '文本' },
  'conv.workbench.formatFile': { en: 'File', 'zh-CN': '文件' },
  'conv.workbench.preview': { en: 'Preview', 'zh-CN': '预览' },
  'conv.workbench.downloadName': { en: 'Download {name}', 'zh-CN': '下载 {name}' },
  'conv.workbench.downloading': { en: 'Downloading', 'zh-CN': '下载中' },
  'conv.workbench.downloadFailed': { en: 'Failed to download artifact', 'zh-CN': '下载产物失败' },
  'conv.workbench.noArtifacts': { en: 'No artifacts in this conversation yet', 'zh-CN': '当前会话暂无产物' },
  'conv.workbench.registeredSectionAria': { en: 'Registered artifacts', 'zh-CN': '正式产物' },
  'conv.workbench.deliverablesTitle': { en: 'Uploaded attachments', 'zh-CN': '交付产物' },
  'conv.workbench.noDeliverables': {
    en: 'No registered artifacts or uploaded attachments yet',
    'zh-CN': '暂无注册产物或上传附件',
  },
  'conv.workbench.spillTitle': { en: 'Oversized tool output snapshot', 'zh-CN': '超长工具输出快照' },
  'conv.workbench.clickToExpand': { en: 'Click to expand', 'zh-CN': '点击展开' },
  'conv.workbench.searchArtifacts': { en: 'Filter artifacts…', 'zh-CN': '筛选产物…' },
  'conv.workbench.filterAll': { en: 'All', 'zh-CN': '全部' },
  'conv.workbench.filterDeliverables': { en: 'Deliverables', 'zh-CN': '注册产物' },
  'conv.workbench.filterUploads': { en: 'Uploads', 'zh-CN': '上传附件' },
  'conv.workbench.filterSpills': { en: 'Snapshots', 'zh-CN': '输出快照' },
  'conv.workbench.noMatchingArtifacts': { en: 'No matching artifacts', 'zh-CN': '没有匹配的产物' },
  'conv.workbench.uploadsTitle': { en: 'Uploaded attachments', 'zh-CN': '上传附件' },
  'conv.workbench.registeredTitle': { en: 'Deliverable artifacts', 'zh-CN': '交付产物' },
  'conv.workbench.turnTag': { en: 'Turn #{turn}', 'zh-CN': '第 {turn} 轮' },
  'conv.workbench.locateInConversation': { en: 'Locate in conversation', 'zh-CN': '定位到对话' },
  'conv.workbench.referenceInComposer': { en: 'Reference in composer', 'zh-CN': '引用到输入框' },
  'conv.workbench.subtaskArtifactsTitle': { en: 'Subtask artifacts', 'zh-CN': '子任务产物' },
  'conv.workbench.parentArtifactsTitle': { en: 'Parent conversation artifacts (#{id})', 'zh-CN': '父会话产物 (#{id})' },
  'conv.workbench.openSourceConversation': { en: 'Open #{id}', 'zh-CN': '打开 #{id}' },
  'conv.workbench.noActiveConversation': { en: 'No active conversation context', 'zh-CN': '无活跃会话上下文' },
  'conv.workbench.panelLabel': { en: 'Workbench {label}', 'zh-CN': '工作台 {label}' },
  'conv.workbench.tabUnavailable': {
    en: 'Workbench tab missing or unavailable for this conversation',
    'zh-CN': '工作台页签不存在或对当前会话不可用',
  },

  // --- Conversation row actions menu ----------------------------------------------------------------------
  'conv.row.archivedBody': {
    en: 'Conversation #{id} moved to the Archived group in the sidebar',
    'zh-CN': '会话 #{id} 已移入侧栏「已归档」分组',
  },
  'conv.row.restoredBody': {
    en: 'Conversation #{id} restored to the agent list',
    'zh-CN': '会话 #{id} 已恢复至智能体列表',
  },
  'conv.row.archiveFailed': { en: 'Failed to archive conversation', 'zh-CN': '归档会话失败' },
  'conv.row.restoreFailed': { en: 'Failed to restore conversation', 'zh-CN': '恢复会话失败' },
  'conv.row.errorBody': { en: 'Conversation #{id}: {error}', 'zh-CN': '会话 #{id}：{error}' },
  'conv.row.pluginActions': { en: 'Plugin conversation actions', 'zh-CN': '插件会话操作' },
  'conv.row.actions': { en: 'Conversation actions', 'zh-CN': '会话操作' },
  'conv.row.menuAria': { en: 'Conversation #{id} {label}', 'zh-CN': '会话 #{id} {label}' },
  'conv.row.archiveTitle': {
    en: 'Archive moves it from the agent list to the Archived group in the sidebar',
    'zh-CN': '归档后从智能体列表移入侧栏「已归档」分组',
  },
  'conv.row.restoreTitle': {
    en: 'Restore to the original agent conversation list',
    'zh-CN': '恢复到原智能体的会话列表',
  },
} satisfies MessageTable
