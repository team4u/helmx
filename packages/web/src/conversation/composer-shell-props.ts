import { useModelDisplay } from '@helmx/ui'
import { previewIntent, type PreviewModifiers } from '../lib/preview-model.js'
/**
 * Shared `ComposerInputShell` editor bindings and hooks for
 * both active `Composer` and `StandbyComposer`. Pure .ts (Fast Refresh safe).
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type * as React from 'react'
import {
  updateTemplateSessionValue, type TemplateSessionState,
  COMPOSER_MENU_SLOT,
  type ContextReference,
  type Profile,
} from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { buildSlashMenuItems, findComposerShortcutCommand, type QualifiedCommand, type SlashMenuItem } from '../lib/commands-model.js'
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
import { collectEnabledPluginIds } from '../shell/conversation-status-model.js'
import type { SkillScope } from '../skills/skill-scope-model.js'
import { useScopedSkillCatalog } from '../skills/use-scoped-skills.js'
import type { ComposerInputShellProps, ComposerReferenceItem } from './ComposerInputShell.js'
import { resolveVerifiedAuthorizedArtifact, type DroppedArtifactDescriptor } from './composer-drag-drop.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { resolveStarterApplication, resolveSlashTemplateApplication, type ComposerContent, type TemplateApplyReasonKey, type PendingAttachment } from './composer-model.js'
import { contextReferenceKey, contextReferenceTooltip, resolveContextReferenceAction } from './context-references.js'
import { focusComposerInput, focusComposerInputWithCaret } from './conversation-stores.js'
import { isComposerSubmitEnterEvent } from './keybindings-model.js'
import { mergePromptTemplates, presetOfTemplate, type ApplyStarterOptions, type PromptTemplateModelPreset, type ResolvedPromptTemplate } from './prompt-templates-model.js'
import { slashMenuSkillsWithScope } from './slash-menu-skills.js'
import { useComposerAttachments, type UseComposerAttachmentsResult } from './use-composer-attachments.js'
import { useComposerPopovers, type UseComposerPopoversInput, type UseComposerPopoversResult } from './use-composer-popovers.js'

export interface UseComposerCompletionsResult extends UseComposerPopoversResult {
  slashMenuItems: SlashMenuItem[]
}

export function bindComposerEditor(
  draft: Omit<ComposerInputShellProps['draft'], 'onTextChange'>,
  setDraft: (value: string) => void,
  files: UseComposerAttachmentsResult,
  completions: UseComposerCompletionsResult,
  plusMenu: ComposerInputShellProps['plusMenu'],
) {
  function onTextChange(value: string, caret: number) {
    setDraft(value)
    completions.detectPopover(value, caret)
  }
  return { draft: { ...draft, onTextChange }, files, completions, plusMenu }
}

/** Selection and token replacement are common. Each editor owns its model scope and auto-send policy. */
export function useComposerPrompts(options: {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  read: () => ComposerContent | undefined
  warn: (reason: TemplateApplyReasonKey) => void
  apply: (patch: Pick<ComposerContent, 'text' | 'templateSession'>, preset?: PromptTemplateModelPreset) => void
  autoSend: () => boolean
  deferFocus?: boolean
}) {
  const apply = (resolve: typeof resolveStarterApplication) => (prompt: string, preset?: PromptTemplateModelPreset, flags?: ApplyStarterOptions) => {
    const current = options.read()
    if (!current) return
    const decision = resolve(current.text, !!current.templateSession, options.textareaRef.current, prompt, flags)
    if (decision.kind === 'blocked') return options.warn(decision.reasonKey)
    if (decision.kind === 'template') return options.apply({ text: decision.init.text, templateSession: decision.init.session }, preset)
    options.apply({ text: decision.text, templateSession: undefined }, preset)
    if (decision.shouldAutoSend && options.autoSend()) return
    const focus = () => focusComposerInputWithCaret(options.textareaRef, decision.nextCaret)
    if (options.deferFocus) requestAnimationFrame(focus)
    else focus()
  }
  const applyStarter = useStableCallback(apply(resolveStarterApplication))
  const applySlashTemplate = useStableCallback(apply(resolveSlashTemplateApplication))
  return { applyStarter, applySlashTemplate }
}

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
  const updateTemplateSlot = useStableCallback((name: string, value: string): void => {
    const current = readSession()
    if (!current) return
    const next = updateTemplateSessionValue(current, name, value)
    onPatch({ text: next.text, templateSession: next.session })
  })
  const exitTemplateToPlainText = useStableCallback((): void => {
    if (!readSession()) return
    scheduleExitFocus('end')
    onPatch({ templateSession: undefined })
  })
  const clearTemplateSession = useStableCallback((): void => {
    scheduleExitFocus('start')
    if (onClear) onClear()
    else onPatch({ text: '', templateSession: undefined })
  })
  return { scheduleExitFocus, updateTemplateSlot, exitTemplateToPlainText, clearTemplateSession }
}

