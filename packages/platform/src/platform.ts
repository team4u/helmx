/**
 * `@helmx/platform` default platform services: the real implementations behind the kernel's consumer-side
 * platform ports (`@helmx/kernel` `platform-ports.ts`). The composition root (`@helmx/hub`) passes
 * `createPlatform` to `KernelRuntime.open({ platform })`; TypeScript checks the structural fit at that
 * join, and the kernel invokes the factory once during boot with its own mechanism facts (data directory,
 * event bus publish, writability guard, secret redaction registry) and resolved machine-level shared skill roots.
 *
 * Every service writes only under the kernel-resolved `dataDir` and never imports kernel code:
 * the dependency direction is `@helmx/protocol` + `@helmx/env-io` <- `@helmx/platform`.
 */
import { join } from 'node:path'
import type { ProfileChangedEvent, ProviderConfig, TemplatesChangedEvent } from '@helmx/protocol'
import { JsonConfigFile } from '@helmx/env-io'
import type { PlatformWriteOptions } from './write-guard.js'
import { AccountService } from './account-service.js'
import { CredentialService } from './credentials.js'
import { NodeTokenService } from './node-token-service.js'
import { ProfileService } from './profile-service.js'
import { ProviderService } from './providers.js'
import { SkillService } from './skill-service.js'
import { TemplateService } from './template-service.js'

export { AccountService } from './account-service.js'
export {
  CredentialService,
  credentialsPath,
} from './credentials.js'
export {
  ProfileService,
  SYSTEM_DEFAULT,
  type ProfileDeleteDeps,
  type ProfileMutationHooks,
  type ProfileServiceEvents,
} from './profile-service.js'
export { ProviderService, type ProviderConfig } from './providers.js'
export {
  SkillService,
  defaultExternalSkillRoots,
  type CustomSkillSaveInput,
  type EnsureSkillOptions,
  type SkillBundleAsset,
  type SkillSummary,
} from './skill-service.js'
export { WriteGuard, type PlatformWriteOptions } from './write-guard.js'
export {
  TemplateService,
  type TemplateSaveHooks,
  type TemplateServiceEvents,
} from './template-service.js'
export { NodeTokenService, type NodeTokenConfigPort, type NodeTokenServiceOptions } from './node-token-service.js'

/** Kernel-owned mechanism facts handed to the factory at boot (structurally the kernel's `PlatformHostPorts`). */
export interface PlatformHost {
  readonly dataDir: string
  /**
   * Machine-level shared skill roots the skill store scans read-only (`~/.agents/skills` is a Hub-level product
   * policy the composition root resolves through `defaultExternalSkillRoots()`; `[]` isolates fully in tests).
   */
  readonly externalSkillRoots: readonly string[]
  publish(type: ProfileChangedEvent['type'] | TemplatesChangedEvent['type'], payload: ProfileChangedEvent | TemplatesChangedEvent): unknown
  assertWritable(): void
  /** Register a plaintext secret in the host's global outbound redaction; returns its disposer. */
  addRedaction(secret: string): () => void
}

/** Model catalog data source over the gateway manifest (`providers.json`) and provider API keys (`credentials.json`). */
export interface PlatformModelSource {
  listProviderConfigs(): Promise<ProviderConfig[]>
  getProviderConfig(id: string): Promise<ProviderConfig | undefined>
  listApiKeys(): Promise<Record<string, string>>
}

/** Assemble the default platform services bound to the kernel-owned data directory and host ports. */
export function createPlatform(host: PlatformHost) {
  // Every default platform write (catalog saves/deletes, provider keys, plugin secrets, account setup/login,
  // default Profile bootstrap, node token issue/remove, custom or managed skill sync) passes through the
  // same kernel writability guard before touching disk.
  const writable: PlatformWriteOptions = { assertWritable: () => host.assertWritable() }
  const providers = new ProviderService(host.dataDir, writable)
  const credentials = new CredentialService(host.dataDir, writable)
  // Single-user account policy over `config.json.auth` (persisted tokens only; managed process tokens stay
  // with the kernel's ProcessTokenAuthority and never reach the platform).
  const accounts = new AccountService(host.dataDir, writable)
  const modelSource: PlatformModelSource = {
    listProviderConfigs: () => providers.list(),
    getProviderConfig: (id) => providers.get(id),
    listApiKeys: () => credentials.listAll(),
  }
  return {
    profiles: new ProfileService(host.dataDir, { publish: (type, payload) => host.publish(type, payload) }, writable),
    templates: new TemplateService(host.dataDir, { publish: (type, payload) => host.publish(type, payload) }, writable),
    skills: new SkillService(host.dataDir, host.externalSkillRoots, writable),
    gateways: providers,
    providerKeys: credentials,
    pluginSecrets: credentials,
    accounts,
    modelSource,
    // Node join-token digests live in the shared `config.json` (`nodes` key); the env-io locked config mechanism
    // (same file lock / atomic write / generations as every other config.json consumer) is bound here, and the
    // plaintext tokens are redacted through the kernel's stash via the host port.
    nodeCredentials: new NodeTokenService(
      new JsonConfigFile(join(host.dataDir, 'config.json')),
      { addRedaction: (secret) => host.addRedaction(secret) },
      writable,
    ),
  }
}
