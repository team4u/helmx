/**
 * Shared stubs for `@helmx/plugin-build` management tests:
 * - `createJsonConfigPort`: real `config.json`-backed `PluginPackagesConfigPort` (serialised reads/writes);
 * - `makeStubDoctorHost`: fake dry-run `PluginDoctorHost` for the real 4-stage doctor — runs the real
 *   `definePlugin` against no-op registration APIs (so define-time throws surface as a failed
 *   `register` check) and reports the registered definition in `list()`; `createDoctorHostCalls`
 *   counts how often the doctor requested a dry-run host.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PluginDefinition, PluginDoctorHost, PluginPackagesConfigPort } from '@helmx/protocol'

export function createJsonConfigPort(dataDir: string): PluginPackagesConfigPort {
  const filePath = join(dataDir, 'config.json')
  let chain: Promise<unknown> = Promise.resolve()
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => undefined)
    return next
  }
  const readCfg = async (): Promise<Record<string, unknown>> => {
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`invalid config.json structure (expected object): ${filePath}`)
      }
      return parsed as Record<string, unknown>
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw err
    }
  }
  return {
    get: () => serialized(readCfg),
    updateBy: (mutate) =>
      serialized(async () => {
        const current = await readCfg()
        const next = mutate(current)
        mkdirSync(dataDir, { recursive: true })
        writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
        return next
      }),
  }
}

/** No-op `ctx` for the fake dry-run host: registration APIs record nothing; only real `definePlugin` throws surface. */
export function stubDefineContext(): Record<string, unknown> {
  return {
    action() {},
    tool() {},
    service() {},
    route() {},
    configSchema() {},
    doc: () => ({ get: () => ({}), set() {}, update() {}, delete() {}, flush: async () => {} }),
    sessionDoc: () => ({ get: () => ({}), set() {}, update() {}, delete() {}, listConversationIds: () => [], flush: async () => {} }),
    kv: () => ({ get: () => undefined, set() {}, delete: () => false, list: () => ({ items: [] }), clear() {}, flush: async () => {} }),
    provide() {},
    consume: () => [],
    hook: { onInput() {}, onBeforeTurn() {}, onAgentSpawn() {}, onTurnSettled() {} },
    ui: {
      sidebarItem() {},
      screen() {},
      timelineRenderer() {},
      markdownCodeBlock() {},
      toolView() {},
      composerCompleter() {},
      workbenchPanel() {},
      command() {},
      settingsPanel() {},
      slot() {},
    },
  }
}

export function stubSummaryOf(definition: PluginDefinition, enabled = false) {
  return {
    id: definition.id,
    name: definition.id,
    enabled,
    hooks: [] as never[],
    actions: enabled ? ['ping'] : [],
    tools: [] as string[],
    ...(definition.version !== undefined ? { version: definition.version } : {}),
  }
}

/** Fake dry-run host: records the last registered definition so the doctor's summary lookup succeeds. */
export function makeStubDoctorHost(): PluginDoctorHost {
  let registered: PluginDefinition | undefined
  return {
    async register(definition) {
      await definition.definePlugin(stubDefineContext() as never)
      registered = definition
    },
    list: () => (registered === undefined ? [] : [stubSummaryOf(registered)]),
    async dispose() {},
  }
}
