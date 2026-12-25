import type { TestContext } from 'vitest'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import type { ConversationSummary, PluginDefinition } from '@helmx/protocol'
import { createMemoryPlugin, MemoryStore } from '../../src/memory.js'
import { makeConversationSummary, openPluginHostHarness, createTempDir, type MemoryDocStore } from './plugin-test-env.js'

/** Keep profile files and locks real, including the file host's not_found conversion. */
export async function openMemoryHost(t: TestContext, options: {
  dataDir?: string
  docs?: MemoryDocStore
  extraPlugins?: PluginDefinition[]
  seedConversations?: ConversationSummary[]
  beforeRegister?: (store: MemoryStore) => Promise<void>
  withCoder?: boolean
} = {}) {
  const dataDir = options.dataDir ?? createTempDir(t, 'helmx-memory-')
  const profiles = new ProfileService(dataDir)
  await profiles.ensureDefault()
  if (options.withCoder) await profiles.save({ id: 'coder', name: 'coder', tags: [] })
  const files = createProfileFileHost(dataDir, profiles)
  const store = new MemoryStore(files)
  await options.beforeRegister?.(store)
  const notifications: Array<{ title: string; body: string; level: string }> = []
  const { host, backend, conversations, dispatchEvent } = await openPluginHostHarness(t, {
    dataDir, docs: options.docs,
    plugins: [createMemoryPlugin(), ...(options.extraPlugins ?? [])],
    seedConversations: options.seedConversations ?? [makeConversationSummary({ id: 1, tags: ['root'] })],
    backend: {
      ...files,
      emitEvent(type: string, payload: unknown) {
        if (type === 'notification') notifications.push(payload as typeof notifications[number])
      },
    },
  })
  return { host, profiles, store, dataDir, backend, conversations, dispatchEvent, notifications }
}
