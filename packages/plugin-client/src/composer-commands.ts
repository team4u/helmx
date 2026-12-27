/**
 * Panel-local composer command handler registry and hook (`useComposerCommand`).
 * Pure TS module (Fast Refresh compliant).
 */
import type { ContextReference, DraftScope } from '@helmx/protocol/browser'
import { createContext, useContext, useEffect } from 'react'
import { NOOP_UNSUBSCRIBE, useLatest } from './internal/hooks.js'
import { PluginClientContext } from './plugin-context.js'

export type ComposerCommandInvokeSource = 'slash' | 'menu' | 'shortcut' | 'palette'
export interface ComposerCommandInvokeMeta {
  args?: string
  source?: ComposerCommandInvokeSource
  /** Only for composerDraft commands, with non-empty arguments. Menu text is literal. */
  draft?: {
    expectedScope: DraftScope | null
    profileId: string
    attachments?: string[]
    references?: ContextReference[]
    model?: string
    thinkingLevel?: string
    nextTurnModel?: string
    nextTurnThinkingLevel?: string
  }
}
export type ComposerCommandHandler = (meta?: ComposerCommandInvokeMeta) => boolean | void | Promise<void>
export type ComposerCommandInvokeResult = { handled: true; result: void | Promise<void> } | { handled: false }

export interface ComposerCommandRegistry {
  register(pluginId: string, commandId: string, handler: ComposerCommandHandler): () => void
  has(pluginId: string, commandId: string): boolean
  invoke(pluginId: string, commandId: string, meta?: ComposerCommandInvokeMeta): ComposerCommandInvokeResult
  subscribe(listener: () => void): () => void
  getVersion(): number
}

export function createComposerCommandRegistry(): ComposerCommandRegistry {
  const buckets = new Map<string, Array<{ token: symbol; handler: ComposerCommandHandler }>>()
  const listeners = new Set<() => void>()
  let version = 0
  const makeKey = (pluginId: string, commandId: string): string => `${pluginId}\0${commandId}`
  const emit = (): void => { for (const listener of [...listeners]) listener() }

  return {
    register(pluginId, commandId, handler) {
      if (pluginId === '' || commandId === '') return NOOP_UNSUBSCRIBE
      const key = makeKey(pluginId, commandId)
      const token = Symbol()
      const existing = buckets.get(key)
      if (existing === undefined) { buckets.set(key, [{ token, handler }]); version += 1; emit() }
      else existing.push({ token, handler })
      let released = false
      return () => {
        if (released) return
        released = true
        const list = buckets.get(key)
        const idx = list?.findIndex((entry) => entry.token === token) ?? -1
        if (list === undefined || idx === -1) return
        list.splice(idx, 1)
        if (list.length === 0) { buckets.delete(key); version += 1; emit() }
      }
    },
    has: (pluginId, commandId) => pluginId !== '' && commandId !== '' && (buckets.get(makeKey(pluginId, commandId))?.length ?? 0) > 0,
    invoke(pluginId, commandId, meta) {
      if (pluginId === '' || commandId === '') return { handled: false }
      const list = buckets.get(makeKey(pluginId, commandId))
      const top = list !== undefined && list.length > 0 ? list[list.length - 1] : undefined
      if (top === undefined) return { handled: false }
      const outcome = top.handler(meta)
      return outcome === false ? { handled: false } : { handled: true, result: outcome === true ? undefined : outcome }
    },
    subscribe(listener) {
      listeners.add(listener)
      let unsubscribed = false
      return () => { if (!unsubscribed) { unsubscribed = true; listeners.delete(listener) } }
    },
    getVersion: () => version,
  }
}

export const ComposerCommandContext = createContext<ComposerCommandRegistry | undefined>(undefined)

export function useComposerCommand(commandId: string, handler: ComposerCommandHandler | undefined): void {
  const registry = useContext(ComposerCommandContext)
  const pluginId = useContext(PluginClientContext)?.pluginId
  const handlerRef = useLatest(handler)
  const active = registry !== undefined && pluginId !== undefined && pluginId !== '' && commandId !== '' && handler !== undefined

  useEffect(() => {
    if (!active) return
    return registry.register(pluginId, commandId, (meta) => handlerRef.current?.(meta))
  }, [active, registry, pluginId, commandId, handlerRef])
}
