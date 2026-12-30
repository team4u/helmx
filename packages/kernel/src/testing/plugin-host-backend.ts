/**
 * Baseline test fixture for `PluginHostBackend`: `isClosing` -> false, `redact` -> identity,
 * `resolveTurnRequest` -> undefined, `skills.ensureSkill` records calls, all other wired ports
 * throw explicit `501 unsupported`. Unwired optional ports (`nodeIpc`, `openTunnel`, `openPipeProcess`,
 * `assetSources`) remain `undefined`.
 */
import { HelmxError, type PluginSkillAsset, type TargetPathRef } from '@helmx/protocol'
import type { PluginHostBackend } from '../plugins/index.js'

function unsupported(what: string): never {
  throw new HelmxError(
    'unsupported',
    `test fixture does not implement host capability: ${what} (override in concrete fixture)`,
    501,
  )
}

function unsupportedGroup<T extends object>(prefix: string, methods: readonly (keyof T & string)[]): T {
  const group: Record<string, () => never> = {}
  for (const key of methods) group[key] = () => unsupported(`${prefix}.${key}`)
  return group as T
}

type PortFn<K extends keyof PluginHostBackend> = NonNullable<PluginHostBackend[K]> extends (...args: infer A) => infer R ? (...args: A) => R : never
type Args<K extends keyof PluginHostBackend> = Parameters<PortFn<K>>
type Ret<K extends keyof PluginHostBackend> = ReturnType<PortFn<K>>

export class PluginHostBackendFixtureBase implements PluginHostBackend {
  readonly resourceAccess: PluginHostBackend['resourceAccess'] = { revision: 0, withReadSnapshot: read => read(), assertAccess() {} }
  readonly ensuredSkills: PluginSkillAsset[] = []

  isClosing(): boolean { return false }
  waitForInput(..._a: Args<'waitForInput'>): Ret<'waitForInput'> { unsupported('host.waitForInput') }
  redact(text: string): string { return text }
  resolveTurnRequest(..._a: Args<'resolveTurnRequest'>): Ret<'resolveTurnRequest'> { return undefined }
  execEnv(..._a: Args<'execEnv'>): Ret<'execEnv'> { throw new HelmxError('unsupported', 'this fixture does not execute node commands', 501) }

  profiles: PluginHostBackend['profiles'] = unsupportedGroup('host.profiles', ['list', 'get', 'getSystem', 'save', 'directory'])
  skills: PluginHostBackend['skills'] = {
    ...unsupportedGroup<Pick<PluginHostBackend['skills'], 'list' | 'readFile'>>('host.skills', ['list', 'readFile']),
    ensureSkill: async (asset) => { this.ensuredSkills.push(structuredClone(asset)) },
  }
  secrets: PluginHostBackend['secrets'] = unsupportedGroup('host.secrets', ['get', 'set', 'delete', 'addRedaction'])
  readOnlyGitHistory: NonNullable<PluginHostBackend['readOnlyGitHistory']> = unsupportedGroup(
    'host.readOnlyGitHistory', ['detectRepo', 'listFileHistory', 'readFileRevision', 'initRepo'],
  )

