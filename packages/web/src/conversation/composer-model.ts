import type { ContextReference, ConversationStatus, PromptModelScope } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { insertAtCaret, matchPluginSlash, removeTokenBeforeCaret, replaceSlashToken, type QualifiedCommand } from '../lib/commands-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import { extractUserMessageText, type EditRequestTarget } from './timeline-model.js'
import { contextReferenceKey, mergeContextReferences } from './context-references.js'
import type { ApplyStarterOptions } from './prompt-templates-model.js'
import { createTemplateSession } from './template-slots-model.js'

export interface PendingAttachment {
  artifactId: string
  name: string
  size: number
  mimeType: string
  localFile?: File
}

export const attachmentsOfEditTarget = (target: EditRequestTarget): PendingAttachment[] =>
  (target.attachments ?? []).map((a) => ({ artifactId: a.id, name: a.name, size: a.size, mimeType: a.mimeType }))

export const referencesOfEditTarget = (target: EditRequestTarget): ContextReference[] =>
  mergeContextReferences([], target.references ?? []).references

export const isHistoricalEdit = (target: EditRequestTarget): boolean => target.entryId !== undefined

export interface ComposerDraftVersion {
  text: string
  targetEntryId: number | null
  attachments: string[]
  references: string[]
  modelOverride?: NextTurnModelOverride
}

export const draftVersionOf = (
  text: string,
  targetEntryId: number | null,
  attachments: ReadonlyArray<PendingAttachment>,
  references: ReadonlyArray<ContextReference> = [],
  modelOverride?: NextTurnModelOverride,
): ComposerDraftVersion => ({
  text,
  targetEntryId,
  attachments: attachments.map((a) => a.artifactId),
  references: references.map(contextReferenceKey),
  ...(modelOverride !== undefined ? { modelOverride } : {}),
})

export const sameDraftVersion = (a: ComposerDraftVersion, b: ComposerDraftVersion): boolean =>
  a.text === b.text &&
  sameNextTurnOverride(a.modelOverride, b.modelOverride) &&
  a.targetEntryId === b.targetEntryId &&
  a.attachments.length === b.attachments.length &&
  a.attachments.every((id, i) => id === b.attachments[i]) &&
  a.references.length === b.references.length &&
  a.references.every((k, i) => k === b.references[i])

export function parseCompactSlashCommand(payload: string): { instructions?: string } | null {
  const trimmed = payload.trim()
  if (trimmed === '/compact') return {}
  if (/^\/compact[\s]/.test(trimmed)) {
    const rest = trimmed.slice('/compact'.length).trim()
    return rest !== '' ? { instructions: rest } : {}
  }
  return null
}

export type ComposerCommand =
  | { kind: 'plugin'; cmd: QualifiedCommand; args?: string }
  | { kind: 'new' }
  | { kind: 'clear' }
  | { kind: 'compact'; instructions?: string }

/** Resolve the trimmed draft the same way for the send button and submission. */
export function resolveComposerCommand(text: string, commands: readonly QualifiedCommand[]): ComposerCommand | undefined {
  if (!text.startsWith('/')) return
  const plugin = matchPluginSlash(text, commands)
  if (plugin) return { kind: 'plugin', ...plugin }
  if (text === '/new') return { kind: 'new' }
  if (text === '/clear') return { kind: 'clear' }
  const compact = parseCompactSlashCommand(text)
  if (compact) return { kind: 'compact', ...compact }
}

export const shouldRestoreEditOnFailure = sameDraftVersion
export const sendingPendingVisible = (sendingInFlight: boolean, status: ConversationStatus): boolean =>
  sendingInFlight && status !== 'working' && status !== 'blocked'

export const getComposerPlaceholder = (working: boolean, isMobile: boolean, t: WebMessageTranslator): string =>
  working
    ? (isMobile ? t('composer.placeholder.workingMobile') : t('composer.placeholder.working', { modEnter: formatModShortcut('Enter') }))
    : (isMobile ? t('composer.placeholder.idleMobile') : t('composer.placeholder.idle', { modV: formatModShortcut('V') }))

