/**
 * Shared `ComposerInputShell` prop-group builders and shell-wiring hooks for both
 * active-conversation `Composer` and standby `StandbyComposer`. Unifies textarea
 * auto-grow, scoped skill / slash / trigger popovers, attachment DnD/paste, plus-menu
 * command dedupe, prompt template merging, context reference previews, shortcut dispatch,
 * IME-safe Enter handling and template-exit focus return.
 * Exports only functions / hooks / TS types (no components), honoring the .ts Fast Refresh rule.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import type * as React from 'react'
import {
  COMPOSER_MENU_SLOT,
  type ContextReference,
  type ConversationScopeTarget,
  type ConversationSummary,
  type Profile,
} from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import { useWebLocale } from '../i18n/use-web-locale.js'
import {
  buildSlashMenuItems,
  findComposerShortcutCommand,
  type QualifiedCommand,
  type SlashMenuItem,
} from '../lib/commands-model.js'
import { isImeComposing } from '../lib/ime.js'
import {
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
import { focusComposerInput } from './composer-controller.js'
import type { DroppedArtifactDescriptor } from './composer-drag-drop.js'
import { contextReferenceKey, contextReferenceTooltip, resolveContextReferenceAction } from './context-references.js'
import { isComposerSubmitEnterEvent } from './keybindings-model.js'
import {
  mergePromptTemplates,
  presetOfTemplate,
  type ApplyStarterOptions,
  type PromptTemplateModelPreset,
  type ResolvedPromptTemplate,
} from './prompt-templates-model.js'
import { slashMenuSkillsWithScope } from './slash-menu-skills.js'
import type { TemplateSessionState } from './template-slots-model.js'
import { useComposerAttachments, type UseComposerAttachmentsResult } from './use-composer-attachments.js'
import {
  autoGrowTextarea,
  useComposerPopovers,
  useElementWidthResize,
  type UseComposerPopoversResult,
} from './use-composer-popovers.js'

export interface UseComposerCompletionsResult extends UseComposerPopoversResult {
  slashMenuItems: SlashMenuItem[]
}

/** The attachment-hook surface the plus menu binds: the hidden file input plus its picker / change handlers. */
export type PlusMenuFileHandlers = Pick<
  UseComposerAttachmentsResult,
  'fileInputRef' | 'openFilePicker' | 'onFileInputChange'
>

/** Caller-specific plus-menu content; the file binding is always supplied by the attachment hook. */
export type PlusMenuContent = Omit<
  ComposerPlusMenuGroupProps,
  'fileInputRef' | 'onOpenFilePicker' | 'onFileInputChange'
>

export interface ComposerDraftGroupOptions {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  ariaLabel: string
  value: string
  placeholder: string
  readOnly?: boolean
  /** Persist the new draft text; the two inputs write to different draft stores. */
  onDraftTextChange: (nextValue: string) => void
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void
  completions: UseComposerCompletionsResult
  fileHandlers: Pick<UseComposerAttachmentsResult, 'onPaste'>
}

/** Textarea group: text changes persist first and then re-detect trigger popovers; keyup / click forward straight to the completion hook. */
export function buildComposerDraftGroup(options: ComposerDraftGroupOptions): ComposerDraftGroupProps {
  const { textareaRef, ariaLabel, value, placeholder, readOnly, onDraftTextChange, onKeyDown, completions, fileHandlers } = options
  return {
    textareaRef,
    ariaLabel,
    value,
    ...(readOnly !== undefined ? { readOnly } : {}),
    placeholder,
    onTextChange: (nextValue, caret) => {
      onDraftTextChange(nextValue)
      completions.detectPopover(nextValue, caret)
    },
    onKeyUp: completions.handleTextareaKeyUp,
    onClick: completions.handleTextareaClick,
    onKeyDown,
    onPaste: fileHandlers.onPaste,
  }
}

/** Drag-and-drop group: the attachment hook's handlers are passed through unchanged (same identities). */
export function buildComposerDndGroup(fileHandlers: UseComposerAttachmentsResult): ComposerDndGroupProps {
  const { dragging, onDragEnter, onDragOver, onDragLeave, onDrop } = fileHandlers
  return { dragging, onDragEnter, onDragOver, onDragLeave, onDrop }
}

/** Plus menu: file input binding from the attachment hook, everything else from the caller. */
export function buildComposerPlusMenuGroup(fileHandlers: PlusMenuFileHandlers, menu: PlusMenuContent): ComposerPlusMenuGroupProps {
  const { uploadButtonLabel, ...content } = menu
  return {
    fileInputRef: fileHandlers.fileInputRef,
    uploadButtonLabel,
    onOpenFilePicker: fileHandlers.openFilePicker,
    onFileInputChange: fileHandlers.onFileInputChange,
    ...content,
  }
}

/** Popover state mapping: the completion hook's state and pick / close actions under the shell's prop names. */
export function buildComposerCompletionGroup(completions: UseComposerCompletionsResult): ComposerCompletionGroupProps {
  return {
    slashOpen: completions.slashOpen,
    popoverQuery: completions.popoverQuery,
    slashMenuItems: completions.slashMenuItems,
    onPickSlash: completions.applySlashPick,
    onCloseSlash: completions.closeSlashPopover,
    completionOpen: completions.completionOpen,
    completionTrigger: completions.completionTrigger,
    completionSnapshot: completions.completionSnapshot,
    onPickCompletion: completions.applyCompletionPick,
    onSelectCompletionCategory: completions.selectCompletionCategory,
    onClearCompletionCategory: completions.clearCompletionCategory,
    onCloseCompletion: completions.closeCompletionPopover,
  }
}

