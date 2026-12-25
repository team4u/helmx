import { PluginHost } from '@helmx/kernel'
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
  const makeHost = (options: { deferServices?: boolean } = {}) => new PluginHost({
    buildProvider: createPluginBuildProvider(), dataDir, host: backend, docs, sessionDocs, kv, ...options,
  })
  const open = async () => {
    const host = makeHost()
    t.onTestFinished(() => host.dispose())
    await host.register(createWorkflowPlugin())
    return host
  }
  return { dataDir, backend, docs, sessionDocs, kv, makeHost, open }
}