export const BUSY_ENTER_DEFAULT = 'steer' as const
export interface SessionEnvBlocker { blocked: boolean; reason: string | null }
export const ENV_BLOCKER_CLEAR: SessionEnvBlocker = { blocked: false, reason: null }
export const busyEnterMode = (modifier: boolean): 'steer' | 'followUp' => (modifier ? 'followUp' : BUSY_ENTER_DEFAULT)

export interface NextTurnModelOverride {
  model?: string
  thinkingLevel?: string
  modelScope?: PromptModelScope
  fromTemplate?: boolean
}

export function normalizeNextTurnOverride(o: NextTurnModelOverride | null | undefined): NextTurnModelOverride | undefined {
  if (!o) return undefined
  const model = o.model?.trim() || undefined
  const thinkingLevel = o.thinkingLevel?.trim() || undefined
  if (!model && !thinkingLevel) return undefined
  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(o.modelScope !== undefined ? { modelScope: o.modelScope } : {}),
    ...(o.fromTemplate === true ? { fromTemplate: true } : {}),
  }
}

export function sameNextTurnOverride(a: NextTurnModelOverride | null | undefined, b: NextTurnModelOverride | null | undefined): boolean {
  const na = normalizeNextTurnOverride(a)
  const nb = normalizeNextTurnOverride(b)
  return na?.model === nb?.model && na?.thinkingLevel === nb?.thinkingLevel && (na?.modelScope ?? 'nextTurn') === (nb?.modelScope ?? 'nextTurn')
}

export function modelSendBlockerKey(
  override: NextTurnModelOverride | undefined,
  hasQueuedInputs: boolean,
  working: boolean,
  pendingAsk: boolean,
): 'composer.send.modelWaitForAsk' | 'composer.send.modelWaitForIdle' | 'composer.send.modelWaitForQueue' | undefined {
  if (override === undefined) return undefined
  if (pendingAsk) return 'composer.send.modelWaitForAsk'
  if (working) return 'composer.send.modelWaitForIdle'
  if (hasQueuedInputs) return 'composer.send.modelWaitForQueue'
  return undefined
}

const CONVERSATIONAL_ENTRY_KINDS: ReadonlySet<string> = new Set([
  'helmx.input',
  'pi.user',
  'pi.assistant',
  'pi.tool-call',
  'pi.tool-result',
  'pi.compaction',
])

export interface EnvSubtitleEntry { kind: string; data?: unknown; model?: unknown }

function resetHandoffText(entry: EnvSubtitleEntry): string {
  if (entry.data && typeof entry.data === 'object' && typeof (entry.data as { handoff?: unknown }).handoff === 'string') {
    return (entry.data as { handoff: string }).handoff
  }
  return extractUserMessageText(entry)
}

export function canConfigureSessionEnv(entries: ReadonlyArray<EnvSubtitleEntry> | undefined, status: string): boolean {
  if (status === 'working' || status === 'blocked' || entries === undefined) return false
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    if (entry.kind === 'pi.reset') return resetHandoffText(entry).trim() === ''
    if (CONVERSATIONAL_ENTRY_KINDS.has(entry.kind)) return false
  }
  return true
}

export interface EnvSubtitleInput { profileLabel: string; nodeId?: string; cwd: string; segments?: number; compact?: boolean }

export function formatEnvSubtitle(input: EnvSubtitleInput, t: WebMessageTranslator): { text: string; tooltip: string } {
  const nodeId = input.nodeId || 'local'
  const { profileLabel } = input
  const tooltip = t('composer.env.subtitleTooltip', { profileLabel, nodeId, cwd: input.cwd || t('composer.env.notSet') })
  if (input.compact === true) return { text: nodeId === 'local' ? '' : `@${nodeId}`, tooltip }
  const parts = input.cwd.split(/[\\/]+/).filter(Boolean)
  const tail = (parts.length > 0 ? parts : [input.cwd]).slice(-(input.segments ?? 2)).join('/')
  const text =
    nodeId === 'local'
      ? (tail ? `${profileLabel} · ${tail}` : profileLabel)
      : (tail ? `${profileLabel} · @${nodeId}:${tail}` : `${profileLabel} · @${nodeId}`)
  return { text, tooltip }
}

