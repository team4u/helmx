/**
 * Test-only internal exports (`@helmx/envfabric/testing`).
 *
 * Exposes diagnostic hooks over internal mechanism state required by sibling package test suites
 * (`kernel`) so tests never reach across package boundaries into `../../envfabric/src/`.
 * Production sources (`packages/<pkg>/src/**`) must never import `@helmx/envfabric/testing`.
 */

import type { EnvFabric } from './fabric.js'

export { StreamTable as TunnelTable } from './stream-table.js'
/**
 * Connection registry of a fabric created by `createEnvFabric` (tests register fake nodes / attach gateways
 * with custom options through this; the public `EnvFabric` surface never exposes the registry).
 */
export { internalRegistryOf as testRegistryOf } from './fabric.js'
export { fileMutationQueueSize, onFileMutationEnqueue } from './file-mutation-queue.js'

/** Resolve the local discovery home inside a fixture without changing the process environment. */
export function withLocalSkillHome(fabric: EnvFabric, homeDir: string): EnvFabric {
  const envFor = fabric.execution.envFor.bind(fabric.execution)
  fabric.execution.envFor = (nodeId, cwd) => {
    const env = envFor(nodeId, cwd)
    if (nodeId === 'local') {
      const canonicalPath = env.canonicalPath.bind(env)
      env.canonicalPath = (path, context) => canonicalPath(path === '~' ? homeDir : path, context)
    }
    return env
  }
  return fabric
}
