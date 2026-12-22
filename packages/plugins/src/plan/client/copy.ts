/**
 * Bilingual display copy dictionary for builtin:plan client surfaces (en / zh-CN).
 * Zero Emoji; concise engineering language (Fast Refresh friendly).
 */
import { DEFAULT_HELMX_LOCALE, resolveLocalizedText, type HelmxLocale, type LocalizedText } from '@helmx/ui'
import type { PlanMode, PlanProposeOutcome } from './types.ts'

const isZh = (locale: HelmxLocale): boolean => locale === 'zh-CN'

export const PLAN_COPY = {
  // Unified + menu item & active-only toolbar pill
  menuLabel: { en: 'Plan mode', 'zh-CN': '计划模式' },
  toolbarNormal: { en: 'Plan', 'zh-CN': '计划' },
  toolbarPlanning: { en: 'Plan', 'zh-CN': '计划' },
  toolbarAwaiting: { en: 'Awaiting approval', 'zh-CN': '待审批' },
  toolbarTitleNormal: { en: 'Plan mode is off — click to enter plan mode (Ctrl+.)', 'zh-CN': '计划模式已关闭 — 点击进入计划模式 (Ctrl+.)' },
  toolbarTitlePlanning: { en: 'Plan mode active — click to exit plan mode (Ctrl+.)', 'zh-CN': '计划模式已开启 — 点击退出计划模式 (Ctrl+.)' },
  toolbarTitleAwaiting: { en: 'Plan awaiting approval — click to toggle plan mode (Ctrl+.)', 'zh-CN': '计划等待审批 — 点击切换计划模式 (Ctrl+.)' },
  toolbarTitleStandbyNormal: { en: 'Start first message in plan mode (Ctrl+.)', 'zh-CN': '首条消息将以计划模式开始 (Ctrl+.)' },
  toolbarTitleStandbyArmed: { en: 'Plan mode armed for first message — click to cancel (Ctrl+.)', 'zh-CN': '已预设首条消息进入计划模式 — 点击取消 (Ctrl+.)' },

  // Active tray (single quiet line + on-demand preview; exit lives in the toolbar pill)
  trayRegionAria: { en: 'Active plan mode', 'zh-CN': '进行中的计划模式' },
  trayPlanningStatus: { en: 'Planning', 'zh-CN': '计划中' },
  trayAwaitingStatus: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
  trayNoDraftHint: { en: 'No draft saved yet', 'zh-CN': '暂未保存计划草稿' },
  trayOpenPlan: { en: 'View plan', 'zh-CN': '查看计划' },
  trayExpand: { en: 'Expand plan details', 'zh-CN': '展开计划详情' },
  trayCollapse: { en: 'Collapse plan details', 'zh-CN': '收起计划详情' },

  // Workbench panel
  panelTitle: { en: 'Plan', 'zh-CN': '执行计划' },
  modeNormal: { en: 'Normal', 'zh-CN': '普通模式' },
  modePlanning: { en: 'Planning', 'zh-CN': '计划模式' },
  modeAwaiting: { en: 'Awaiting approval', 'zh-CN': '等待审批' },
  enterPlanning: { en: 'Enter plan mode', 'zh-CN': '进入计划模式' },
  exitPlanning: { en: 'Exit plan mode', 'zh-CN': '退出计划模式' },
  loading: { en: 'Loading plan…', 'zh-CN': '正在加载计划…' },
  loadError: { en: 'Failed to sync plan state.', 'zh-CN': '计划状态同步失败。' },
  retry: { en: 'Retry', 'zh-CN': '重试' },
  noConversation: { en: 'Select a conversation to view its plan.', 'zh-CN': '请选择一个会话以查看执行计划。' },
  ineligibleConversation: { en: 'Plan mode is only available on top-level human conversations.', 'zh-CN': '仅顶层人类直连会话支持计划模式。' },
  emptyTitle: { en: 'No plan draft yet', 'zh-CN': '暂无计划草稿' },
  emptyHint: { en: 'Enter plan mode to draft and review an implementation plan before making edits.', 'zh-CN': '进入计划模式后，可先起草并审阅执行计划再开始修改。' },
  draftEmptyMarkdown: { en: 'Plan draft body is empty.', 'zh-CN': '计划草稿内容为空。' },
  copyDraft: { en: 'Copy plan', 'zh-CN': '复制计划' },
  editDraft: { en: 'Edit', 'zh-CN': '编辑' },
  saveDraft: { en: 'Save', 'zh-CN': '保存' },
  cancelEdit: { en: 'Cancel', 'zh-CN': '取消' },
  editTitleLabel: { en: 'Plan title', 'zh-CN': '计划标题' },
  editMarkdownLabel: { en: 'Plan markdown', 'zh-CN': '计划内容' },
  loadLatestDraft: { en: 'Load latest', 'zh-CN': '加载最新版' },
  viewModePreview: { en: 'Preview', 'zh-CN': '预览' },
  viewModeAria: { en: 'Plan draft view mode', 'zh-CN': '计划草稿视图模式' },
  diffNoChanges: { en: 'No content changes from the previous draft.', 'zh-CN': '与上一版草稿相比无内容变化。' },
  diffTooLarge: { en: 'Diff is too large to render inline; switch to Preview to read the full draft.', 'zh-CN': '差异内容过大，暂不支持行内对比，请切回「预览」查看完整草稿。' },
  diffTitleChanged: { en: 'Title changed', 'zh-CN': '标题变更' },
  approvedSectionTitle: { en: 'Latest Approved Plan', 'zh-CN': '最近已批准计划' },
  approvedKvPlan: { en: 'Plan', 'zh-CN': '计划' },
  approvedKvArtifact: { en: 'Artifact', 'zh-CN': '产物' },
  approvedKvApprovedAt: { en: 'Approved', 'zh-CN': '批准时间' },
  approvedKvHandoff: { en: 'Context handoff', 'zh-CN': '上下文交接' },
  approvedKvExecutionProfile: { en: 'Execution profile', 'zh-CN': '执行角色' },
  approvedKvHandoffConversation: { en: 'Handoff conversation', 'zh-CN': '交接会话' },
  approvedKvExecutionModel: { en: 'Execution model', 'zh-CN': '执行模型' },
  handoffYes: { en: 'Fresh context', 'zh-CN': '新上下文执行' },
  handoffCrossProfile: { en: 'New conversation', 'zh-CN': '跨角色新会话' },

  // Tool rows
  toolSaveTitle: { en: 'Save plan', 'zh-CN': '保存计划' },
  toolProposeTitle: { en: 'Propose plan', 'zh-CN': '提交计划审批' },
  toolStatusRunning: { en: 'Running', 'zh-CN': '运行中' },
  toolStatusSaved: { en: 'Saved', 'zh-CN': '已保存' },
  toolStatusDone: { en: 'Completed', 'zh-CN': '已完成' },
  toolStatusError: { en: 'Failed', 'zh-CN': '失败' },
  toolFallbackUnavailable: { en: 'Details unavailable', 'zh-CN': '暂无结构化摘要' },
  toolOpenWorkbench: { en: 'Open Plan panel', 'zh-CN': '在工作台查看计划' },

  // Tool detail (one call's own facts: presentationMeta + input; never the live draft)
  detailSize: { en: 'Size', 'zh-CN': '篇幅' },
  detailSummary: { en: 'Summary', 'zh-CN': '摘要' },
  detailDecision: { en: 'Decision', 'zh-CN': '审批结论' },
  detailPlanBody: { en: 'Plan body', 'zh-CN': '计划正文' },
  detailPlanPanel: { en: 'Plan panel', 'zh-CN': '计划面板' },
  detailOpenCurrentPlan: { en: 'Open current plan', 'zh-CN': '查看当前计划' },
  detailSaving: { en: 'Saving the plan draft…', 'zh-CN': '正在保存计划草稿…' },
  detailAwaitingApproval: { en: 'Waiting for the approval decision…', 'zh-CN': '等待审批决定…' },

  // Propose outcomes
  outcomeApproved: { en: 'Approved', 'zh-CN': '已批准' },
  outcomeApprovedHandoff: { en: 'Approved · Fresh context', 'zh-CN': '已批准 · 新上下文' },
  outcomeRevised: { en: 'Revision requested', 'zh-CN': '退回修改' },
  outcomeCancelled: { en: 'Cancelled', 'zh-CN': '已取消' },
  outcomeSuperseded: { en: 'Superseded', 'zh-CN': '已失效' },
  outcomeError: { en: 'Failed', 'zh-CN': '失败' },

  // Action labels
  actionToggle: { en: 'Toggle plan mode', 'zh-CN': '切换计划模式' },
  actionUpdateDraft: { en: 'Save plan draft', 'zh-CN': '保存计划草稿' },

  // Goal-driven handoff confirmation dialog (/handoff [@profile] <goal>)
  handoffDialogTitle: { en: 'Confirm handoff draft', 'zh-CN': '确认交接草稿' },
  handoffTargetLabel: { en: 'Target profile', 'zh-CN': '目标角色' },
  handoffCwdLabel: { en: 'Working directory', 'zh-CN': '工作目录' },
  handoffGoalLabel: { en: 'Goal', 'zh-CN': '目标' },
  handoffTitleLabel: { en: 'New conversation title', 'zh-CN': '新会话标题' },
  handoffDraftLabel: { en: 'Opening message', 'zh-CN': '开场消息' },
  handoffDraftHint: {
    en: 'Sent verbatim as the first message of a new conversation under the target profile. Cancelling creates nothing.',
    'zh-CN': '确认后原样作为目标角色新会话的首条消息发送；取消不会创建会话。',
  },
  handoffGenerating: { en: 'Generating handoff draft…', 'zh-CN': '正在生成交接草稿…' },
  handoffSubmitting: { en: 'Creating handoff conversation…', 'zh-CN': '正在创建交接会话…' },
  handoffFailedTitle: { en: 'Handoff failed', 'zh-CN': '交接失败' },
  handoffConfirm: { en: 'Confirm handoff', 'zh-CN': '确认交接' },
  handoffRegenerate: { en: 'Regenerate draft', 'zh-CN': '重新生成草稿' },
  handoffTargetChangedHint: {
    en: 'The target profile, node, or working directory changed after this draft was prepared. Regenerate the draft, review it, then confirm again.',
    'zh-CN': '目标角色、节点或工作目录在草稿生成后已变化。请重新生成草稿，核对后再确认。',
  },
  handoffCancel: { en: 'Cancel', 'zh-CN': '取消' },
  handoffTitleInvalid: { en: 'Title must be 1-120 characters.', 'zh-CN': '标题须为 1-120 个字符。' },
  handoffDraftInvalid: { en: 'Opening message cannot be empty and must stay within 128 KiB.', 'zh-CN': '开场消息不能为空且不得超过 128 KiB。' },
} as const satisfies Record<string, LocalizedText>