export interface EnvDraft { nodeId: string; cwd: string }
export const envDraftOnNodeChange = (current: EnvDraft, nextNodeId: string): EnvDraft =>
  nextNodeId === current.nodeId ? current : { nodeId: nextNodeId, cwd: '' }

export function envDraftError(draft: EnvDraft, t: WebMessageTranslator): string | null {
  const cwd = draft.cwd.trim()
  if (cwd === '') return t('composer.env.errorRequired')
  if (!cwd.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(cwd)) return t('composer.env.errorAbsolute')
  return null
}

// ── Read-only environment telemetry (after the first message locks the env) ──
// The conversation top bar already shows "profile · cwd-tail" / "@node:cwd-tail", so the composer only repeats
// what that subtitle cannot say: a node or directory that deviates from the profile/model default, an offline
// node, or a managed worktree checkout. Local + default + online stays silent.

export interface ConversationDefaultEnv { nodeId: string; cwd?: string }
export interface ConversationDefaultEnvInput {
  profileNodeId?: string; profileCwd?: string
  /** Model catalog default (`defaultNodeId` / `defaultCwd` of the effective model or tier), which overrides the profile. */
  modelNodeId?: string; modelCwd?: string
}

/** Same precedence as the standby page: model default > profile pinned node/cwd > local node with unknown cwd. */
export function resolveConversationDefaultEnv(input: ConversationDefaultEnvInput): ConversationDefaultEnv {
  const profileNodeId = input.profileNodeId?.trim() || 'local'
  const nodeId = input.modelNodeId?.trim() || profileNodeId
  const profileCwd = input.profileCwd?.trim() || undefined
  const modelCwd = input.modelCwd?.trim() || undefined
  const cwd = modelCwd ?? (nodeId === profileNodeId ? profileCwd : undefined)
  return { nodeId, ...(cwd !== undefined ? { cwd } : {}) }
}

/** Helmx-managed `<repo>/.helmx-worktrees/<name>` and the documented manual `<repo>-worktrees/<name>` fallback. */
const WORKTREE_CWD_PATTERN = /(?:^|[\\/])\.helmx-worktrees[\\/]|(?:^|[\\/])[^\\/]+-worktrees[\\/]/
export const isWorktreeCwd = (cwd: string): boolean => WORKTREE_CWD_PATTERN.test(cwd)

const normalizeCwd = (cwd: string): string => {
  const trimmed = cwd.trim()
  if (trimmed === '') return ''
  const stripped = trimmed.replace(/[\\/]$/, '')
  return stripped === '' ? trimmed : stripped
}

export interface ComposerEnvTelemetryInput { nodeId: string; cwd: string; defaultEnv: ConversationDefaultEnv; nodeOnline?: boolean }
export interface ComposerEnvTelemetry {
  /** Any reason to render the row at all. */
  visible: boolean
  /** The execution node is not the profile/model default node. */
  nodeDiffers: boolean
  offline: boolean
  worktree: boolean
  /** The directory is known to differ from the profile/model default. */
  nonDefaultCwd: boolean
  /** The profile/model default directory when known (for the "differs from default" hint). */
  defaultCwd?: string
  showNode: boolean
  showCwd: boolean
}

export function resolveComposerEnvTelemetry({ nodeId, cwd, defaultEnv, nodeOnline }: ComposerEnvTelemetryInput): ComposerEnvTelemetry {
  const nodeDiffers = nodeId !== defaultEnv.nodeId
  const offline = nodeOnline === false
  const worktree = isWorktreeCwd(cwd)
  const nonDefaultCwd = defaultEnv.cwd !== undefined && cwd.trim() !== '' && normalizeCwd(cwd) !== normalizeCwd(defaultEnv.cwd)
  const showNode = nodeDiffers || offline
  const showCwd = cwd.trim() !== '' && (worktree || nonDefaultCwd || nodeDiffers)
  return { visible: showNode || showCwd, nodeDiffers, offline, worktree, nonDefaultCwd, ...(defaultEnv.cwd !== undefined ? { defaultCwd: defaultEnv.cwd } : {}), showNode, showCwd }
}

