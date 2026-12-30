import assert from 'node:assert/strict'
import { test } from 'vitest'
import type {
  HelmxHostActionApi,
  HelmxHostAgentApi,
  HelmxHostApi,
  HelmxHostAskApi,
  HelmxHostAssetApi,
  HelmxHostConversationApi,
  HelmxHostCoreApi,
  HelmxHostEnvApi,
  HelmxHostAssetSources,
  HelmxHostOpenPipeProcessPort,
  HelmxHostOpenTunnelPort,
  HelmxHostProfilesPort,
  HelmxHostTriggerApi,
} from '../src/index.js'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Slices = [
  HelmxHostCoreApi, HelmxHostTriggerApi, HelmxHostConversationApi, HelmxHostAskApi,
  HelmxHostAgentApi, HelmxHostActionApi, HelmxHostAssetApi, HelmxHostEnvApi,
]
type SliceKeys<T extends unknown[]> = { [I in keyof T]: keyof T[I] }[number]
type Overlap<T extends unknown[]> = T extends [infer Head, ...infer Rest]
  ? Rest[number] extends never ? never : Extract<keyof Head, keyof Rest[number]> | Overlap<Rest>
  : never

type Partition = [Equal<SliceKeys<Slices>, keyof HelmxHostApi>, Equal<Overlap<Slices>, never>]
type SliceOwnership = [
  Equal<keyof HelmxHostCoreApi, 'isClosing' | 'redact' | 'completeText' | 'refreshModels' | 'listModels' | 'onEvent' | 'emitEvent' | 'issueScopedProcessToken' | 'resolveTurnRequest'>,
  Equal<keyof HelmxHostTriggerApi, 'dispatchTrigger'>,
  Equal<keyof HelmxHostConversationApi,
    | 'waitForInput' | 'deliverAgentReport' | 'submitInputGuarded' | 'createConversation' | 'forkConversation'
    | 'listConversations' | 'visitConversations' | 'isConversationBusy' | 'searchConversations' | 'getConversation' | 'getConversationDetail'
    | 'getConversationSubmission' | 'updateConversation' | 'updateConversationGuarded' | 'setConversationRuntimeModel'
    | 'abortAgentSubmission' | 'abortConversationGuarded' | 'deleteConversationGuarded' | 'resetConversationGuarded' | 'compactConversationGuarded'
    | 'getConversationOwnership' | 'manageConversation' | 'markConversationOwnership'>,
  Equal<keyof HelmxHostAskApi, 'createAsk' | 'cancelAsk'>,
  Equal<keyof HelmxHostAgentApi, 'spawnAgent' | 'runGate' | 'execEnv' | 'resolveSpawnTarget' | 'listActiveSpawnExecutions'>,
  Equal<keyof HelmxHostActionApi, 'captureDelegation' | 'withDelegation' | 'guardConversationAccess' | 'assertResourceAccess' | 'assertReceiptAccess' | 'prepareAction' | 'invokeAction' | 'listActions' | 'listPlugins' | 'listUi' | 'hasStoredSessionDoc'>,
  Equal<keyof HelmxHostAssetApi, 'profiles' | 'skills' | 'secrets' | 'listArtifacts' | 'createArtifact' | 'readArtifact' | 'assetSources'>,
  Equal<keyof HelmxHostEnvApi,
    | 'nodeIpc' | 'openTunnel' | 'openPipeProcess' | 'executionEnv' | 'withFileLock'
    | 'atomicWriteFile' | 'withTargetLock' | 'scanNodeTree' | 'scopedFs' | 'readOnlyGitHistory' | 'inspectNodePathUsage'>,
]
type SignatureParity = [
  Equal<HelmxHostApi['onEvent'], HelmxHostCoreApi['onEvent']>,
  Equal<HelmxHostApi['emitEvent'], HelmxHostCoreApi['emitEvent']>,
  Equal<HelmxHostApi['issueScopedProcessToken'], HelmxHostCoreApi['issueScopedProcessToken']>,
  Equal<HelmxHostApi['resolveTurnRequest'], HelmxHostCoreApi['resolveTurnRequest']>,
  Equal<HelmxHostApi['withFileLock'], HelmxHostEnvApi['withFileLock']>,
  Equal<HelmxHostApi['profiles'], HelmxHostProfilesPort>,
  Equal<HelmxHostApi['openTunnel'], HelmxHostOpenTunnelPort>,
  Equal<HelmxHostApi['openPipeProcess'], HelmxHostOpenPipeProcessPort>,
  Equal<HelmxHostApi['assetSources'], HelmxHostAssetSources>,
  Equal<Parameters<HelmxHostConversationApi['resetConversationGuarded']>, Parameters<HelmxHostApi['resetConversationGuarded']>>,
]

test('ctx.host capability slices partition HelmxHostApi exactly, own their members and keep facade signatures', () => {
  const partition: Partition = [true, true]
  const ownership: SliceOwnership = [true, true, true, true, true, true, true, true]
  const parity: SignatureParity = [true, true, true, true, true, true, true, true, true, true]
  assert.deepEqual(partition, [true, true])
  assert.deepEqual(ownership, [true, true, true, true, true, true, true, true])
  assert.deepEqual(parity, [true, true, true, true, true, true, true, true, true, true])
})
