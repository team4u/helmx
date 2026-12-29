import type { TestContext } from 'vitest'
import { PluginHost } from '@helmx/kernel'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { ProfileService } from '@helmx/platform'
import { createProfileFileHost } from '@helmx/platform/testing'
import type { ConversationInput, ConversationSummary, PluginDefinition } from '@helmx/protocol'
import { PROJECT_CONTEXT_CAPABILITY_ID, PROJECTS_PLUGIN_ID, type Project, type ProjectContextCapability } from '../../src/projects/contracts.js'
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
  if (options.withoutSessionDocs || options.currentInputs) {
    host = new PluginHost({
      dataDir, host: harness.backend, docs: harness.docs, kv: harness.kv, buildProvider: createPluginBuildProvider(),
      sessionDocs: options.withoutSessionDocs ? undefined : harness.sessionDocs,
      currentTurn: () => ({ inputs: options.currentInputs ?? [] }),
    })
    t.onTestFinished(() => host.dispose().catch(() => {}))
  }
  const directory = new Map<string, Project>([['personal', { id: 'personal', name: '个人空间', createdAt: 1, updatedAt: 1, resources: [] }]])
  const membership = new Map<number, string>()
  await host.register({
    id: PROJECTS_PLUGIN_ID,
    definePlugin(ctx) {
      ctx.provide<ProjectContextCapability>(PROJECT_CONTEXT_CAPABILITY_ID, {
        get: id => directory.get(id), list: () => [...directory.values()],
        resolve: id => directory.get(membership.get(id) ?? 'personal'),
      })
    },
  })
  await host.register(createMemoryPlugin(options.pluginOptions))
  for (const plugin of options.extraPlugins ?? []) await host.register(plugin)
  return { ...harness, host, profiles, store, notifications, directory, membership }
}
