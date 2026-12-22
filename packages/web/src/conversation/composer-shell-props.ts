import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
/**
 * Shared `ComposerInputShell` prop-group builders and shell-wiring hooks for
 * both active `Composer` and `StandbyComposer`. Pure .ts (Fast Refresh safe).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type * as React from 'react'
import {
  COMPOSER_MENU_SLOT,
  resolveLocalizedText,
  type ContextReference,
  type ConversationScopeTarget,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { buildSlashMenuItems, findComposerShortcutCommand, type QualifiedCommand, type SlashMenuItem } from '../lib/commands-model.js'
import { completersForTrigger } from './composer-completion-model.js'
import { isImeComposing } from '../lib/ime.js'
import {
  useConversations,
  useGroupedUi,
  useHelmxExternalStore,
  usePluginCatalogReady,
  usePlugins,
  useSkills,
  useStoreActions,
  useTemplates,
} from '../lib/store-context.js'
import { shouldOpenCenterInRightSplit } from '../lib/types.js'
import { useIsMobileViewport } from '../lib/use-media-query.js'
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { SkillScope } from '../skills/skill-scope-model.js'
import { useScopedSkillCatalog } from '../skills/use-scoped-skills.js'
import type {
  ComposerCompletionGroupProps,
  ComposerDndGroupProps,
  ComposerDraftGroupProps,
  ComposerInputShellProps,
  ComposerPlusMenuGroupProps,
  ComposerReferenceItem,
} from './ComposerInputShell.js'
import { resolveVerifiedAuthorizedArtifact, type DroppedArtifactDescriptor } from './composer-drag-drop.js'
import type { PendingAttachment } from './composer-model.js'
import { contextReferenceKey, contextReferenceTooltip, resolveContextReferenceAction } from './context-references.js'
import { focusComposerInput } from './conversation-stores.js'
import { isComposerSubmitEnterEvent } from './keybindings-model.js'
import { mergePromptTemplates, presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset, type ResolvedPromptTemplate } from './prompt-templates-model.js'
import { slashMenuSkillsWithScope } from './slash-menu-skills.js'
import { updateTemplateSessionValue, type TemplateSessionState } from './template-slots-model.js'
import { useComposerAttachments, type UseComposerAttachmentsResult } from './use-composer-attachments.js'
import { autoGrowTextarea, useComposerPopovers, useElementWidthResize, type UseComposerPopoversResult } from './use-composer-popovers.js'

export interface UseComposerCompletionsResult extends UseComposerPopoversResult {
  slashMenuItems: SlashMenuItem[]
}
export type PlusMenuFileHandlers = Pick<UseComposerAttachmentsResult, 'fileInputRef' | 'openFilePicker' | 'onFileInputChange'>
export type PlusMenuContent = Omit<ComposerPlusMenuGroupProps, 'fileInputRef' | 'onOpenFilePicker' | 'onFileInputChange'>

export interface ComposerDraftGroupOptions {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  ariaLabel: string
  value: string
  placeholder: string
  readOnly?: boolean
  onDraftTextChange: (nextValue: string) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  completions: UseComposerCompletionsResult
  fileHandlers: Pick<UseComposerAttachmentsResult, 'onPaste'>
}

export const buildComposerDraftGroup = ({
  textareaRef,
  ariaLabel,
  value,
  placeholder,
  readOnly,
  onDraftTextChange,
  onKeyDown,
  completions,
  fileHandlers,
}: ComposerDraftGroupOptions): ComposerDraftGroupProps => ({
  textareaRef,
  ariaLabel,
  value,
  ...(readOnly !== undefined ? { readOnly } : {}),
  placeholder,
  onTextChange: (nextValue, caret) => { onDraftTextChange(nextValue); completions.detectPopover(nextValue, caret) },
  onKeyUp: completions.handleTextareaKeyUp,
  onClick: completions.handleTextareaClick,
  onKeyDown,
  onPaste: fileHandlers.onPaste,
})

export const buildComposerDndGroup = ({ dragging, onDragEnter, onDragOver, onDragLeave, onDrop }: UseComposerAttachmentsResult): ComposerDndGroupProps => ({
  dragging,
  onDragEnter,
  onDragOver,
  onDragLeave,
  onDrop,
})

export const buildComposerPlusMenuGroup = (fileHandlers: PlusMenuFileHandlers, menu: PlusMenuContent): ComposerPlusMenuGroupProps => ({
  fileInputRef: fileHandlers.fileInputRef,
  onOpenFilePicker: fileHandlers.openFilePicker,
  onFileInputChange: fileHandlers.onFileInputChange,
  ...menu,
})

export const buildComposerCompletionGroup = (c: UseComposerCompletionsResult): ComposerCompletionGroupProps => ({
  slashOpen: c.slashOpen,
  popoverQuery: c.popoverQuery,
  slashMenuItems: c.slashMenuItems,
  detectPopover: c.detectPopover,
  onPickSlash: c.applySlashPick,
  onCloseSlash: c.closeSlashPopover,
  completionOpen: c.completionOpen,
  completionTrigger: c.completionTrigger,
  completionSnapshot: c.completionSnapshot,
  onPickCompletion: c.applyCompletionPick,
  onSelectCompletionCategory: c.selectCompletionCategory,
  onClearCompletionCategory: c.clearCompletionCategory,
  onCloseCompletion: c.closeCompletionPopover,
})

export interface ComposerTemplateHandleLike {
  readonly validateAndFocusMissing: () => boolean
}

export function validateComposerTemplate(
  session: TemplateSessionState | undefined,
  handleRef: React.RefObject<ComposerTemplateHandleLike | null>,
): boolean {
  return session === undefined || handleRef.current === null || handleRef.current.validateAndFocusMissing()
}

export function useTemplateExitFocus(
  templateSession: TemplateSessionState | undefined,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
): (mode: 'end' | 'start' | null) => void {
  const pendingRef = useRef<'end' | 'start' | null>(null)
  useEffect(() => {
    if (templateSession !== undefined || pendingRef.current === null) return
    const mode = pendingRef.current
    pendingRef.current = null
    focusComposerInput(textareaRef, mode)
  }, [templateSession, textareaRef])
  return useCallback((mode: 'end' | 'start' | null) => { pendingRef.current = mode }, [])
}

export function useComposerTemplateControls(opts: {
  templateSession: TemplateSessionState | undefined
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  readSession: () => TemplateSessionState | undefined
  onPatch: (patch: { text?: string; templateSession: TemplateSessionState | undefined }) => void
  onClear?: () => void
}) {
  const { templateSession, textareaRef, readSession, onPatch, onClear } = opts
  const scheduleExitFocus = useTemplateExitFocus(templateSession, textareaRef)
  const updateTemplateSlot = useCallback((name: string, value: string): void => {
    const current = readSession()
    if (!current) return
    const next = updateTemplateSessionValue(current, name, value)
    onPatch({ text: next.text, templateSession: next.session })
  }, [onPatch, readSession])
  const exitTemplateToPlainText = useCallback((): void => {
    if (!readSession()) return
    scheduleExitFocus('end')
    onPatch({ templateSession: undefined })
  }, [onPatch, readSession, scheduleExitFocus])
  const clearTemplateSession = useCallback((): void => {
    scheduleExitFocus('start')
    if (onClear) onClear()
    else onPatch({ text: '', templateSession: undefined })
  }, [onClear, onPatch, scheduleExitFocus])
  return { scheduleExitFocus, updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession }
}

/** Shared authorized-artifact drop resolver for Composer and StandbyComposer. */
export function useComposerArtifactDrop(opts: {
  targetConversationId: number | undefined
  scopeIdentity: string | number
  onAccept: (attachment: PendingAttachment, targetConversationId: number, scopeIdentity: string | number) => void
}) {
  const externalStore = useHelmxExternalStore()
  const conversations = useConversations()
  const { loadConversationArtifacts, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const activeScopeRef = useRef(opts.scopeIdentity)
  activeScopeRef.current = opts.scopeIdentity
  const onAcceptRef = useRef(opts.onAccept)
  onAcceptRef.current = opts.onAccept

  const handleDropArtifacts = useCallback(
    (dropped: ReadonlyArray<DroppedArtifactDescriptor>): void => {
      const targetId = opts.targetConversationId
      const scopeId = opts.scopeIdentity
      void (async () => {
        for (const att of dropped) {
          if (targetId === undefined) {
            pushNotice({
              type: 'notification',
              level: 'warning',
              title: t(att.conversationId === undefined ? 'composer.attach.untrustedSource' : 'composer.attach.crossConversationRejected'),
            })
            continue
          }
          const result = await resolveVerifiedAuthorizedArtifact(targetId, conversations, att, {
            getCachedArtifacts: (cid) => externalStore?.getConversationArtifactsMap()[cid],
            fetchConversationArtifacts: async (cid) => {
              try { return await loadConversationArtifacts(cid, { silent: true }) } catch { return undefined }
            },
          })
          if (activeScopeRef.current !== scopeId) return
          if (result.ok) { onAcceptRef.current(result.attachment, targetId, scopeId); continue }
          pushNotice({
            type: 'notification',
            level: 'warning',
            title: t(
              result.reason === 'untrusted_source' ? 'composer.attach.untrustedSource'
                : result.reason === 'oversized' ? 'composer.attach.tooLarge'
                : 'composer.attach.crossConversationRejected',
            ),
            target: { kind: 'conversation', conversationId: targetId },
          })
        }
      })()
    },
    [conversations, externalStore, loadConversationArtifacts, opts.scopeIdentity, opts.targetConversationId, pushNotice, t],
  )

  const handleDropRejectedArtifact = useCallback(() => {
    pushNotice({
      type: 'notification',
      level: 'warning',
      title: t('composer.attach.untrustedSource'),
      ...(opts.targetConversationId !== undefined ? { target: { kind: 'conversation', conversationId: opts.targetConversationId } } : {}),
    })
  }, [opts.targetConversationId, pushNotice, t])

  return { handleDropArtifacts, handleDropRejectedArtifact }
}

export interface ComposerShellWiringInput {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  draftText: string
  readLiveDraft: () => string
  setDraftState: (next: string) => void
  ariaLabel: string
  placeholder: string | ((isMobile: boolean) => string)
  locked?: boolean
  isSplit?: boolean
  shortcutActive?: boolean
  conversation: ConversationSummary | undefined
  scopeTarget?: ConversationScopeTarget
  profile: Profile | undefined
  skillScope: SkillScope | undefined
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  commandRegistry?: ComposerCommandRegistry
  onRunPluginCommand: (cmd: QualifiedCommand) => void
  onRunPluginCommandDirect: (cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => void
  resetKey: string | number
  references: ReadonlyArray<ContextReference>
  onStageReference: (ref: ContextReference) => void
  onRemoveReference: (ref: ContextReference) => void
  referencesDisabled?: boolean
  onFiles: (files: File[]) => void
  onDropReferences?: (references: ContextReference[]) => void
  onDropArtifacts?: (artifacts: DroppedArtifactDescriptor[]) => void
  onDropRejectedArtifact?: (count: number) => void
  commandsDisabled?: boolean
  /** Disables the `+` "Prompt templates" entry while a send is in flight (the resolvers still guard direct `/` picks). */
  startersDisabled?: boolean
  renderMenuSlot: (closeMenu: () => void) => React.ReactNode
  /** Selection-aware template application used by the `+` menu picker (plain text replaces the selection, slots need an empty remainder). */
  onApplyStarter?: (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => void
  onApplySlashTemplate?: (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
  onSubmitEnter: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onExtraKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>, completions: UseComposerCompletionsResult) => void
}

export interface ComposerShellWiringResult {
  shellProps: Pick<ComposerInputShellProps, 'references' | 'shortcuts' | 'draft' | 'dnd' | 'plusMenu' | 'completions'>
  onPaste: UseComposerAttachmentsResult['onPaste']
  returnFocusToTextarea: () => boolean
}

export function useComposerShellWiring(input: ComposerShellWiringInput): ComposerShellWiringResult {
  const externalStore = useHelmxExternalStore()
  const { openTarget, openFilePreview, openArtifactPreview, openRightWorkbench } = useStoreActions()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const pluginCatalogReady = usePluginCatalogReady()
  const skills = useSkills()
  const globalTemplates = useTemplates()
  const { locale, t } = useWebLocale()
  const isMobile = useIsMobileViewport()
  const panel: 'primary' | 'split' = input.isSplit ? 'split' : 'primary'
  const { textareaRef, locked, onRemoveReference } = input

  useLayoutEffect(() => { autoGrowTextarea(textareaRef.current) }, [textareaRef, input.draftText, isMobile])
  useElementWidthResize(textareaRef, () => autoGrowTextarea(textareaRef.current))

  const plusMenuCommands = useMemo(() => {
    const slotIds = new Set(groupedUi.pluginSlots.filter((e) => e.spec.target === COMPOSER_MENU_SLOT).map((e) => e.pluginId))
    return input.slashPluginCommands.filter((cmd) => !slotIds.has(cmd.pluginId))
  }, [input.slashPluginCommands, groupedUi.pluginSlots])

  const profileStarters = input.profile?.starters?.length ? input.profile.starters : undefined
  // One template source for both `/` and the `+` menu "Prompt templates" picker: role starters merged with global templates.
  const mergedTemplates = useMemo(() => mergePromptTemplates(profileStarters, globalTemplates), [profileStarters, globalTemplates])
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) => input.onApplySlashTemplate?.(tpl.prompt, presetOfTemplate(tpl), tpl.autoSend === true ? { autoSend: true } : undefined),
    [input.onApplySlashTemplate],
  )
  // `/` picks replace the typed token; `+` picks keep the draft untouched until the choice and then apply over the selection.
  const handlePickStarter = useCallback(
    (tpl: ResolvedPromptTemplate): void => input.onApplyStarter?.(tpl.prompt, presetOfTemplate(tpl), tpl.autoSend === true ? { autoSend: true } : undefined),
    [input.onApplyStarter],
  )
  const namespaceSources = useMemo(
    () => completersForTrigger(groupedUi.composerCompleters, '/', input.conversation, input.scopeTarget).filter((item) => item.spec.namespace !== undefined),
    [groupedUi.composerCompleters, input.conversation, input.scopeTarget],
  )
  const namespacePrefixes = useMemo(
    () => new Set(namespaceSources.map((item) => item.spec.namespace!.canonicalPrefix)),
    [namespaceSources],
  )

  const popovers = useComposerPopovers({
    textareaRef,
    draftText: input.draftText,
    readLiveDraft: input.readLiveDraft,
    setDraftState: input.setDraftState,
    completers: groupedUi.composerCompleters,
    conversation: input.conversation,
    scopeTarget: input.scopeTarget,
    profileId: input.profile?.id,
    namespacePrefixes,
    resetKey: input.resetKey,
    onStageReference: input.onStageReference,
    disabled: locked ?? false,
  })
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const scopedSkillCatalog = useScopedSkillCatalog(input.skillScope, t)
  const availableSkills = useMemo(
    () => slashMenuSkillsWithScope(input.profile, skills, enabledPluginIds, scopedSkillCatalog.catalog?.skills),
    [input.profile, skills, enabledPluginIds, scopedSkillCatalog.catalog],
  )
  const staticSlashMenuItems = useMemo(
    () =>
      buildSlashMenuItems(availableSkills, input.slashPluginCommands, input.onRunPluginCommand, locale, t, {
        templates: input.onApplySlashTemplate !== undefined ? mergedTemplates : undefined,
        onSelectTemplate: input.onApplySlashTemplate !== undefined ? handleSelectSlashTemplate : undefined,
      }),
    [availableSkills, input.slashPluginCommands, input.onRunPluginCommand, locale, t, input.onApplySlashTemplate, mergedTemplates, handleSelectSlashTemplate],
  )
  const namespaceSlashMenuItems = useMemo<SlashMenuItem[]>(() => {
    if (!popovers.slashOpen) return []
    const query = popovers.popoverQuery.toLowerCase()
    const seen = new Set<string>()
    const items: SlashMenuItem[] = []
    for (const completer of namespaceSources) {
      const namespace = completer.spec.namespace
      if (namespace === undefined || seen.has(namespace.canonicalPrefix)) continue
      if (query.startsWith(namespace.canonicalPrefix.toLowerCase())) continue
      seen.add(namespace.canonicalPrefix)
      const label = resolveLocalizedText(namespace.label, locale)
      const description = namespace.description === undefined ? undefined : resolveLocalizedText(namespace.description, locale)
      items.push({
        id: `namespace:${namespace.canonicalPrefix}`,
        label,
        plainLabel: true,
        hint: description,
        icon: namespace.icon ?? completer.spec.icon,
        searchText: [namespace.canonicalPrefix.slice(0, -1), ...(namespace.aliases ?? []), label, description].filter(Boolean).join(' '),
        apply: `/${namespace.canonicalPrefix}`,
      })
    }
    return items
  }, [locale, namespaceSources, popovers.popoverQuery, popovers.slashOpen])
  const dynamicSlashMenuItems = useMemo<SlashMenuItem[]>(
    () => popovers.slashOpen ? popovers.completionSnapshot.items.map((entry) => ({
      id: `completion:${entry.key}`,
      label: entry.item.label,
      plainLabel: true,
      hint: entry.item.hint,
      icon: entry.item.icon,
      searchText: [entry.item.insertText, entry.item.id, entry.item.hint].filter(Boolean).join(' '),
      apply: entry.item.insertText.endsWith(' ') ? entry.item.insertText : `${entry.item.insertText} `,
    })) : [],
    [popovers.slashOpen, popovers.completionSnapshot.items],
  )
  const slashMenuItems = useMemo(
    () => [...staticSlashMenuItems, ...namespaceSlashMenuItems, ...dynamicSlashMenuItems],
    [staticSlashMenuItems, namespaceSlashMenuItems, dynamicSlashMenuItems],
  )
  const completions: UseComposerCompletionsResult = { ...popovers, slashMenuItems }

  const fileHandlers = useComposerAttachments({
    onFiles: input.onFiles,
    onDropReferences: input.onDropReferences,
    onDropArtifacts: input.onDropArtifacts,
    onDropRejectedArtifact: input.onDropRejectedArtifact,
    disabled: locked ?? false,
  })
  const returnFocusToTextarea = useCallback(() => focusComposerInput(textareaRef), [textareaRef])

  const conversationId = input.conversation?.id
  const referencesDisabled = input.referencesDisabled ?? locked
  const referenceItems = useMemo<ComposerReferenceItem[]>(
    () =>
      input.references.map((ref) => {
        const action = resolveContextReferenceAction(ref, pluginCatalogReady ? plugins : undefined, groupedUi)
        const onPreview =
          action.kind === 'workspace' && conversationId !== undefined
            ? (event: PreviewModifiers) => openFilePreview({ ...previewIntent(event), conversationId, path: action.file.path, ...(action.file.startLine !== undefined ? { startLine: action.file.startLine } : {}), ...(action.file.endLine !== undefined ? { endLine: action.file.endLine } : {}) })
            : action.kind === 'artifact'
              ? (event: PreviewModifiers) => openArtifactPreview({ ...previewIntent(event), artifactId: action.artifactId, ...(conversationId !== undefined ? { conversationId } : {}) })
              : action.kind === 'workbench' && action.availability === 'available' && conversationId !== undefined
                ? () => openRightWorkbench({ tab: action.target, conversationId })
                : action.kind === 'target' && action.availability === 'available'
                  ? () => openTarget(action.target, { split: true })
                  : undefined
        return {
          key: contextReferenceKey(ref),
          label: ref.label,
          icon: ref.icon ?? 'file-text',
          title: contextReferenceTooltip(ref),
          ...(onPreview !== undefined ? { onPreview } : {}),
          removeDisabled: referencesDisabled,
          onRemove: () => onRemoveReference(ref),
        }
      }),
    [input.references, pluginCatalogReady, plugins, groupedUi, conversationId, openFilePreview, openArtifactPreview, openRightWorkbench, openTarget, referencesDisabled, onRemoveReference],
  )

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.defaultPrevented || completions.shouldDeferKeyToPopover(e)) return
    if (isComposerSubmitEnterEvent(e)) {
      if (!isImeComposing(e)) { e.preventDefault(); input.onSubmitEnter(e) }
      return
    }
    input.onExtraKeyDown?.(e, completions)
  }

  return {
    onPaste: fileHandlers.onPaste,
    returnFocusToTextarea,
    shellProps: {
      references: referenceItems,
      shortcuts: {
        panel,
        ...(input.shortcutActive !== undefined ? { active: input.shortcutActive } : {}),
        onRunShortcutCommand: (pluginId, commandId, source) => {
          const cmd = findComposerShortcutCommand(groupedUi.commands, pluginId, commandId, input.conversation, {
            ...(input.scopeTarget !== undefined ? { standbyTarget: input.scopeTarget } : {}),
            hasLocalHandler: (p, id) => input.commandRegistry?.has(p, id) ?? false,
          })
          if (cmd !== undefined) input.onRunPluginCommandDirect(cmd, { source: source ?? 'shortcut' })
        },
      },
      draft: buildComposerDraftGroup({
        textareaRef,
        ariaLabel: input.ariaLabel,
        value: input.draftText,
        ...(locked !== undefined ? { readOnly: locked } : {}),
        placeholder: typeof input.placeholder === 'function' ? input.placeholder(isMobile) : input.placeholder,
        onDraftTextChange: input.setDraftState,
        onKeyDown,
        completions,
        fileHandlers,
      }),
      dnd: buildComposerDndGroup(fileHandlers),
      plusMenu: buildComposerPlusMenuGroup(fileHandlers, {
        uploadButtonLabel: t('composer.plusMenu.upload'),
        ...(locked !== undefined ? { uploadDisabled: locked, disabled: locked } : {}),
        renderSlot: input.renderMenuSlot,
        commands: plusMenuCommands,
        commandsDisabled: input.commandsDisabled,
        onRunCommand: input.onRunPluginCommandDirect,
        templatesDisabled: input.startersDisabled,
        ...(input.onApplyStarter !== undefined ? { onApplyStarter: handlePickStarter } : {}),
        onManageTemplates: () =>
          openTarget(
            { kind: 'profiles', tab: 'templates' },
            shouldOpenCenterInRightSplit(input.isSplit, externalStore?.getRightStage().tabs.length ?? 0) ? { split: true } : undefined,
          ),
      }),
      completions: buildComposerCompletionGroup(completions),
    },
  }
}
