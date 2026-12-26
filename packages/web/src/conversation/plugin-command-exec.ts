/** Shared plugin slash-command dispatch helper for Composer and AgentStandbyPane. */
import type { HelmxLocale } from '@helmx/protocol/browser'
import type { ComposerCommandInvokeMeta, ComposerCommandRegistry } from '@helmx/plugin-client'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { useStableCallback } from '../lib/use-stable-callback.js'
import { focusComposerInput, focusComposerInputWithCaret } from './conversation-stores.js'
import { textRevision, type ComposerContent } from './composer-model.js'
import { executePluginSlashAction, removeTokenBeforeCaret, type QualifiedCommand } from '../lib/commands-model.js'
import { errorText } from '../lib/error-text.js'
import type { ToastNotice } from '../lib/types.js'

export type CommandEditMode = 'token' | 'clear' | 'none'

/** Commands may run locally or remotely. Only undo the exact edit that the command made. */
export function commandEdit<T extends ComposerContent>(
  mode: CommandEditMode, textareaRef: { current: HTMLTextAreaElement | null },
  read: () => T, patch: (change: Partial<ComposerContent>) => T, restore: (before: T) => void, active: () => boolean,
) {
  const before = read()
  let applied: symbol | undefined
  return {
    applyDraftUpdate() {
      if (mode === 'none' || !active()) return
      const { next, nextCaret } = mode === 'token'
        ? removeTokenBeforeCaret(before.text, textareaRef.current?.selectionStart ?? before.text.length)
        : { next: '', nextCaret: 0 }
      applied = textRevision(patch({ text: next }))
      if (mode === 'token') focusComposerInputWithCaret(textareaRef, nextCaret)
    },
    restoreDraftIfUntouched() {
      if (applied && active() && textRevision(read()) === applied) restore(before)
    },
    prefillTarget: {
      readDraft: () => read().text,
      replaceDraft(text: string) {
        if (!active()) return
        patch({ text })
        focusComposerInputWithCaret(textareaRef, text.length)
      },
      focusEnd: () => { if (active()) focusComposerInput(textareaRef, 'end') },
    },
  }
}

export function useCommandMenu(execute: (cmd: QualifiedCommand, mode: CommandEditMode, meta: ComposerCommandInvokeMeta) => void) {
  const runPluginCommand = useStableCallback((cmd: QualifiedCommand) => execute(cmd, 'token', { source: 'menu' }))
  const runPluginCommandDirect = useStableCallback((cmd: QualifiedCommand, meta?: ComposerCommandInvokeMeta) => execute(cmd, 'none', meta ?? { source: 'menu' }))
  return { runPluginCommand, runPluginCommandDirect }
}

export interface SlashPrefillTarget {
  readonly readDraft: () => string
  readonly replaceDraft: (next: string) => void
  readonly focusEnd: () => void
}

export const shouldHostPrefillSlashCommand = (cmd: QualifiedCommand, invokeMeta?: ComposerCommandInvokeMeta): boolean =>
  cmd.spec.acceptsArgs === true && Boolean(cmd.spec.slash) && Boolean(cmd.spec.argField) && (invokeMeta?.args?.trim() ?? '') === ''

export function prefillSlashCommandPrefix(slash: string, target: SlashPrefillTarget, notifyPreserved: (commandLabel: string) => void): void {
  const token = `/${slash}`, prefix = `${token} `, draft = target.readDraft()
  if (draft.trim() === '') { target.replaceDraft(prefix); return }
  const trimmedStart = draft.trimStart()
  if (trimmedStart === token || trimmedStart.startsWith(prefix)) {
    if (draft.trim() === token && !/\s$/.test(draft)) target.replaceDraft(`${draft} `)
    else target.focusEnd()
    return
  }
  notifyPreserved(token)
}

export interface PluginCommandDispatchOptions {
  cmd: QualifiedCommand; generation: number; isCurrentGeneration: (gen: number) => boolean
  commandRegistry?: ComposerCommandRegistry | null; conversationId?: number
  invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
  pushNotice: (notice: Omit<ToastNotice, 'id' | 'createdAt'>) => void
  locale: HelmxLocale; t: WebMessageTranslator
  applyDraftUpdate: () => void; restoreDraftIfUntouched: () => void
  setPending: (pending: boolean, command: QualifiedCommand | null) => void
  afterStateChange?: () => void; awaitLocalResult?: boolean; noticeTarget?: ToastNotice['target']
  invokeMeta?: ComposerCommandInvokeMeta; prefillTarget?: SlashPrefillTarget
}

export async function dispatchPluginSlashCommand(opts: PluginCommandDispatchOptions): Promise<void> {
  const {
    cmd, generation, isCurrentGeneration, commandRegistry, conversationId, invokePluginAction, pushNotice,
    locale, t, applyDraftUpdate, restoreDraftIfUntouched, setPending, afterStateChange,
    awaitLocalResult = false, noticeTarget, invokeMeta, prefillTarget,
  } = opts
  let draftUpdated = false
  const ensureDraftUpdated = (): void => { if (!draftUpdated) { draftUpdated = true; applyDraftUpdate(); afterStateChange?.() } }

  if (commandRegistry?.has(cmd.pluginId, cmd.spec.id)) {
    ensureDraftUpdated()
    const notifyFailure = (err: unknown): void => {
      restoreDraftIfUntouched()
      pushNotice({
        type: 'notification', level: 'error',
        title: t('composer.command.failed', { command: `/${cmd.spec.slash ?? cmd.spec.id}` }),
        body: errorText(err), ...(noticeTarget !== undefined ? { target: noticeTarget } : {}),
      })
    }
    try {
      const invoked = commandRegistry.invoke(cmd.pluginId, cmd.spec.id, invokeMeta)
      if (invoked.handled) {
        if (invoked.result != null && typeof (invoked.result as PromiseLike<void>).then === 'function') {
          if (awaitLocalResult) {
            setPending(true, cmd)
            try { await invoked.result }
            finally { if (isCurrentGeneration(generation)) setPending(false, null) }
          } else void Promise.resolve(invoked.result).catch(notifyFailure)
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
    prefillSlashCommandPrefix(cmd.spec.slash!, prefillTarget, (commandLabel) =>
      pushNotice({ type: 'notification', level: 'info', title: t('composer.command.draftPreserved', { command: commandLabel }), ...(noticeTarget !== undefined ? { target: noticeTarget } : {}) }),
    )
    return
  }

  // 命令由插件客户端实现（如确认弹窗）：本地处理器未注册（客户端缺失/加载中/出错）时显式失败，
  // 绝不回退到绑定的 actionId——那可能是需要在客户端确认后才允许执行的写操作。草稿保持原样供用户处理。
  if (cmd.spec.requiresClient === true) {
    const command = `/${cmd.spec.slash ?? cmd.spec.id}`
    pushNotice({
      type: 'notification', level: 'error',
      title: t('composer.command.clientUnavailable', { command }),
      body: t('composer.command.clientUnavailableHint'),
      ...(noticeTarget !== undefined ? { target: noticeTarget } : {}),
    })
    return
  }

  setPending(true, cmd)
  ensureDraftUpdated()
  try {
    await executePluginSlashAction(cmd, {
      invokePluginAction, pushNotice, locale, t,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(invokeMeta?.args !== undefined ? { args: invokeMeta.args } : {}),
    })
  } catch (error) {
    restoreDraftIfUntouched()
    throw error
  } finally {
    if (isCurrentGeneration(generation)) { setPending(false, null); afterStateChange?.() }
  }
}
