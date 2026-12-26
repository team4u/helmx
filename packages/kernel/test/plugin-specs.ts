import type { PluginActionSpec, PluginToolSpec } from '@helmx/protocol'

const emptySchema = { type: 'object', properties: {} } as const

export function action(id: string, extra: Partial<Omit<PluginActionSpec<unknown, unknown>, 'id'>> = {}): PluginActionSpec<unknown, unknown> {
  return { id, description: id, inputSchema: emptySchema, outputSchema: emptySchema, handler: () => ({}), ...extra }
}

export function tool(name: string, description = 'x'): PluginToolSpec {
  return { name, description, inputSchema: emptySchema, execute: () => description }
}
