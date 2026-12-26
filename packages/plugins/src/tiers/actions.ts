import type { ActionManifest, HelmxPluginContext, PluginActionSpec, Schema } from '@helmx/protocol'

/** Keep the handler's input and output tied to the schemas passed to the host. */
export type ActionFields<I, O> = Pick<ActionManifest, 'id' | 'description' | 'visibility' | 'idempotent' | 'readOnly' | 'cli'> & {
  inputSchema: Schema<I>
  outputSchema: Schema<O>
}

export function managementActions(ctx: HelmxPluginContext) {
  return <I, O>(spec: ActionFields<I, O> & { handler: PluginActionSpec<NoInfer<I>, NoInfer<O>>['handler'] }) =>
    ctx.action<I, O>({ ...spec, ...(spec.visibility === 'ui' ? {} : { exposeToPrompt: false }) })
}
