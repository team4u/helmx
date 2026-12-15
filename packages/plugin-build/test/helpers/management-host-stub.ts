import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'vitest'
import { JsonConfigFile } from '@helmx/env-io'
import { HelmxError, type PluginDefinition, type PluginDoctorHost, type PluginManagementHost, type PluginPackageRecord, type PluginPackagesConfigPort, type PluginSummary } from '@helmx/protocol'
import { useTempDir as createTempDir } from '@helmx/test-kit/node'
import { PluginPackageManager, PluginPackageManagerStore, type PackageRunner } from '../../src/index.js'
import { readPluginVersionFromDir } from './plugin-fixtures.js'

const noop = () => {}
const asyncNoop = async () => {}

export const createJsonConfigPort = (dataDir: string): PluginPackagesConfigPort => new JsonConfigFile(join(dataDir, 'config.json'))

export function stubDefineContext(): Record<string, unknown> {
  const docStub = () => ({ get: () => ({}), set: noop, update: noop, delete: noop, flush: asyncNoop })
  return {
    action: noop, tool: noop, service: noop, route: noop, configSchema: noop, provide: noop, consume: () => [],
    doc: docStub,
    sessionDoc: () => ({ ...docStub(), listConversationIds: () => [] }),
    kv: () => ({ get: () => undefined, set: noop, delete: () => false, list: () => ({ items: [] }), clear: noop, flush: asyncNoop }),
    hook: { onInput: noop, onBeforeTurn: noop, onAgentSpawn: noop, onTurnSettled: noop },
    ui: { sidebarItem: noop, screen: noop, timelineRenderer: noop, markdownCodeBlock: noop, toolView: noop, composerCompleter: noop, workbenchPanel: noop, command: noop, settingsPanel: noop, slot: noop },
  }
}

export const stubSummaryOf = (definition: { id: string; version?: string }, enabled = false): PluginSummary => ({
  id: definition.id, name: definition.id, enabled, hooks: [] as never[], actions: enabled ? ['ping'] : [], tools: [] as string[],
  ...(definition.version !== undefined ? { version: definition.version } : {}),
})

export function makeStubDoctorHost(): PluginDoctorHost {
  let registered: PluginDefinition | undefined
  return {
    async register(definition) { await definition.definePlugin(stubDefineContext() as never); registered = definition },
    list: () => (registered === undefined ? [] : [stubSummaryOf(registered)]),
    dispose: asyncNoop,
  }
}

export class FaultInjectingStore extends PluginPackageManagerStore {
  failNextSave = false
  override async save(record: Omit<PluginPackageRecord, 'id'> & { id?: string }): Promise<PluginPackageRecord> {
    if (this.failNextSave) throw new Error('simulated disk write failure')
    return super.save(record)
  }
}

export interface NpmCall { cmd: string; args: string[]; cwd: string }

export function makeRecordingRunner(): { calls: NpmCall[]; runner: PackageRunner } {
  const calls: NpmCall[] = []
  return { calls, runner: async (cmd, args, opts) => { calls.push({ cmd, args, cwd: opts.cwd }); return { code: 0, stdout: '', stderr: '' } } }
}

