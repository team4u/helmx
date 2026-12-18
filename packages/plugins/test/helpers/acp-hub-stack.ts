import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import type { NotificationEvent, PluginDefinition } from '@helmx/protocol'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { createHelmx } from '../../../hub/src/app.js'
import { ACP_PLUGIN_ID, ACP_RUNTIME_DOC, ACP_TURNS_DOC, type AcpSessionRuntimeDoc, type AcpTurnsSessionDoc } from '../../src/acp.js'
import { saveFakeAcpAgent, type SaveFakeAcpAgentInput } from './acp-test-harness.js'
import { makeFauxProvider } from './plugin-test-env.js'

export async function openHubStack(prefix: string, opts?: { dataDir?: string; repoDir?: string; extraPlugins?: PluginDefinition[] }) {
  const ownsRoot = opts?.dataDir === undefined
  const rootDir = ownsRoot ? mkdtempSync(join(tmpdir(), prefix)) : dirname(opts!.dataDir!)
  const dataDir = opts?.dataDir ?? join(rootDir, 'data')
  const repoDir = opts?.repoDir ?? join(rootDir, 'repo')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })

  const faux = makeFauxProvider()
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(), dataDir, cwd: repoDir, model: 'faux/faux-1',
    providers: [faux.provider], externalSkillRoots: [],
  })
  await app.kernel.plugins.disable('builtin:title').catch(() => {})
  await disableMemoryDreamSchedule(app.kernel)
  for (const plugin of opts?.extraPlugins ?? []) await app.kernel.plugins.register(plugin)

  const notifications: NotificationEvent[] = []
  const unsubNotif = app.kernel.events.subscribe((frame) => {
    if (frame.event.type === 'notification') notifications.push(frame.event as NotificationEvent)
  })
  const rootConv = app.kernel.conversations.listConversations().find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)!
  assert.ok(rootConv !== undefined)
  const kernel = app.kernel

  return {
    rootDir, dataDir, repoDir, faux, app, kernel, rootConvId: rootConv.id, notifications,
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

export async function withStack(prefix: string, fn: (stack: Awaited<ReturnType<typeof openHubStack>>) => Promise<void>, opts?: { extraPlugins?: PluginDefinition[] }) {
  const stack = await openHubStack(prefix, opts)
  try { await fn(stack) } finally { await stack.close() }
}
