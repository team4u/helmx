/** Display copy for the builtin:memory sections (Fast Refresh friendly). */
import { pad2 } from '@helmx/plugin-client'
import { resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import { DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED, MAX_MEMORY_CHARS, MAX_TOPIC_CHARS } from './models.js'

export const MEMORY_COPY = {
  updateTitle: { en: 'Update memory', 'zh-CN': '更新记忆' },
  updateRunning: { en: 'Updating memory…', 'zh-CN': '正在更新记忆…' },
  updateFailed: { en: 'Memory update failed', 'zh-CN': '记忆更新失败' },
  updateUnknown: { en: 'No result was recorded for this call.', 'zh-CN': '本次调用未记录更新结果。' },
  updated: { en: 'Updated', 'zh-CN': '已更新' },
  unchanged: { en: 'Unchanged', 'zh-CN': '未变化' },
  deleted: { en: 'Deleted', 'zh-CN': '已删除' },
  profile: { en: 'Profile', 'zh-CN': '角色' },
  project: { en: 'Project', 'zh-CN': '项目' },
  viewProject: { en: 'View project memory', 'zh-CN': '查看项目记忆' },
  sectionTitle: { en: 'Long-term memory (MEMORY.md)', 'zh-CN': '长期记忆 (MEMORY.md)' },
  projectTitle: { en: 'Project memory', 'zh-CN': '项目记忆' },
  projectSwitch: { en: 'Enable project memory', 'zh-CN': '启用项目记忆' },
  projectPlaceholder: { en: 'Shared decisions and conventions for this project…', 'zh-CN': '记录项目共用的决策与约定…' },
  projectDisabled: { en: 'Project memory is off. Saved content is kept.', 'zh-CN': '项目记忆已关闭，已保存的内容会保留。' },
  projectLoadFailed: { en: 'Could not load project memory.', 'zh-CN': '无法读取项目记忆。' },
  projectDirty: { en: 'Unsaved changes', 'zh-CN': '有未保存的修改' },
  memoryMalformed: { en: 'Invalid memory response.', 'zh-CN': '记忆响应格式或归属不正确。' },
  duplicateTopic: { en: 'This topic already exists. Select it to edit.', 'zh-CN': '主题已存在，请从目录中选择后编辑。' },
  removedTopic: { en: 'This topic was removed. Saving your draft will recreate it.', 'zh-CN': '此主题已被移除，保存草稿会重新创建该主题。' },
  search: { en: 'Search project memory', 'zh-CN': '搜索项目记忆' },
  searchSaved: { en: 'Search saved memory…', 'zh-CN': '搜索已保存的记忆…' },
  searchSubmit: { en: 'Search', 'zh-CN': '搜索' },
  noMatches: { en: 'No matching memories', 'zh-CN': '没有匹配的记忆' },
  newProfileHint: { en: 'After saving and creating the profile, you can enable or disable its long-term memory here and edit MEMORY.md.', 'zh-CN': '保存并创建角色后，可在此开启或关闭该角色的长期记忆并编辑 MEMORY.md。' },
  switchLabel: { en: 'Enable long-term memory', 'zh-CN': '启用长期记忆' },
  loading: { en: 'Loading memory…', 'zh-CN': '加载记忆中…' },
  topicLoading: { en: 'Loading topic…', 'zh-CN': '加载主题中…' },
  notLoaded: { en: 'Memory state not loaded', 'zh-CN': '尚未加载记忆状态' },
  loadFailed: { en: 'Cannot read the memory state; the enable state of this profile was left unchanged.', 'zh-CN': '无法读取记忆状态，未更改此 Profile 的启用状态。' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  disabledHint: { en: 'Long-term memory is disabled for this profile: MEMORY.md and topic memories are not injected into conversations and the update_memory tool is not provided. The switch takes effect immediately; saved content stays on disk.', 'zh-CN': '已为此角色关闭长期记忆：对话中不会注入 MEMORY.md 与主题记忆，也不会提供 update_memory 工具。开关即时生效，已保存的记忆内容保留在磁盘上。' },
  targetSelectLabel: { en: 'Memory target', 'zh-CN': '记忆文件' },
  targetCore: { en: 'MEMORY.md (Core)', 'zh-CN': 'MEMORY.md（主记忆）' },
  newTopic: { en: 'New topic', 'zh-CN': '新建主题' },
  cancelNewTopic: { en: 'Cancel', 'zh-CN': '取消' },
  discardTitle: { en: 'Discard memory edits?', 'zh-CN': '放弃记忆修改？' },
  discardBody: { en: 'Only unsaved edits to the current memory will be lost.', 'zh-CN': '只会丢弃当前记忆中尚未保存的修改。' },
  discard: { en: 'Discard', 'zh-CN': '放弃修改' },
  keepEditing: { en: 'Keep editing', 'zh-CN': '继续编辑' },
  createTopic: { en: 'Create topic', 'zh-CN': '创建主题' },
  creatingTopic: { en: 'Creating…', 'zh-CN': '创建中…' },
  topicSlugLabel: { en: 'Topic slug', 'zh-CN': '主题标识' },
  topicSlugPlaceholder: { en: 'deploy-topology', 'zh-CN': 'deploy-topology' },
  topicSlugHint: { en: 'Lowercase letters, numbers, and hyphens only (e.g. deploy-topology).', 'zh-CN': '仅限小写字母、数字与连字符（如 deploy-topology）。' },
  topicDescLabel: { en: 'Summary (shown in topic index)', 'zh-CN': '一句话摘要（用于目录索引）' },
  topicDescPlaceholder: { en: 'Short one-line description (<= 120 chars)…', 'zh-CN': '简短单行摘要（<= 120 字符）…' },
  topicTextareaLabel: { en: 'Topic memory', 'zh-CN': '主题记忆' },
  topicPlaceholder: { en: 'Domain or project memory details (Markdown supported)…', 'zh-CN': '领域或项目记忆正文（支持 Markdown）…' },
  topicSavedNotice: { en: 'Topic memory saved.', 'zh-CN': '主题记忆已保存。' },
  topicCreatedNotice: { en: 'Topic memory created.', 'zh-CN': '主题记忆已创建。' },
  deleteTopic: { en: 'Delete topic', 'zh-CN': '删除主题' },
  deletingTopic: { en: 'Deleting…', 'zh-CN': '删除中…' },
  topicDeletedNotice: { en: 'Topic memory deleted.', 'zh-CN': '主题记忆已删除。' },
  confirmDeleteTopicTitle: { en: 'Delete topic memory', 'zh-CN': '删除主题记忆' },
  placeholder: { en: 'Full long-term memory of this profile (Markdown supported)…', 'zh-CN': '该角色的长期记忆全文（支持 Markdown）…' },
  textareaLabel: { en: 'Long-term memory', 'zh-CN': '长期记忆' },
  saving: { en: 'Saving…', 'zh-CN': '保存中…' },
  save: { en: 'Save memory', 'zh-CN': '保存记忆' },
  savedNotice: { en: 'Long-term memory saved.', 'zh-CN': '长期记忆已保存。' },
  dirtyHint: { en: 'Unsaved changes (memory content is saved independently; it is not rolled back with "Cancel profile editing")', 'zh-CN': '有未保存的修改（记忆内容独立保存，不随「取消角色编辑」回滚）' },
  dreamTitle: { en: 'Daily auto-organize (Dream)', 'zh-CN': '每日自动整理（Dream）' },
  dreamNotRun: { en: 'No runs yet', 'zh-CN': '尚未运行' },
  dreamPaused: { en: 'Paused', 'zh-CN': '已暂停' },
  dreamUnavailable: { en: 'Status unavailable', 'zh-CN': '状态不可用' },
  dreamRun: { en: 'Organize now', 'zh-CN': '立即整理' },
  dreamRunning: { en: 'Organizing…', 'zh-CN': '整理中…' },
  dreamDraftKept: { en: 'Unsaved edits in the editor were kept (based on the pre-dream text); saving them will replace the organized memory.', 'zh-CN': '已保留编辑区未保存的修改（基于整理前文本）；保存将覆盖整理后的记忆。' },
  dreamRefreshFailed: { en: 'The organized memory was applied, but the editor failed to reload it; the editor still shows the previous version.', 'zh-CN': '整理后的记忆已写入，但编辑区正文刷新失败，编辑器仍显示旧版本。' },
  dreamPause: { en: 'Pause auto', 'zh-CN': '暂停自动' },
  dreamResume: { en: 'Resume auto', 'zh-CN': '恢复自动' },
  dreamPausedNotice: { en: 'Daily auto-organize paused.', 'zh-CN': '已暂停每日自动整理。' },
  dreamResumedNotice: { en: 'Daily auto-organize resumed.', 'zh-CN': '已恢复每日自动整理。' },
  projectDreamHint: { en: 'Pausing only affects this project. You can still organize it manually.', 'zh-CN': '暂停仅对本项目生效，仍可手动整理。' },
  projectDreamWaiting: { en: 'The global schedule is paused. This project will organize automatically when the global schedule resumes.', 'zh-CN': '本项目已开启自动整理。全局调度已暂停，恢复后本项目将按计划整理。' },
  projectDreamGlobalPaused: { en: 'Auto-organize is paused both globally and for this project.', 'zh-CN': '全局调度和本项目的自动整理均已暂停。' },
  dreamRefresh: { en: 'Refresh Dream status', 'zh-CN': '刷新整理状态' },
  dreamChanges: { en: 'Latest Dream changes', 'zh-CN': '最近一次整理改动' },
  dreamNoChanges: { en: 'No text changes', 'zh-CN': '没有文本改动' },
  dreamPartial: { en: 'Showing part of the saved comparison.', 'zh-CN': '仅展示部分整理前后文本。' },
  dreamStillPaused: { en: 'Automatic organizing is still paused for this project.', 'zh-CN': '本项目的自动整理仍处于暂停状态。' },
  dreamGlobalHint: { en: 'The schedule is global for all profiles; pausing stops the daily consolidation only (collection keeps running, manual "Organize now" still works).', 'zh-CN': '调度为全角色共用；暂停仅停止每日自动整理（候选照常收集，可随时手动「立即整理」）。' },
  dreamLoadFailed: { en: 'Dream status unavailable; manual organizing still works.', 'zh-CN': '整理状态暂不可用；手动「立即整理」不受影响。' },
  dreamStatusLoading: { en: 'Loading dream status…', 'zh-CN': '整理状态加载中…' },
  dreamMalformed: { en: 'Dream status response is malformed.', 'zh-CN': '整理状态响应格式不正确。' },
  dreamAgentTurnUnsupportedTitle: { en: 'Dream skipped: ACP model unsupported', 'zh-CN': '已跳过自动整理：ACP 模型不支持' },
  dreamAgentTurnUnsupportedNotice: { en: 'The active model is an external ACP (agent_turn) model, which does not support stateless Dream consolidation. Configure a dedicated standard LLM in builtin:memory plugin settings (dreamModel) to enable Dream.', 'zh-CN': '当前生效模型为外部 ACP（agent_turn）模型，不支持无状态 Dream 整理。请在 builtin:memory 插件设置中配置专用标准 LLM（dreamModel）以启用自动整理。' },
} as const satisfies Record<string, LocalizedText>

const loc = (en: string, zh: string, locale: HelmxLocale): string => resolveLocalizedText({ en, 'zh-CN': zh }, locale)
export const formatDreamTime = (ms: number, locale: HelmxLocale): string => (Number.isFinite(ms) ? new Date(ms).toLocaleString(locale) : String(ms))

export const memoryCharCount = (chars: number, locale: HelmxLocale): string =>
  loc(`${chars} / ${MAX_MEMORY_CHARS} chars`, `${chars} / ${MAX_MEMORY_CHARS} 字符`, locale)
export const memoryTopicCharCount = (chars: number, locale: HelmxLocale): string =>
  loc(`${chars} / ${MAX_TOPIC_CHARS} chars`, `${chars} / ${MAX_TOPIC_CHARS} 字符`, locale)
export const memoryTopicCount = (count: number, locale: HelmxLocale): string =>
  loc(`${count} topic${count === 1 ? '' : 's'}`, `${count} 篇主题`, locale)
export const memoryConfirmDeleteTopicBody = (topic: string, locale: HelmxLocale): string =>
  loc(`Delete topic "${topic}" (memory/${topic}.md)? This cannot be undone.`, `确认删除主题 "${topic}"（memory/${topic}.md）？此操作不可撤销。`, locale)
export const memoryLineCount = (lines: number, locale: HelmxLocale): string => loc(` · ${lines} line${lines === 1 ? '' : 's'}`, ` · ${lines} 行`, locale)

export function memoryDreamSchedule(config: { enabled: boolean; hour: number; timezone: string }, locale: HelmxLocale): string {
  if (!config.enabled) return loc('paused', '已暂停', locale)
  const hh = pad2(config.hour)
  return `${loc(`daily ${hh}:00`, `每天 ${hh}:00`, locale)} · ${config.timezone}`
}

export const memoryDreamCandidates = (count: number, locale: HelmxLocale): string =>
  loc(`${count} pending candidate${count === 1 ? '' : 's'}`, `${count} 条待整理候选`, locale)
export const memoryDreamNextRun = (nextRunAt: number, locale: HelmxLocale): string =>
  `${loc('next run', '下次运行', locale)} ${formatDreamTime(nextRunAt, locale)}`
export const memoryDreamLastError = (error: string, locale: HelmxLocale): string =>
  `${loc('last error', '上次诊断', locale)}: ${error.length > 160 ? `${error.slice(0, 160)}…` : error}`

const LAST_RUN_SKIP_REASONS: Record<string, LocalizedText> = {
  no_conversation_for_model: { en: 'no conversation to resolve the model', 'zh-CN': '无会话可解析模型' },
  memory_missing: { en: 'MEMORY.md missing', 'zh-CN': 'MEMORY.md 缺失' },
  [DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED]: { en: 'external ACP model unsupported', 'zh-CN': '外部 ACP 模型不支持' },
}

export function memoryDreamLastRun(
  record: { lastRunAt?: number; ran: boolean; applied?: boolean; conflict?: boolean; reason?: string; error?: string },
  locale: HelmxLocale,
): string {
  const prefix = loc('last run', '上次整理', locale)
  const head = record.lastRunAt !== undefined ? `${prefix} ${formatDreamTime(record.lastRunAt, locale)}` : prefix
  if (!record.ran) {
    if (record.reason === 'no_candidates') return `${head}: ${loc('skipped (no candidates)', '跳过（无候选）', locale)}`
    const reasonText = record.reason && LAST_RUN_SKIP_REASONS[record.reason]
      ? resolveLocalizedText(LAST_RUN_SKIP_REASONS[record.reason]!, locale)
      : record.reason
    return `${head}: ${loc('skipped', '跳过', locale)}${reasonText ? ` (${reasonText})` : ''}`
  }
  if (record.conflict) return `${head}: ${loc('abandoned (memory edited during the dream)', '放弃写回（整理期间记忆被修改）', locale)}`
  if (record.applied) return `${head}: ${loc('applied', '已应用', locale)}`
  return `${head}: ${loc('failed', '失败', locale)}`
}

const RUN_RESULT_SKIP_MESSAGES: Record<string, LocalizedText> = {
  no_candidates: { en: 'No candidates to organize yet.', 'zh-CN': '暂无可整理的候选。' },
  no_conversation_for_model: { en: 'No conversation is available to resolve the model. Dream skipped.', 'zh-CN': '暂无会话可解析生效模型，已跳过整理。' },
  memory_missing: { en: 'MEMORY.md does not exist; dream skipped.', 'zh-CN': 'MEMORY.md 不存在，已跳过整理。' },
  [DREAM_SKIP_REASON_AGENT_TURN_UNSUPPORTED]: MEMORY_COPY.dreamAgentTurnUnsupportedNotice,
}

export function memoryDreamRunResult(
  result: { ran: boolean; applied?: boolean; conflict?: boolean; reason?: string; consumed?: number; topicsUpserted?: number; topicsDeleted?: number },
  locale: HelmxLocale,
): string {
  if (!result.ran) {
    const known = result.reason ? RUN_RESULT_SKIP_MESSAGES[result.reason] : undefined
    return known ? resolveLocalizedText(known, locale) : loc(`Skipped (${result.reason ?? 'unknown'}).`, `已跳过（${result.reason ?? '未知'}）。`, locale)
  }
  if (result.conflict) return loc('Memory was edited while the dream ran; write-back abandoned, candidates kept.', '整理期间记忆被修改，已放弃写回，候选保留。', locale)
  if (result.applied) {
    const [n, up, del] = [result.consumed ?? 0, result.topicsUpserted ?? 0, result.topicsDeleted ?? 0]
    if (up > 0 || del > 0) {
      return loc(`Dream applied (${n} candidate${n === 1 ? '' : 's'} merged, ${up} topic${up === 1 ? '' : 's'} updated, ${del} deleted).`, `整理完成（合并 ${n} 条候选，更新 ${up} 篇主题，删除 ${del} 篇）。`, locale)
    }
    return loc(`Dream applied (${n} candidate${n === 1 ? '' : 's'} merged).`, `整理完成（合并 ${n} 条候选）。`, locale)
  }
  return loc('Dream ran but nothing was applied.', '整理已运行但未应用改动。', locale)
}