export function gitCloneRunner(repoLayout: (repoDir: string) => void): PackageRunner {
  return async (cmd, args) => {
    if (cmd === 'git' && args[0] === 'clone') {
      const target = args[args.length - 1]
      if (!target) return { code: 1, stdout: '', stderr: 'fake runner: clone target missing' }
      mkdirSync(target, { recursive: true })
      repoLayout(target)
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

export const FAIL_RUNNER: PackageRunner = async () => ({ code: 1, stdout: '', stderr: `simulated network failure\n${'x'.repeat(100)}` })

export interface ManagementTestEnv {
  dataDir: string; cwd: string; store: FaultInjectingStore; host: PluginManagementHost
  reloadInstalledPlugin: { fn: (pluginId: string) => Promise<PluginSummary> }
  manager: PluginPackageManager
  makeManager(extra?: Partial<ConstructorParameters<typeof PluginPackageManager>[0]>): PluginPackageManager
  hostCalls: string[]; registered: Map<string, { enabled: boolean }>
  updateBlockedIds: Set<string>; registerFailIds: Set<string>; enableFailIds: Set<string>; purgeFailIds: Set<string>
}

export function makeManagementEnv(
  t: TestContext,
  options: { runner?: PackageRunner; dataDir?: string; cwd?: string; extra?: Partial<ConstructorParameters<typeof PluginPackageManager>[0]> } = {},
): ManagementTestEnv {
  const dataDir = options.dataDir ?? createTempDir(t, 'helmx-pkg-mgr-')
  const cwd = options.cwd ?? createTempDir(t, 'helmx-pkg-cwd-')
  const store = new FaultInjectingStore(createJsonConfigPort(dataDir))
  const hostCalls: string[] = []
  const registered = new Map<string, { enabled: boolean }>()
  const summaries = new Map<string, { id: string; version?: string; enabled: boolean }>()
  const updateBlockedIds = new Set<string>(), registerFailIds = new Set<string>(), enableFailIds = new Set<string>(), purgeFailIds = new Set<string>()
  const toSum = (id: string) => stubSummaryOf(summaries.get(id) ?? { id }, summaries.get(id)?.enabled ?? false)
  const host: PluginManagementHost = {
    async register(def, opts) {
      hostCalls.push(`register:${def.id}`)
      if (registerFailIds.has(def.id)) throw new HelmxError('plugin_register_failed_simulated', `simulated register failed: ${def.id}`, 500, { pluginId: def.id })
      const enabled = opts?.enabled === true
      registered.set(def.id, { enabled })
      summaries.set(def.id, { id: def.id, version: def.version, enabled })
    },
    registerFailed() { throw new Error('package manager must never record failed placeholders') },
    async unregister(id) { hostCalls.push(`remove:${id}`); registered.delete(id); summaries.delete(id) },
    async enable(id) {
      hostCalls.push(`enable:${id}`)
      const entry = registered.get(id)
      if (!entry) throw new HelmxError('unknown_plugin', `plugin not registered: ${id}`, 404, { pluginId: id })
      if (enableFailIds.has(id)) throw new HelmxError('plugin_enable_failed_simulated', `simulated enable failed: ${id}`, 500, { pluginId: id })
      entry.enabled = true
      summaries.set(id, { ...(summaries.get(id) ?? { id }), enabled: true })
    },
    notifyPluginChanged(id) { hostCalls.push(`notify:${id}`) },
    assertPluginUpdateIdle(id) {
      hostCalls.push(`assert-safe:${id}`)
      if (!registered.has(id)) throw new HelmxError('unknown_plugin', `plugin not registered: ${id}`, 404, { pluginId: id })
      if (updateBlockedIds.has(id)) throw new HelmxError('plugin_has_live_tasks', `plugin ${id} has active tasks; update swap rejected`, 409, { pluginId: id })
    },
    async purgePluginPersistentData(id) {
      hostCalls.push(`purge:${id}`)
      if (purgeFailIds.has(id)) throw new HelmxError('store_flush_failed_simulated', `simulated purge failed: ${id}`, 500, { pluginId: id })
    },
    list: () => [...summaries.keys()].map(toSum),
    createDoctorHost: (dir) => { hostCalls.push(`doctor-host:${dir}`); return makeStubDoctorHost() },
  }
  const reloadInstalledPlugin: ManagementTestEnv['reloadInstalledPlugin'] = {
    async fn(id) {
      hostCalls.push(`update:${id}`)
      const entry = registered.get(id)
      if (!entry) throw new HelmxError('unknown_plugin', `plugin not registered: ${id}`, 404, { pluginId: id })
      summaries.set(id, { id, version: readPluginVersionFromDir(join(dataDir, 'installed-plugins', id)), enabled: entry.enabled })
      return toSum(id)
    },
  }
  const makeManager: ManagementTestEnv['makeManager'] = (extra = {}) =>
    new PluginPackageManager({ dataDir, cwd, store, host, reloadInstalledPlugin: (id) => reloadInstalledPlugin.fn(id), ...(options.runner !== undefined ? { runner: options.runner } : {}), ...options.extra, ...extra })
  return { dataDir, cwd, store, host, reloadInstalledPlugin, manager: makeManager(), makeManager, hostCalls, registered, updateBlockedIds, registerFailIds, enableFailIds, purgeFailIds }
}