  dispatchTrigger(..._a: Args<'dispatchTrigger'>): Ret<'dispatchTrigger'> { unsupported('host.dispatchTrigger') }
  deliverAgentReport(..._a: Args<'deliverAgentReport'>): Ret<'deliverAgentReport'> { unsupported('host.deliverAgentReport') }
  submitInputGuarded(..._a: Args<'submitInputGuarded'>): Ret<'submitInputGuarded'> { unsupported('host.submitInputGuarded') }
  createConversation(..._a: Args<'createConversation'>): Ret<'createConversation'> { unsupported('host.createConversation') }
  forkConversation(..._a: Args<'forkConversation'>): Ret<'forkConversation'> { unsupported('host.forkConversation') }
  isConversationBusy(..._a: Args<'isConversationBusy'>): Ret<'isConversationBusy'> { unsupported('host.isConversationBusy') }
  listConversations(..._a: Args<'listConversations'>): Ret<'listConversations'> { unsupported('host.listConversations') }
  visitConversations(..._a: Args<'visitConversations'>): void { unsupported('host.visitConversations') }
  searchConversations(..._a: Args<'searchConversations'>): Ret<'searchConversations'> { unsupported('host.searchConversations') }
  getConversation(..._a: Args<'getConversation'>): Ret<'getConversation'> { unsupported('host.getConversation') }
  getConversationDetail(..._a: Args<'getConversationDetail'>): Ret<'getConversationDetail'> { unsupported('host.getConversationDetail') }
  getConversationSubmission(..._a: Args<'getConversationSubmission'>): Ret<'getConversationSubmission'> { unsupported('host.getConversationSubmission') }
  updateConversation(..._a: Args<'updateConversation'>): Ret<'updateConversation'> { unsupported('host.updateConversation') }
  updateConversationGuarded(..._a: Args<'updateConversationGuarded'>): Ret<'updateConversationGuarded'> { unsupported('host.updateConversationGuarded') }
  setConversationRuntimeModel(..._a: Args<'setConversationRuntimeModel'>): Ret<'setConversationRuntimeModel'> { unsupported('host.setConversationRuntimeModel') }
  abortConversationGuarded(..._a: Args<'abortConversationGuarded'>): Ret<'abortConversationGuarded'> { unsupported('host.abortConversationGuarded') }
  deleteConversationGuarded(..._a: Args<'deleteConversationGuarded'>): Ret<'deleteConversationGuarded'> { unsupported('host.deleteConversationGuarded') }
  resetConversationGuarded(..._a: Args<'resetConversationGuarded'>): Ret<'resetConversationGuarded'> { unsupported('host.resetConversationGuarded') }
  compactConversationGuarded(..._a: Args<'compactConversationGuarded'>): Ret<'compactConversationGuarded'> { unsupported('host.compactConversationGuarded') }
  getConversationOwnership(..._a: Args<'getConversationOwnership'>): Ret<'getConversationOwnership'> { unsupported('host.getConversationOwnership') }
  listArtifacts(..._a: Args<'listArtifacts'>): Ret<'listArtifacts'> { unsupported('host.listArtifacts') }
  createArtifact(..._a: Args<'createArtifact'>): Ret<'createArtifact'> { unsupported('host.createArtifact') }
  readArtifact(..._a: Args<'readArtifact'>): Ret<'readArtifact'> { unsupported('host.readArtifact') }
  completeText(..._a: Args<'completeText'>): Ret<'completeText'> { unsupported('host.completeText') }
  executionEnv(..._a: Args<'executionEnv'>): Ret<'executionEnv'> { unsupported('host.executionEnv') }
  withFileLock<T>(_path: string, _fn: () => Promise<T>, _opts?: { signal?: AbortSignal }): Promise<T> { unsupported('host.withFileLock') }
  atomicWriteFile(..._a: Args<'atomicWriteFile'>): Ret<'atomicWriteFile'> { unsupported('host.atomicWriteFile') }
  withTargetLock<T>(_target: TargetPathRef, _fn: () => Promise<T>, _opts?: { signal?: AbortSignal }): Promise<T> { unsupported('host.withTargetLock') }
  scanNodeTree(..._a: Args<'scanNodeTree'>): Ret<'scanNodeTree'> { unsupported('host.scanNodeTree') }
  scopedFs(..._a: Args<'scopedFs'>): Ret<'scopedFs'> { unsupported('host.scopedFs') }
  manageConversation(..._a: Args<'manageConversation'>): Ret<'manageConversation'> { unsupported('host.manageConversation') }
  markConversationOwnership(..._a: Args<'markConversationOwnership'>): Ret<'markConversationOwnership'> { unsupported('host.markConversationOwnership') }
  spawnAgent(..._a: Args<'spawnAgent'>): Ret<'spawnAgent'> { unsupported('host.spawnAgent') }
  runGate(..._a: Args<'runGate'>): Ret<'runGate'> { unsupported('host.runGate') }
  resolveSpawnTarget(..._a: Args<'resolveSpawnTarget'>): Ret<'resolveSpawnTarget'> { unsupported('host.resolveSpawnTarget') }
  listActiveSpawnExecutions(..._a: Args<'listActiveSpawnExecutions'>): Ret<'listActiveSpawnExecutions'> { unsupported('host.listActiveSpawnExecutions') }
  inspectNodePathUsage(..._a: Args<'inspectNodePathUsage'>): Ret<'inspectNodePathUsage'> { unsupported('host.inspectNodePathUsage') }
  refreshModels(..._a: Args<'refreshModels'>): Ret<'refreshModels'> { unsupported('host.refreshModels') }
  listModels(..._a: Args<'listModels'>): Ret<'listModels'> { unsupported('host.listModels') }
  createAsk(..._a: Args<'createAsk'>): Ret<'createAsk'> { unsupported('host.createAsk') }
  cancelAsk(..._a: Args<'cancelAsk'>): Ret<'cancelAsk'> { unsupported('host.cancelAsk') }
  onEvent(..._a: Args<'onEvent'>): Ret<'onEvent'> { unsupported('host.onEvent') }
  emitEvent(..._a: Args<'emitEvent'>): Ret<'emitEvent'> { unsupported('host.emitEvent') }
  issueScopedProcessToken(..._a: Args<'issueScopedProcessToken'>): Ret<'issueScopedProcessToken'> { unsupported('host.issueScopedProcessToken') }
}

export function createPluginHostBackendFixture(): PluginHostBackend {
  const d = new PluginHostBackendFixtureBase()
  const out: Record<string, unknown> = {
    resourceAccess: d.resourceAccess,
    profiles: { ...d.profiles },
    skills: { ...d.skills },
    secrets: { ...d.secrets },
    readOnlyGitHistory: { ...d.readOnlyGitHistory },
  }
  for (const name of Object.getOwnPropertyNames(PluginHostBackendFixtureBase.prototype)) {
    if (name === 'constructor') continue
    const fn = (d as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
    if (typeof fn === 'function') out[name] = fn.bind(d)
  }
  return out as unknown as PluginHostBackend
}
