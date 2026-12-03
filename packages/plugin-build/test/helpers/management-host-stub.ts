/**
 * Shared stubs for `@helmx/plugin-build` management tests:
 * - `createJsonConfigPort`: real `config.json`-backed `PluginPackagesConfigPort` (the shared `@helmx/env-io`
 *   `JsonConfigFile` mechanism: in-process file lock + atomic write, so concurrent store writes never clash);
 * - `makeStubDoctorHost`: fake dry-run `PluginDoctorHost` for the real 4-stage doctor — runs the real
 *   `definePlugin` against no-op registration APIs (so define-time throws surface as a failed
 *   `register` check) and reports the registered definition in `list()`; `createDoctorHostCalls`
 *   counts how often the doctor requested a dry-run host.
 */
import { join } from 'node:path'
import { JsonConfigFile } from '@helmx/env-io'
import type { PluginDefinition, PluginDoctorHost, PluginPackagesConfigPort } from '@helmx/protocol'

export function createJsonConfigPort(dataDir: string): PluginPackagesConfigPort {
  return new JsonConfigFile(join(dataDir, 'config.json'))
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
