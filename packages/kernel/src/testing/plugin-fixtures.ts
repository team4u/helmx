/** Shared in-memory fixtures for kernel and built-in plugin tests. */
import { createModels } from '@earendil-works/pi-ai/models'
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from '@earendil-works/pi-ai/providers/faux'
import type { PluginConfigStore } from '../plugins/index.js'
import { EphemeralSessionDocStore } from '../plugins/ephemeral-stores.js'

export class MemorySessionDocStore extends EphemeralSessionDocStore {
  readonly writes: string[] = []
  private readonly onFlush?: () => void | Promise<void>
  flushCount = 0
  flushed = false

  constructor(options: { onFlush?: () => void | Promise<void> } = {}) {
    super()
    this.onFlush = options.onFlush
  }

  getParsed<T = unknown>(pluginId: string, name: string, conversationId: number): T | undefined {
    const raw = this.get(pluginId, name, conversationId)
    return raw === undefined ? undefined : JSON.parse(raw) as T
  }

  override put(pluginId: string, name: string, conversationId: number, valueJson: string): void {
    super.put(pluginId, name, conversationId, valueJson)
    this.writes.push(`${pluginId}:${name}:${conversationId}`)
  }

  setParsed<T>(pluginId: string, name: string, conversationId: number, value: T): void {
    this.put(pluginId, name, conversationId, JSON.stringify(value))
  }

  get size(): number {
    let count = 0
    for (const namespaces of this.data.values()) for (const entries of namespaces.values()) count += entries.size
    return count
  }

  deleteConversation(conversationId: number): void {
    for (const [pluginId, namespaces] of this.data) {
      for (const name of namespaces.keys()) this.delete(pluginId, name, conversationId)
    }
  }

  override async flush(): Promise<void> {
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
