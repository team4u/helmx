import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { NotificationEvent, PluginDefinition } from '@helmx/protocol'
import { startHub } from '@helmx/hub-http'
import { removeDirSync } from '@helmx/test-kit/node'
import { createAcpPlugin, ACP_PLUGIN_ID, ACP_RUNTIME_DOC, ACP_TURNS_DOC, type AcpSessionRuntimeDoc, type AcpTurnsSessionDoc } from '../../src/acp.js'
import { saveFakeAcpAgent, type SaveFakeAcpAgentInput } from './acp-test-harness.js'
import { makeFauxProvider, openMinimalRuntime } from './plugin-test-env.js'

interface AcpStackOptions {
  hub?: 'full' | 'restart'
  extraPlugins?: PluginDefinition[]
}

async function openAcpRuntime(dataDir: string, cwd: string, mode: AcpStackOptions['hub']) {
  const options = { dataDir, cwd, faux: makeFauxProvider() }
  if (!mode) return openMinimalRuntime([createAcpPlugin()], { ...options, providers: [options.faux.provider] })
  const { openHelmxApp } = await import('./hub-app-harness.js')
  // Restart exercises several unresponsive processes. Keep the real Hub lifecycle and bound each cancel drain.
  if (mode === 'restart') return openHelmxApp({ ...options, builtinFactories: [() => createAcpPlugin({ cancelDrainMs: 250 })] })
  const hub = await openHelmxApp(options)
  try {
    await hub.kernel.plugins.disable('builtin:title')
    const listener = await startHub({ kernel: hub.kernel, port: 0 })
    return { ...hub, async close() {
      try { await listener.close() } finally { await hub.close() }
    } }
  } catch (error) {
    await hub.close()
    throw error
  }
}

export async function openHubStack(prefix: string, opts?: AcpStackOptions & { dataDir?: string; repoDir?: string }) {
  const ownsRoot = opts?.dataDir === undefined
  const rootDir = ownsRoot ? mkdtempSync(join(tmpdir(), prefix)) : dirname(opts!.dataDir!)
  const dataDir = opts?.dataDir ?? join(rootDir, 'data')
  const repoDir = opts?.repoDir ?? join(rootDir, 'repo')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const app = await openAcpRuntime(dataDir, repoDir, opts?.hub)
  const { kernel, faux } = app
  for (const plugin of opts?.extraPlugins ?? []) await kernel.plugins.register(plugin)

  const notifications: NotificationEvent[] = []
  const unsubNotif = kernel.events.subscribe((frame) => {
    if (frame.event.type === 'notification') notifications.push(frame.event as NotificationEvent)
  })
  const rootConv = kernel.conversations.listConversations().find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)!
  assert.ok(rootConv !== undefined)

  return {
    rootDir, dataDir, repoDir, faux, kernel, rootConvId: rootConv.id, notifications,
    save: (input: SaveFakeAcpAgentInput) => saveFakeAcpAgent(kernel.plugins, input),
    getRuntime: (id: number) => kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_RUNTIME_DOC, id).value as AcpSessionRuntimeDoc | null,
    getTurns: (id: number) => kernel.plugins.getPublicSessionDoc(ACP_PLUGIN_ID, ACP_TURNS_DOC, id).value as AcpTurnsSessionDoc | null,
    async close(keepDisk = false) {
      unsubNotif()
      await app.close().catch(() => {})
      // A just-exited fake agent still holds its directory briefly on Windows; the shared retry rides that out.
      if (ownsRoot && !keepDisk) removeDirSync(rootDir)
    },
  }
}

export async function withStack(prefix: string, fn: (stack: Awaited<ReturnType<typeof openHubStack>>) => Promise<void>, opts?: AcpStackOptions) {
  const stack = await openHubStack(prefix, opts)
  try { await fn(stack) } finally { await stack.close() }
}