/** Restore focus to the plain textarea right after exiting or clearing a template slot session. */
export function useTemplateExitFocus(
  templateSession: TemplateSessionState | undefined,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
): (mode: 'end' | 'start' | null) => void {
  const pendingFocusRef = useRef<'end' | 'start' | null>(null)
  useEffect(() => {
    if (templateSession !== undefined || pendingFocusRef.current === null) return
    const mode = pendingFocusRef.current
    pendingFocusRef.current = null
    focusComposerInput(textareaRef, mode)
  }, [templateSession, textareaRef])
  return useCallback((mode: 'end' | 'start' | null): void => {
    pendingFocusRef.current = mode
  }, [])
}

export interface ComposerShellWiringInput {
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  draftText: string
  readLiveDraft: () => string
  setDraftState: (next: string) => void
  ariaLabel: string
  placeholder: string | ((isMobile: boolean) => string)
  /** Lock draft editing, completions, uploads, plus menu and reference removal together (standby sending). */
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
  startersDisabled?: boolean
  renderMenuSlot: (closeMenu: () => void) => React.ReactNode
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

/** Shared `ComposerInputShell` wiring used by both active `Composer` and `StandbyComposer`. */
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
  const { textareaRef, locked, onApplySlashTemplate, onRemoveReference } = input

  useLayoutEffect(() => {
    autoGrowTextarea(textareaRef.current)
  }, [textareaRef, input.draftText, isMobile])
  useElementWidthResize(textareaRef, () => autoGrowTextarea(textareaRef.current))

  const plusMenuCommands = useMemo(() => {
    const slotIds = new Set(
      groupedUi.pluginSlots
        .filter((e) => e.spec.target === COMPOSER_MENU_SLOT)
        .map((e) => e.pluginId),
    )
    return input.slashPluginCommands.filter((cmd) => !slotIds.has(cmd.pluginId))
  }, [input.slashPluginCommands, groupedUi.pluginSlots])

  const profileStarters = input.profile?.starters?.length ? input.profile.starters : undefined
  const mergedTemplates = useMemo(
    () => mergePromptTemplates(profileStarters, globalTemplates),
    [profileStarters, globalTemplates],
  )
  const handleSelectSlashTemplate = useCallback(
    (tpl: ResolvedPromptTemplate) => {
      onApplySlashTemplate?.(
        tpl.prompt,
        presetOfTemplate(tpl),
        tpl.autoSend === true ? { autoSend: true } : undefined,
      )
    },
    [onApplySlashTemplate],
  )

  const popovers = useComposerPopovers({
    textareaRef: input.textareaRef,
    draftText: input.draftText,
    readLiveDraft: input.readLiveDraft,
    setDraftState: input.setDraftState,
    completers: groupedUi.composerCompleters,
    conversation: input.conversation,
    scopeTarget: input.scopeTarget,
    profileId: input.profile?.id,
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
  const slashMenuItems = useMemo(
    () =>
      buildSlashMenuItems(availableSkills, input.slashPluginCommands, input.onRunPluginCommand, locale, t, {
        templates: onApplySlashTemplate !== undefined ? mergedTemplates : undefined,
        onSelectTemplate: onApplySlashTemplate !== undefined ? handleSelectSlashTemplate : undefined,
      }),
    [availableSkills, input.slashPluginCommands, input.onRunPluginCommand, locale, t, onApplySlashTemplate, mergedTemplates, handleSelectSlashTemplate],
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
            ? () =>
                openFilePreview({
                  conversationId,
                  path: action.file.path,
                  ...(action.file.startLine !== undefined ? { startLine: action.file.startLine } : {}),
                  ...(action.file.endLine !== undefined ? { endLine: action.file.endLine } : {}),
                })
            : action.kind === 'artifact'
              ? () =>
                  openArtifactPreview({
                    artifactId: action.artifactId,
                    ...(conversationId !== undefined ? { conversationId } : {}),
                  })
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
      if (!isImeComposing(e)) {
        e.preventDefault()
        input.onSubmitEnter(e)
      }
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
        textareaRef: input.textareaRef,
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
        onManageTemplates: () =>
          openTarget(
            { kind: 'profiles', tab: 'templates' },
            shouldOpenCenterInRightSplit(input.isSplit, externalStore?.getRightStage().tabs.length ?? 0)
              ? { split: true }
              : undefined,
          ),
        ...(input.onApplyStarter !== undefined && (profileStarters !== undefined || globalTemplates.length > 0)
          ? {
              starters: profileStarters,
              globalTemplates: globalTemplates.length > 0 ? globalTemplates : undefined,
              startersDisabled: input.startersDisabled,
              onApplyStarter: input.onApplyStarter,
            }
          : {}),
      }),
      completions: buildComposerCompletionGroup(completions),
    },
  }
}
