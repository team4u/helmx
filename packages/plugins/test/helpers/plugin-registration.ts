import assert from 'node:assert/strict'
import type { HelmxPluginContext, JsonSchema, PluginActionSpec, PluginDefinition, PluginToolSpec } from '@helmx/protocol'
import { createProxyMock } from '@helmx/test-kit'

/** Record declarations without starting services or executing host effects. */
export async function recordPlugin(definition: PluginDefinition) {
  const ui: Array<{ surface: string; spec: Record<string, unknown> }> = []
  const actions: PluginActionSpec<unknown, unknown>[] = []
  const tools: PluginToolSpec<unknown>[] = []
  const configSchema: JsonSchema[] = []
  const passthrough = (): object => new Proxy(function () {}, {
    get(_, prop) {
      if (prop === Symbol.toPrimitive) return () => '[recording-passthrough]'
      if (prop !== 'then') return passthrough()
    },
    apply: passthrough,
    construct: passthrough,
  })
  await definition.definePlugin(createProxyMock<HelmxPluginContext>({
    getConfig: () => ({}),
    ui: new Proxy({}, {
      get(_, surface) {
        assert.ok(typeof surface === 'string' && surface.length > 0, 'ctx.ui 扩展面名必须可记录')
        return (spec: Record<string, unknown>) => ui.push({ surface, spec })
      },
    }),
    action: (spec: PluginActionSpec<unknown, unknown>) => actions.push(spec),
    tool: (spec: PluginToolSpec<unknown>) => tools.push(spec),
    configSchema: (schema: JsonSchema) => configSchema.push(schema),
  }, passthrough))
  return { definition, ui, actions, tools, configSchema }
}
