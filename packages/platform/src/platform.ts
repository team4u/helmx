/**
 * `@helmx/platform` default platform services factory (`createPlatform`) and re-exports.
 */
import { join } from 'node:path'
import type { ProfileChangedEvent, ProviderConfig, TemplatesChangedEvent } from '@helmx/protocol'
import { JsonConfigFile } from '@helmx/env-io'
import type { PlatformWriteOptions } from './write-guard.js'
import { AccountService } from './account-service.js'
import { CredentialService } from './credentials.js'
import { createEncryption } from './encryption.js'
import { NodeTokenService } from './node-token-service.js'
import { ProfileService } from './profile-service.js'
import { ProviderService } from './providers.js'
import { ResourceAccessService } from './resource-access.js'
import { SkillService } from './skill-service.js'
import { TemplateService } from './template-service.js'

export { AccountService } from './account-service.js'
export { CredentialService, credentialsPath } from './credentials.js'
export type { PlatformEncryption } from './encryption.js'
export {
  ProfileService,
  SYSTEM_DEFAULT,
  type ProfileDeleteDeps,
  type ProfileMutationHooks,
  type ProfileServiceEvents,
} from './profile-service.js'
export { ProviderService, type ProviderConfig } from './providers.js'
export { ResourceAccessService, resourceAccessPolicySchema, type ResourceAccessPolicy } from './resource-access.js'
export * from './skill-service.js'
export { WriteGuard, type PlatformWriteOptions } from './write-guard.js'
export { TemplateService, type TemplateSaveHooks, type TemplateServiceEvents } from './template-service.js'
export { NodeTokenService, type NodeTokenConfigPort, type NodeTokenServiceOptions } from './node-token-service.js'

export interface PlatformHost {
  readonly dataDir: string
  readonly externalSkillRoots: readonly string[]
  publish(type: ProfileChangedEvent['type'] | TemplatesChangedEvent['type'], payload: ProfileChangedEvent | TemplatesChangedEvent): unknown
  assertWritable(): void
  addRedaction(secret: string): () => void
}

export interface PlatformModelSource {
  listProviderConfigs(): Promise<ProviderConfig[]>
  getProviderConfig(id: string): Promise<ProviderConfig | undefined>
  listApiKeys(): Promise<Record<string, string>>
}

export function createPlatform(host: PlatformHost) {
  const writable: PlatformWriteOptions = { assertWritable: () => host.assertWritable() }
  const providers = new ProviderService(host.dataDir, writable)
  const encryption = createEncryption(host.dataDir, writable.assertWritable)
  const credentials = new CredentialService(host.dataDir, writable, encryption, (secret) => host.addRedaction(secret))
  const accounts = new AccountService(host.dataDir, writable)
  const modelSource: PlatformModelSource = {
    listProviderConfigs: () => providers.list(),
    getProviderConfig: (id) => providers.get(id),
    listApiKeys: () => credentials.listAll(),
  }
  return {
    resourceAccess: new ResourceAccessService(host.dataDir),
    profiles: new ProfileService(host.dataDir, host, writable),
    templates: new TemplateService(host.dataDir, host, writable),
    skills: new SkillService(host.dataDir, host.externalSkillRoots, writable),
    gateways: providers,
    encryption,
    providerKeys: credentials,
    pluginSecrets: credentials,
    accounts,
    modelSource,
    nodeCredentials: new NodeTokenService(
      new JsonConfigFile(join(host.dataDir, 'config.json')),
      host,
      writable,
    ),
  }
}