/** Shared authorized-artifact drop resolver for Composer and StandbyComposer. */
function useComposerArtifactDrop({ targetConversationId: targetId, resetKey: scopeId, acceptArtifact }: ComposerShellWiringInput) {
  const externalStore = useHelmxExternalStore()
  const conversations = useConversations()
  const { loadConversationArtifacts, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const scope = useMemo(() => ({ scopeId, targetId }), [scopeId, targetId])
  const current = useStableCallback(() => scope)
  const accept = useStableCallback(acceptArtifact)

  const warn = useCallback((reason: 'untrusted_source' | 'oversized' | 'cross_conversation') => {
    pushNotice({
      type: 'notification', level: 'warning',
      title: t(reason === 'untrusted_source' ? 'composer.attach.untrustedSource'
        : reason === 'oversized' ? 'composer.attach.tooLarge' : 'composer.attach.crossConversationRejected'),
      ...(targetId !== undefined ? { target: { kind: 'conversation', conversationId: targetId } } : {}),
    })
  }, [targetId, pushNotice, t])

  const onDropArtifacts = useCallback(async (dropped: ReadonlyArray<DroppedArtifactDescriptor>) => {
    for (const att of dropped) {
      if (targetId === undefined) {
        warn(att.conversationId === undefined ? 'untrusted_source' : 'cross_conversation')
        continue
      }
      const result = await resolveVerifiedAuthorizedArtifact(targetId, conversations, att, {
        getCachedArtifacts: (cid) => externalStore?.getConversationArtifactsMap()[cid],
        fetchConversationArtifacts: async (cid) => {
          try { return await loadConversationArtifacts(cid, { silent: true }) } catch { return undefined }
        },
      })
      if (current() !== scope) return
      if (result.ok) accept(result.attachment, targetId)
      else warn(result.reason)
    }
  }, [conversations, externalStore, loadConversationArtifacts, scope, targetId, warn])
  const onDropRejectedArtifact = useCallback(() => warn('untrusted_source'), [warn])
  return { onDropArtifacts, onDropRejectedArtifact }
}

export interface ComposerShellWiringInput extends Omit<UseComposerPopoversInput, 'completers' | 'profileId' | 'disabled'> {
  targetConversationId?: number
  acceptArtifact: (attachment: PendingAttachment, targetId: number) => void
  onFiles: (files: File[]) => void
  stageReferences: (refs: ContextReference[]) => void
  ariaLabel: string
  placeholder: string | ((isMobile: boolean) => string)
  locked?: boolean
  isSplit?: boolean
  shortcutActive?: boolean
  profile: Profile | undefined
  skillScope: SkillScope | undefined
  slashPluginCommands: ReadonlyArray<QualifiedCommand>
  commandRegistry?: ComposerCommandRegistry
  runPluginCommand: (cmd: QualifiedCommand) => void
  runPluginCommandDirect: (cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => void
  references: ReadonlyArray<ContextReference>
  removeReference: (ref: ContextReference) => void
  referencesDisabled?: boolean
  commandsDisabled?: boolean
  /** Disables the `+` "Prompt templates" entry while a send is in flight (the resolvers still guard direct `/` picks). */
  startersDisabled?: boolean
  renderMenuSlot: (closeMenu: () => void) => React.ReactNode
  /** Selection-aware template application used by the `+` menu picker (plain text replaces the selection, slots need an empty remainder). */
  applyStarter?: (prompt: string, preset?: PromptTemplateModelPreset, options?: ApplyStarterOptions) => void
  applySlashTemplate?: (prompt: string, preset?: PromptTemplateModelPreset, options?: { autoSend?: boolean }) => void
  requireModifierToSubmit?: boolean
  onSubmitEnter: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  onExtraKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>, completions: UseComposerCompletionsResult) => void
}

export interface ComposerShellWiringResult {
  shellProps: Pick<ComposerInputShellProps, 'references' | 'shortcuts' | 'draft' | 'files' | 'plusMenu' | 'completions'>
  onDropArtifacts: (items: ReadonlyArray<DroppedArtifactDescriptor>) => Promise<void>
  returnFocusToTextarea: () => boolean
}

export function useComposerShellWiring(input: ComposerShellWiringInput): ComposerShellWiringResult {
  const externalStore = useHelmxExternalStore()
  const { openTarget, openFilePreview, openArtifactPreview, openRightWorkbench } = useStoreActions()
  const groupedUi = useGroupedUi()
  const plugins = usePlugins()
  const pluginCatalogReady = usePluginCatalogReady()
  const skills = useSkills()
  const displayModel = useModelDisplay()
  const globalTemplates = useTemplates()
  const { locale, t } = useWebLocale()
  const panel: 'primary' | 'split' = input.isSplit ? 'split' : 'primary'
  const { textareaRef, locked, removeReference } = input

  const plusMenuCommands = useMemo(() => {
    const slotIds = new Set(groupedUi.pluginSlots.filter((e) => e.spec.target === COMPOSER_MENU_SLOT).map((e) => e.pluginId))
    return input.slashPluginCommands.filter((cmd) => !slotIds.has(cmd.pluginId))
  }, [input.slashPluginCommands, groupedUi.pluginSlots])

  const profileStarters = input.profile?.starters?.length ? input.profile.starters : undefined
  // One template source for both `/` and the `+` menu "Prompt templates" picker: role starters merged with global templates.
  const mergedTemplates = useMemo(() => mergePromptTemplates(profileStarters, globalTemplates), [profileStarters, globalTemplates])
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) => input.applySlashTemplate?.(tpl.prompt, presetOfTemplate(tpl), tpl.autoSend === true ? { autoSend: true } : undefined),
    [input.applySlashTemplate],
  )
  // `/` picks replace the typed token; `+` picks keep the draft untouched until the choice and then apply over the selection.
  const handlePickStarter = useCallback(
    (tpl: ResolvedPromptTemplate): void => input.applyStarter?.(tpl.prompt, presetOfTemplate(tpl), tpl.autoSend === true ? { autoSend: true } : undefined),
    [input.applyStarter],
  )
  const popovers = useComposerPopovers({
    ...input,
    completers: groupedUi.composerCompleters,
    profileId: input.profile?.id,
    disabled: locked ?? false,
  })
  const enabledPluginIds = useMemo(() => collectEnabledPluginIds(plugins), [plugins])
  const scopedSkillCatalog = useScopedSkillCatalog(input.skillScope, t, input.profile?.restrictToCwd === true ? 1 : 0)
  const availableSkills = useMemo(
    () => slashMenuSkillsWithScope(input.profile, skills, enabledPluginIds, scopedSkillCatalog.catalog?.skills),
    [input.profile, skills, enabledPluginIds, scopedSkillCatalog.catalog],
  )
  const staticSlashMenuItems = useMemo(
    () =>
      buildSlashMenuItems(availableSkills, input.slashPluginCommands, input.runPluginCommand, locale, t, {
        displayModel,
        templates: input.applySlashTemplate !== undefined ? mergedTemplates : undefined,
        onSelectTemplate: input.applySlashTemplate !== undefined ? handleSelectSlashTemplate : undefined,
      }),
    [displayModel, availableSkills, input.slashPluginCommands, input.runPluginCommand, locale, t, input.applySlashTemplate, mergedTemplates, handleSelectSlashTemplate],
  )
  const completions: UseComposerCompletionsResult = { ...popovers, slashMenuItems: staticSlashMenuItems }

  const drop = useComposerArtifactDrop(input)
  const fileHandlers = useComposerAttachments({
    ...drop, onFiles: input.onFiles, onDropReferences: input.stageReferences, disabled: locked,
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
            ? (event: PreviewModifiers) => openFilePreview({ ...previewIntent(event), conversationId, ...action.file })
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
          onRemove: () => removeReference(ref),
        }
      }),
    [input.references, pluginCatalogReady, plugins, groupedUi, conversationId, openFilePreview, openArtifactPreview, openRightWorkbench, openTarget, referencesDisabled, removeReference],
  )

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.defaultPrevented || completions.shouldDeferKeyToPopover(e)) return
    if (isComposerSubmitEnterEvent(e) && (!input.requireModifierToSubmit || e.ctrlKey || e.metaKey)) {
      if (!isImeComposing(e)) { e.preventDefault(); input.onSubmitEnter(e) }
      return
    }
    input.onExtraKeyDown?.(e, completions)
  }

  return {
    onDropArtifacts: drop.onDropArtifacts,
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
          if (cmd === undefined) return false
          input.runPluginCommandDirect(cmd, { source: source ?? 'shortcut' })
          return true
        },
      },
      ...bindComposerEditor({
        textareaRef,
        ariaLabel: input.ariaLabel,
        value: input.text,
        ...(locked !== undefined ? { readOnly: locked } : {}),
        placeholder: input.placeholder,
        onKeyDown,
      }, input.setDraftState, fileHandlers, completions, {
        uploadButtonLabel: t('composer.plusMenu.upload'),
        ...(locked !== undefined ? { uploadDisabled: locked, disabled: locked } : {}),
        renderSlot: input.renderMenuSlot,
        commands: plusMenuCommands,
        commandsDisabled: input.commandsDisabled,
        onRunCommand: input.runPluginCommandDirect,
        templatesDisabled: input.startersDisabled,
        ...(input.applyStarter !== undefined ? { onApplyStarter: handlePickStarter } : {}),
        onManageTemplates: () =>
          openTarget(
            { kind: 'profiles', tab: 'templates' },
            shouldOpenCenterInRightSplit(input.isSplit, externalStore?.getRightStage().tabs.length ?? 0) ? { split: true } : undefined,
          ),
      }),
    },
  }
}
