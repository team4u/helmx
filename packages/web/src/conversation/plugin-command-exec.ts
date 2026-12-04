/**
 * Shared plugin slash-command dispatch helper for Conversation Composer and AgentStandbyPane:
 * handles local command-registry invocation vs remote action invocation, generation guards,
 * optimistic draft clear/token removal, and untouched-draft rollback on error.
 */
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { executePluginSlashAction, type QualifiedCommand } from '../lib/commands-model.js'
import type { ToastNotice } from '../lib/types.js'
import { errorText } from '../lib/error-text.js'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'

export interface SlashPrefillTarget {
  readonly readDraft: () => string
  readonly replaceDraft: (next: string) => void
  readonly appendSpace: () => void
  readonly focusEnd: () => void
}

/**
 * True when an `acceptsArgs` slash command with a bound `argField` is invoked
 * without arguments (e.g. from `+` menu, shortcut, `Mod+K`, or bare `/cmd` Enter)
 * so the host should prefill `/<slash> ` instead of sending empty `{}` to the action.
 */
export function shouldHostPrefillSlashCommand(
  cmd: QualifiedCommand,
  invokeMeta?: ComposerCommandInvokeMeta,
): boolean {
  if (cmd.spec.acceptsArgs !== true) return false
  if (cmd.spec.slash === undefined || cmd.spec.slash === '') return false
  if (cmd.spec.argField === undefined || cmd.spec.argField === '') return false
  return (invokeMeta?.args?.trim() ?? '') === ''
}

/**
 * Unified host prefill for argument-taking slash commands:
 * - empty draft -> `/<slash> ` (exact plain-text replace preserving trailing space);
 * - bare `/<slash>` missing trailing space -> appends `' '` and focuses end;
 * - already `/<slash> ...` -> preserves draft and focuses end;
 * - unrelated non-empty draft -> preserves draft and emits a localized info notice.
 */
export function prefillSlashCommandPrefix(
  slash: string,
  target: SlashPrefillTarget,
  notifyPreserved: (commandLabel: string) => void,
): void {
  const token = `/${slash}`
  const prefix = `${token} `
  const draft = target.readDraft()
  if (draft.trim() === '') {
    target.replaceDraft(prefix)
    return
  }
  const trimmedStart = draft.trimStart()
  if (trimmedStart === token || trimmedStart.startsWith(prefix)) {
    if (draft.trim() === token && !/\s$/.test(draft)) {
      target.appendSpace()
    } else {
      target.focusEnd()
    }
    return
  }
  notifyPreserved(token)
}

export interface PluginCommandDispatchOptions {
  cmd: QualifiedCommand
  generation: number
  isCurrentGeneration: (gen: number) => boolean
  commandRegistry?: ComposerCommandRegistry | null
  conversationId?: number
  invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  locale: HelmxLocale
  t: WebMessageTranslator
  applyDraftUpdate: () => void
  restoreDraftIfUntouched: () => void
  setPending: (pending: boolean, command: QualifiedCommand | null) => void
  afterStateChange?: () => void
  awaitLocalResult?: boolean
  noticeTarget?: ToastNotice['target']
  invokeMeta?: ComposerCommandInvokeMeta
  /** Optional host draft target enabling unified `/<slash> ` prefill for bare `acceptsArgs` triggers. */
  prefillTarget?: SlashPrefillTarget
}

export async function dispatchPluginSlashCommand(opts: PluginCommandDispatchOptions): Promise<void> {
  const {
    cmd,
    generation,
    isCurrentGeneration,
    commandRegistry,
    conversationId,
    invokePluginAction,
    pushNotice,
    locale,
    t,
    applyDraftUpdate,
    restoreDraftIfUntouched,
    setPending,
    afterStateChange,
    awaitLocalResult = false,
    noticeTarget,
    invokeMeta,
    prefillTarget,
  } = opts

  let draftUpdated = false
  const ensureDraftUpdated = (): void => {
    if (draftUpdated) return
    draftUpdated = true
    applyDraftUpdate()
    afterStateChange?.()
  }

  if (commandRegistry?.has(cmd.pluginId, cmd.spec.id)) {
    ensureDraftUpdated()
    const notifyFailure = (err: unknown): void => {
      restoreDraftIfUntouched()
      pushNotice({
        type: 'notification',
        level: 'error',
        title: t('composer.command.failed', { command: `/${cmd.spec.slash ?? cmd.spec.id}` }),
        body: errorText(err),
        ...(noticeTarget !== undefined ? { target: noticeTarget } : {}),
      })
    }
    try {
      const invoked = commandRegistry.invoke(cmd.pluginId, cmd.spec.id, invokeMeta)
      if (invoked.handled) {
        if (
          invoked.result !== undefined &&
          invoked.result !== null &&
          typeof (invoked.result as PromiseLike<void>).then === 'function'
        ) {
          if (awaitLocalResult) {
            await invoked.result
          } else {
            void Promise.resolve(invoked.result).catch(notifyFailure)
          }
        }
        return
      }
    } catch (error) {
      notifyFailure(error)
      throw error
    }
  }

  if (prefillTarget !== undefined && shouldHostPrefillSlashCommand(cmd, invokeMeta)) {
    ensureDraftUpdated()
    prefillSlashCommandPrefix(cmd.spec.slash!, prefillTarget, (commandLabel) => {
      pushNotice({
        type: 'notification',
        level: 'info',
        title: t('composer.command.draftPreserved', { command: commandLabel }),
        ...(noticeTarget !== undefined ? { target: noticeTarget } : {}),
      })
    })
    return
  }

  setPending(true, cmd)
  ensureDraftUpdated()
  try {
    await executePluginSlashAction(cmd, {
      invokePluginAction,
      pushNotice,
      locale,
      t,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(invokeMeta?.args !== undefined ? { args: invokeMeta.args } : {}),
    })
  } catch (error) {
    restoreDraftIfUntouched()
    throw error
  } finally {
    if (isCurrentGeneration(generation)) {
      setPending(false, null)
      afterStateChange?.()
    }
  }
}
