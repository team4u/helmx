import type { TestContext } from 'vitest'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import type { ConversationInput, ConversationSummary, PluginDefinition } from '@helmx/protocol'
import { createMemoryPlugin, MemoryStore } from '../../src/memory.js'
import { makeConversationSummary, openPluginHostHarness, createTempDir, type MemoryDocStore, type OpenPluginHostHarnessOptions } from './plugin-test-env.js'

/** Keep profile files and locks real, including the file host's not_found conversion. */
export async function openMemoryHost(t: TestContext, options: {
  withoutSessionDocs?: boolean
  currentInputs?: ConversationInput[]
  pluginOptions?: Parameters<typeof createMemoryPlugin>[0]
  overrides?: (files: ReturnType<typeof createProfileFileHost>) => OpenPluginHostHarnessOptions['backend']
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
  const harness = await openPluginHostHarness(t, {
    dataDir, docs: options.docs,
    seedConversations: options.seedConversations ?? [makeConversationSummary({ id: 1, tags: ['root'] })],
    backend: {
      ...files, ...options.overrides?.(files),
      emitEvent(type: string, payload: unknown) {
        if (type === 'notification') notifications.push(payload as typeof notifications[number])
      },
    },
  })
  let { host } = harness
  // Missing membership storage and confirmed non-membership are distinct Dream inputs.
  if (options.withoutSessionDocs || options.currentInputs) {
    host = new PluginHost({
      dataDir, host: harness.backend, docs: harness.docs, kv: harness.kv, buildProvider: createPluginBuildProvider(),
      sessionDocs: options.withoutSessionDocs ? undefined : harness.sessionDocs,
      currentTurn: () => ({ inputs: options.currentInputs ?? [] }),
    })
    t.onTestFinished(() => host.dispose().catch(() => {}))
  }
  await host.register(createMemoryPlugin(options.pluginOptions))
  for (const plugin of options.extraPlugins ?? []) await host.register(plugin)
  return { ...harness, host, profiles, store, notifications }
}
