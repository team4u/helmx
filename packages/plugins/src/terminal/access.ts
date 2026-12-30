import {
  HelmxError, boundWorkspaceFileRef, workspaceBinding, workspaceRootRef,
  type ContextReference, type HelmxHostApi, type ResourceRef, type ResourceTick,
} from '@helmx/protocol'
import { actionResource, canAccess, fixedResource } from '../resource-access.js'
import { TERMINAL_PLUGIN_ID as provider, type TerminalSession } from './contracts.js'

export const terminalResource = (tick: ResourceTick) => actionResource(provider, 'terminal', tick, ({ id }: { id: string }) => id.trim())
export const presetResource = actionResource(provider, 'preset', 'manage', ({ id }: { id: string }) => id.trim())
export const modelResource = actionResource(provider, 'preset', 'read', ({ presetId }: { presetId: string }) => presetId.trim())
const nodeRef = (id: string) => ({ provider: 'core:nodes', kind: 'node', id })
export const nodeResource = {
  kind: 'node', tick: 'run',
  resolve({ nodeId }: { nodeId: string }) {
    const id = nodeId.trim()
    return [{ provider, kind: 'node', id }, nodeRef(id)]
  },
} as const
export const preferencesResource = (tick: 'read' | 'manage') => fixedResource(provider, 'preferences', tick)

export function validateTerminalReference(reference: ContextReference) {
  if (reference.provider !== provider || reference.kind !== 'terminal' || !reference.id.trim() || reference.id !== reference.id.trim() ||
      reference.range || reference.expectedRevision !== undefined || reference.quote) {
    throw new HelmxError('validation_error', 'Invalid terminal reference', 400)
  }
}

type Target = Pick<TerminalSession, 'id' | 'nodeId'>
type Workspace = Pick<TerminalSession, 'nodeId' | 'cwd'>

/** Request-local guards retain coordinates, never a previous allow decision. A close may remove the row before delivery. */
export class TerminalAccess {
  readonly #checks: Array<(delivery: boolean) => void> = []
  readonly #conversations = new Set<number>()
  constructor(private readonly host: HelmxHostApi, private readonly agentId?: number) {}

  conversation(id: number | undefined) {
    if (id === undefined || this.#conversations.has(id)) return
    this.#checks.push(this.host.guardConversationAccess(id, 'read'))
    this.#conversations.add(id)
  }

  require(check: (delivery: boolean) => void) {
    check(false)
    this.#checks.push(check)
  }

  check = () => { for (const check of this.#checks) check(false) }
  deliver() { for (const check of this.#checks) check(true) }

  assert(chain: readonly ResourceRef[], tick: ResourceTick) {
    this.host.assertResourceAccess(chain, tick, this.agentId)
  }

  node(id: string, tick: 'run' | 'read' | 'write') {
    this.assert([nodeRef(id)], tick)
  }

  terminal({ id, nodeId }: Target, tick: ResourceTick) {
    this.assert([{ provider, kind: 'terminal', id }], tick)
    this.node(nodeId, tick === 'send' || tick === 'control' || tick === 'run' ? 'run' : 'read')
  }

  visible(session: Target, tick: ResourceTick = 'read') {
    return canAccess(() => this.terminal(session, tick))
  }

  preset(id: string) { this.assert([{ provider, kind: 'preset', id }], 'read') }
  visiblePreset(id: string) { return canAccess(() => this.preset(id)) }

  workspace(location: Workspace) {
    const binding = workspaceBinding(location)
    const root = workspaceRootRef(binding)
    return (path?: string) => this.assert(path === undefined ? [root] : [boundWorkspaceFileRef(binding, path), root], 'read')
  }
}
