import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { NotificationEvent, PluginDefinition } from '@helmx/protocol'
import { createAcpPlugin, ACP_PLUGIN_ID, ACP_RUNTIME_DOC, ACP_TURNS_DOC, type AcpSessionRuntimeDoc, type AcpTurnsSessionDoc } from '../../src/acp.js'
import { saveFakeAcpAgent, type SaveFakeAcpAgentInput } from './acp-test-harness.js'
import { makeFauxProvider, openMinimalRuntime } from './plugin-test-env.js'

interface AcpStackOptions {
  fullHub?: boolean
  extraPlugins?: PluginDefinition[]
}

async function openAcpRuntime(dataDir: string, cwd: string, fullHub: boolean) {
  const options = { dataDir, cwd, faux: makeFauxProvider() }
  if (!fullHub) return openMinimalRuntime([createAcpPlugin()], { ...options, providers: [options.faux.provider] })
  const { openHelmxApp } = await import('./hub-app-harness.js')
  const hub = await openHelmxApp(options)
  await hub.kernel.plugins.disable('builtin:title')
  return hub
}

export async function openHubStack(prefix: string, opts?: AcpStackOptions & { dataDir?: string; repoDir?: string }) {
  const ownsRoot = opts?.dataDir === undefined
  const rootDir = ownsRoot ? mkdtempSync(join(tmpdir(), prefix)) : dirname(opts!.dataDir!)
  const dataDir = opts?.dataDir ?? join(rootDir, 'data')
  const repoDir = opts?.repoDir ?? join(rootDir, 'repo')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const app = await openAcpRuntime(dataDir, repoDir, opts?.fullHub ?? false)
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
      if (ownsRoot && !keepDisk) rmSync(rootDir, { recursive: true, force: true })
    },
  }
}

export async function withStack(prefix: string, fn: (stack: Awaited<ReturnType<typeof openHubStack>>) => Promise<void>, opts?: AcpStackOptions) {
  const stack = await openHubStack(prefix, opts)
  try { await fn(stack) } finally { await stack.close() }
}
