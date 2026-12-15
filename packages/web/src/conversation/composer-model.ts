import type { ContextReference, ConversationStatus, PromptModelScope } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { insertAtCaret, removeTokenBeforeCaret, replaceSlashToken } from '../lib/commands-model.js'
import { formatModShortcut } from '../shell/shortcuts-model.js'
import type { EditRequestTarget } from '../conversation/timeline-model.js'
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
}

export const draftVersionOf = (
  text: string,
  targetEntryId: number | null,
  attachments: ReadonlyArray<PendingAttachment>,
  references: ReadonlyArray<ContextReference> = [],
): ComposerDraftVersion => ({
  text,
  targetEntryId,
  attachments: attachments.map((a) => a.artifactId),
  references: references.map(contextReferenceKey),
})

export const sameDraftVersion = (a: ComposerDraftVersion, b: ComposerDraftVersion): boolean =>
  a.text === b.text &&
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
  if (!Array.isArray(entry.model)) return ''
  let text = ''
  for (const msg of entry.model) {
    if (!msg || typeof msg !== 'object' || (msg as { role?: unknown }).role !== 'user') continue
    const content = (msg as { content?: unknown }).content
    if (typeof content === 'string') text += content
    else if (Array.isArray(content)) {
      for (const p of content) {
        if (p && typeof p === 'object' && (p as { type?: unknown }).type === 'text' && typeof (p as { text?: unknown }).text === 'string') {
          text += (p as { text: string }).text
        }
      }
    }
  }
  return text
}

export function canConfigureSessionEnv(entries: ReadonlyArray<EnvSubtitleEntry> | undefined, status: string): boolean {
  if (status === 'working' || status === 'blocked' || entries === undefined) return false
  let start = 0
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]!.kind === 'pi.reset') { start = i; break }
  }
  return !entries.slice(start).some((e) => CONVERSATIONAL_ENTRY_KINDS.has(e.kind) || (e.kind === 'pi.reset' && resetHandoffText(e).trim() !== ''))
}

export interface EnvSubtitleInput { profileId: string; nodeId?: string; cwd: string; segments?: number; compact?: boolean }

export function formatEnvSubtitle(input: EnvSubtitleInput, t: WebMessageTranslator): { text: string; tooltip: string } {
  const nodeId = input.nodeId || 'local'
  const tooltip = t('composer.env.subtitleTooltip', { profileId: input.profileId, nodeId, cwd: input.cwd || t('composer.env.notSet') })
  if (input.compact === true) return { text: nodeId === 'local' ? '' : `@${nodeId}`, tooltip }
  const parts = input.cwd.split(/[\\/]+/).filter(Boolean)
  const tail = (parts.length > 0 ? parts : [input.cwd]).slice(-(input.segments ?? 2)).join('/')
  const text =
    nodeId === 'local'
      ? (tail ? `${input.profileId} · ${tail}` : input.profileId)
      : (tail ? `${input.profileId} · @${nodeId}:${tail}` : `${input.profileId} · @${nodeId}`)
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