// ── Short-screen idle collapse ───────────────────────────────────────────────
// Only when the viewport is short AND this conversation's dock shows pending cards: an empty, unfocused
// composer folds to a single row so the context above keeps its room. Any draft, attachment, reference,
// upload, edit/command/template/recovery state or env blocker keeps the full composer.

export const COMPOSER_COLLAPSE_MAX_HEIGHT_PX = 500
export const COMPOSER_COLLAPSE_MEDIA_QUERY = `(max-height: ${COMPOSER_COLLAPSE_MAX_HEIGHT_PX}px)`

export interface ComposerCollapseInput {
  shortViewport: boolean
  hasPendingAsks: boolean
  focused: boolean
  /** Draft text, attachments, references and uploads are all empty. */
  draftEmpty: boolean
  /** Editing, running command, template session, recovery banner or env blocker in flight. */
  stateful: boolean
}
export const resolveComposerCollapsed = (i: ComposerCollapseInput): boolean =>
  i.shortViewport && i.hasPendingAsks && i.draftEmpty && !i.stateful && !i.focused

export type TemplateApplyReasonKey = 'composer.draft.handleBeforeStarter' | 'composer.draft.clearTextBeforeTemplate'
export type TemplateApplyDecision =
  | { readonly kind: 'blocked'; readonly reasonKey: TemplateApplyReasonKey }
  | { readonly kind: 'template'; readonly init: NonNullable<ReturnType<typeof createTemplateSession>> }
  | { readonly kind: 'plain'; readonly text: string; readonly nextCaret: number; readonly shouldAutoSend: boolean }

type TextareaSelection = Pick<HTMLTextAreaElement, 'selectionStart' | 'selectionEnd'> | null

export function resolveStarterApplication(
  currentText: string,
  hasTemplateSession: boolean,
  textarea: TextareaSelection,
  prompt: string,
  options?: ApplyStarterOptions,
): TemplateApplyDecision {
  if (hasTemplateSession) return { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' }
  const onlyIfEmpty = options?.onlyIfEmpty === true
  const templateInit = createTemplateSession(prompt)
  const selStart = !onlyIfEmpty && textarea ? (textarea.selectionStart ?? currentText.length) : 0
  const selEnd = !onlyIfEmpty && textarea ? (textarea.selectionEnd ?? selStart) : 0
  if (templateInit !== null) {
    const remaining = (onlyIfEmpty ? currentText : currentText.slice(0, selStart) + currentText.slice(selEnd)).trim()
    return remaining !== ''
      ? { kind: 'blocked', reasonKey: onlyIfEmpty ? 'composer.draft.handleBeforeStarter' : 'composer.draft.clearTextBeforeTemplate' }
      : { kind: 'template', init: templateInit }
  }
  const empty = currentText.trim() === ''
  const shouldAutoSend = options?.autoSend === true && empty
  if (onlyIfEmpty) return empty ? { kind: 'plain', text: prompt, nextCaret: prompt.length, shouldAutoSend } : { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' }
  if (!textarea) { const text = currentText + prompt; return { kind: 'plain', text, nextCaret: text.length, shouldAutoSend } }
  const { next, nextCaret } = insertAtCaret(currentText, selStart, prompt, selEnd)
  return { kind: 'plain', text: next, nextCaret, shouldAutoSend }
}

export function resolveSlashTemplateApplication(
  currentText: string,
  hasTemplateSession: boolean,
  textarea: TextareaSelection,
  prompt: string,
  options?: { autoSend?: boolean },
): TemplateApplyDecision {
  if (hasTemplateSession) return { kind: 'blocked', reasonKey: 'composer.draft.handleBeforeStarter' }
  const caret = textarea?.selectionStart ?? currentText.length
  const remaining = removeTokenBeforeCaret(currentText, caret).next.trim()
  const templateInit = createTemplateSession(prompt)
  if (templateInit !== null) {
    return remaining !== '' ? { kind: 'blocked', reasonKey: 'composer.draft.clearTextBeforeTemplate' } : { kind: 'template', init: templateInit }
  }
  const { next, nextCaret } = replaceSlashToken(currentText, caret, prompt)
  return { kind: 'plain', text: next, nextCaret, shouldAutoSend: options?.autoSend === true && remaining === '' }
}