const OUTCOME_COPY: Record<PlanProposeOutcome, LocalizedText> = {
  approved: PLAN_COPY.outcomeApproved,
  approved_handoff: PLAN_COPY.outcomeApprovedHandoff,
  revised: PLAN_COPY.outcomeRevised,
  cancelled: PLAN_COPY.outcomeCancelled,
  superseded: PLAN_COPY.outcomeSuperseded,
  error: PLAN_COPY.outcomeError,
}

export const planVersionLabel = (version: number): string => `v${version}`

export const planModeLabel = (mode: PlanMode, awaitingApproval: boolean, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  resolveLocalizedText(awaitingApproval ? PLAN_COPY.modeAwaiting : mode === 'planning' ? PLAN_COPY.modePlanning : PLAN_COPY.modeNormal, locale)

export const planOutcomeLabel = (outcome: PlanProposeOutcome, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  resolveLocalizedText(OUTCOME_COPY[outcome], locale)

export const planSaveStatsLabel = (lineCount: number, charCount: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `${lineCount} 行 · ${charCount} 字符` : `${lineCount} ${lineCount === 1 ? 'line' : 'lines'} · ${charCount} chars`

export const planUpdatedLabel = (formattedTimestamp: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `更新于 ${formattedTimestamp}` : `Updated ${formattedTimestamp}`

export const planStaleDraftWarning = (latestVersion: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale)
    ? `草稿已在外部更新至 v${latestVersion}，直接保存将触发版本冲突。`
    : `Draft updated externally to v${latestVersion}. Saving may conflict.`

export const planActionFailedNotice = (actionLabel: string, message: string, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `${actionLabel}失败：${message}` : `${actionLabel} failed: ${message}`

export const planDiffTabLabel = (prevVersion: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `对比 v${prevVersion}` : `Diff v${prevVersion}`

export const planDiffSkippedLabel = (count: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `… 省略 ${count} 行未改动内容 …` : `… ${count} unchanged ${count === 1 ? 'line' : 'lines'} omitted …`

export const planHandoffConversationLabel = (conversationId: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string =>
  isZh(locale) ? `打开会话 #${conversationId}` : `Open conversation #${conversationId}`

/** `sourceCount` = entries fed into the distillation (not the model's actual citations); empty for goal-less handoffs. */
export const planHandoffSourceLabel = (conversationId: number, sourceCount: number, locale: HelmxLocale = DEFAULT_HELMX_LOCALE): string => {
  const base = isZh(locale) ? `来源：会话 #${conversationId}` : `Source: conversation #${conversationId}`
  if (sourceCount <= 0) return base
  return isZh(locale) ? `${base} · 材料 ${sourceCount} 条` : `${base} · ${sourceCount} source ${sourceCount === 1 ? 'entry' : 'entries'}`
}
