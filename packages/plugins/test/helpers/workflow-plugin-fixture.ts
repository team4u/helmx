import { PluginHost } from '@helmx/kernel'
import type { PluginDefinition } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createWorkflowPlugin } from '../../src/workflow.js'
import { MemoryDocStore, MemoryKvStore, MemorySessionDocStore, createTempDir, type CleanupRegistrar } from './plugin-test-env.js'
import { WorkflowPluginBackendStub } from './workflow-plugin-host-harness.js'

/** 同一用例内重开宿主时保留后端、文档和 KV。 */
export function workflowPluginFixture(t: CleanupRegistrar, prefix: string, backend = new WorkflowPluginBackendStub()) {
  const dataDir = createTempDir(t, prefix)
  const docs = new MemoryDocStore()
  const sessionDocs = new MemorySessionDocStore()
  const kv = new MemoryKvStore()
  const createHost = (options: { deferServices?: boolean } = {}) => new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs, sessionDocs, kv, ...options,
  })
  const makeHost = (options?: { deferServices?: boolean }) => {
    const host = createHost(options)
    t.onTestFinished(() => host.dispose())
    return host
  }
  const open = async (options?: { deferServices?: boolean }) => {
    const host = makeHost(options)
    await host.register(createWorkflowPlugin())
    return host
  }
  // Restart tests need the old host fully disposed before reopening the same stores.
  async function withHost<T>(fn: (host: PluginHost) => Promise<T>, extraPlugins: Array<() => PluginDefinition> = []) {
    const host = createHost()
    try {
      await host.register(createWorkflowPlugin())
      for (const plugin of extraPlugins) await host.register(plugin())
      return await fn(host)
    } finally { await host.dispose() }
  }
  return { dataDir, backend, docs, sessionDocs, kv, makeHost, open, withHost }
}
