/**
 * Contract lock for the `ctx.host` capability slices in `src/plugin.ts`:
 * - the 8 domain interfaces partition `keyof HelmxHostApi` exactly: their key union equals the
 *   facade's keys and no key belongs to two slices;
 * - each slice owns its documented member set (re-homing a member is an explicit contract change);
 * - the slices compose back into the flat facade: slice members keep the facade's exact signatures.
 */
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
  HelmxHostKitSyncApi,
  HelmxHostOpenPipeProcessPort,
  HelmxHostOpenTunnelPort,
  HelmxHostProfilesPort,
  HelmxHostTriggerApi,
} from '../src/index.js'

/** Exact type equality (rejects `any` and mutually-assignable-but-different unions). */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type Slices = [
  HelmxHostCoreApi,
  HelmxHostTriggerApi,
  HelmxHostConversationApi,
  HelmxHostAskApi,
  HelmxHostAgentApi,
  HelmxHostActionApi,
  HelmxHostAssetApi,
  HelmxHostEnvApi,
]

/** Union of every slice's keys. */
type SliceKeys<T extends unknown[]> = { [I in keyof T]: keyof T[I] }[number]

/** Keys owned by more than one slice (must stay `never`). */
type Overlap<T extends unknown[]> = T extends [infer Head, ...infer Rest]
  ? Rest[number] extends never
    ? never
    : Extract<keyof Head, keyof Rest[number]> | Overlap<Rest>
  : never

type Partition = [
  Equal<SliceKeys<Slices>, keyof HelmxHostApi>,
  Equal<Overlap<Slices>, never>,
]

type SliceOwnership = [
  Equal<
    keyof HelmxHostCoreApi,
    | 'isClosing'
    | 'redact'
    | 'completeText'
    | 'refreshModels'
    | 'listModels'
    | 'onEvent'
    | 'emitEvent'
    | 'issueScopedProcessToken'
    | 'resolveTurnRequest'
  >,
  Equal<keyof HelmxHostTriggerApi, 'dispatchTrigger'>,
  Equal<
    keyof HelmxHostConversationApi,
    | 'deliverAgentReport'
      | 'submitInputGuarded'
      | 'createConversation'
      | 'forkConversation'
      | 'listConversations'
      | 'searchConversations'
      | 'getConversation'
      | 'getConversationDetail'
      | 'getConversationSubmission'
      | 'updateConversation'
      | 'updateConversationGuarded'
      | 'setConversationRuntimeModel'
      | 'abortConversationGuarded'
      | 'deleteConversationGuarded'
      | 'resetConversationGuarded'
      | 'compactConversationGuarded'
      | 'getConversationOwnership'
      | 'manageConversation'
      | 'markConversationOwnership'
  >,
  Equal<keyof HelmxHostAskApi, 'createAsk' | 'cancelAsk'>,
  Equal<
    keyof HelmxHostAgentApi,
    'spawnAgent' | 'runGate' | 'execEnv' | 'resolveSpawnTarget' | 'listActiveSpawnExecutions'
  >,
  Equal<keyof HelmxHostActionApi, 'prepareAction' | 'invokeAction' | 'listActions' | 'listPlugins' | 'listUi'>,
  Equal<
    keyof HelmxHostAssetApi,
    'profiles' | 'skills' | 'secrets' | 'listArtifacts' | 'createArtifact' | 'readArtifact' | 'kitSync'
  >,
  Equal<
    keyof HelmxHostEnvApi,
    | 'nodeIpc'
    | 'openTunnel'
    | 'openPipeProcess'
    | 'executionEnv'
    | 'withFileLock'
    | 'atomicWriteFile'
    | 'withTargetLock'
    | 'scanNodeTree'
    | 'scopedFs'
    | 'readOnlyGitHistory'
    | 'inspectNodePathUsage'
  >,
]

/** Slice members are the facade's members: overloads, generics and sub-ports survive the split. */
type SignatureParity = [
  Equal<HelmxHostApi['onEvent'], HelmxHostCoreApi['onEvent']>,
  Equal<HelmxHostApi['emitEvent'], HelmxHostCoreApi['emitEvent']>,
  Equal<HelmxHostApi['issueScopedProcessToken'], HelmxHostCoreApi['issueScopedProcessToken']>,
  Equal<HelmxHostApi['resolveTurnRequest'], HelmxHostCoreApi['resolveTurnRequest']>,
  Equal<HelmxHostApi['withFileLock'], HelmxHostEnvApi['withFileLock']>,
  Equal<HelmxHostApi['profiles'], HelmxHostProfilesPort>,
  Equal<HelmxHostApi['openTunnel'], HelmxHostOpenTunnelPort>,
  Equal<HelmxHostApi['openPipeProcess'], HelmxHostOpenPipeProcessPort>,
  Equal<HelmxHostApi['kitSync'], HelmxHostKitSyncApi>,
  Equal<Parameters<HelmxHostConversationApi['resetConversationGuarded']>, Parameters<HelmxHostApi['resetConversationGuarded']>>,
]

test('ctx.host capability slices partition HelmxHostApi exactly, own their members and keep facade signatures', () => {
  const partition: Partition = [true, true]
  assert.deepEqual(partition, [true, true], 'slice key union must equal keyof HelmxHostApi with zero overlap')
  const ownership: SliceOwnership = [true, true, true, true, true, true, true, true]
  assert.deepEqual(ownership, [true, true, true, true, true, true, true, true], 'each slice must own its documented members')
  const parity: SignatureParity = [true, true, true, true, true, true, true, true, true, true]
  assert.deepEqual(parity, [true, true, true, true, true, true, true, true, true, true], 'slice members must keep the facade signatures')
})
