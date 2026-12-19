/** Shared in-memory fixtures for kernel and built-in plugin tests. */
import { createModels } from '@earendil-works/pi-ai/models'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from '@earendil-works/pi-ai/providers/faux'
import type {
  PluginConfigStore,
  PluginSessionDocStore,
} from '../plugins/index.js'

export class MemorySessionDocStore implements PluginSessionDocStore {
  readonly store = new Map<string, string>()
  readonly writes: string[] = []
  private readonly onFlush?: () => void | Promise<void>
  flushCount = 0
  flushed = false

  constructor(options: { onFlush?: () => void | Promise<void> } = {}) {
    this.onFlush = options.onFlush
  }

  private key(pluginId: string, name: string, conversationId: number): string {
    return `${pluginId}\0${name}\0${conversationId}`
  }

  get(pluginId: string, name: string, conversationId: number): string | undefined {
    return this.store.get(this.key(pluginId, name, conversationId))
  }

  getParsed<T = unknown>(pluginId: string, name: string, conversationId: number): T | undefined {
    const raw = this.get(pluginId, name, conversationId)
    return raw === undefined ? undefined : JSON.parse(raw) as T
  }

  put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    this.store.set(this.key(pluginId, name, conversationId), valueJson)
    this.writes.push(`${pluginId}:${name}:${conversationId}`)
  }

  setParsed<T>(pluginId: string, name: string, conversationId: number, value: T): void {
    this.put(pluginId, name, conversationId, JSON.stringify(value))
  }

  delete(pluginId: string, name: string, conversationId: number): void {
    this.store.delete(this.key(pluginId, name, conversationId))
  }

  deleteConversation(conversationId: number): void {
    const suffix = `\0${conversationId}`
    for (const key of [...this.store.keys()]) if (key.endsWith(suffix)) this.store.delete(key)
  }

  deletePlugin(pluginId: string): void {
    const prefix = `${pluginId}\0`
    for (const key of [...this.store.keys()]) if (key.startsWith(prefix)) this.store.delete(key)
  }

  listConversationIds(pluginId: string, name: string): number[] {
    const prefix = `${pluginId}\0${name}\0`
    const ids: number[] = []
    for (const key of this.store.keys()) {
      if (!key.startsWith(prefix)) continue
      const id = Number(key.slice(prefix.length))
      if (Number.isSafeInteger(id) && id > 0) ids.push(id)
    }
    return ids.sort((a, b) => a - b)
  }

  async flush(): Promise<void> {
    this.flushCount += 1
    this.flushed = true
    await this.onFlush?.()
  }
}

export class MemoryConfigStore implements PluginConfigStore {
  readonly store = new Map<string, Record<string, unknown>>()
  private readonly defaults: Record<string, unknown>

  constructor(initial: Record<string, unknown> = {}) {
    this.defaults = structuredClone(initial)
  }

  get(pluginId: string): Record<string, unknown> {
    return structuredClone(this.store.get(pluginId) ?? this.defaults)
  }

  set(pluginId: string, value: Record<string, unknown>): void {
    const next = this.get(pluginId)
    for (const [key, entry] of Object.entries(value)) {
      if (entry === null) delete next[key]
      else next[key] = structuredClone(entry)
    }
    if (Object.keys(next).length === 0) this.store.delete(pluginId)
    else this.store.set(pluginId, next)
  }

  clear(): void {
    this.store.clear()
  }
}

export function makeFauxProvider(options?: RegisterFauxProviderOptions): FauxProviderHandle {
  return fauxProvider(options)
}

export function fauxToolMsg(
  name: string,
  args: Record<string, unknown> = {},
  callOpts?: { id?: string },
) {
  return fauxAssistantMessage([fauxToolCall(name, args as Parameters<typeof fauxToolCall>[1], callOpts)], {
    stopReason: 'toolUse',
  })
}

export function makeFauxModels(options?: RegisterFauxProviderOptions): {
  models: ReturnType<typeof createModels>
  faux: FauxProviderHandle
} {
  const models = createModels()
  const faux = fauxProvider(options)
  models.setProvider(faux.provider)
  return { models, faux }
}

export type { FauxProviderHandle, RegisterFauxProviderOptions }
