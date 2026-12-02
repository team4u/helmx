/**
 * Asset catalog slice and SDK host-slice projections (`HostModelsSlice` / `HostProfilesSlice`)
 * for HelmxExternalStore.
 */
import type {
  ActionManifest,
  CredentialSummary,
  HostModelsSlice,
  HostProfilesSlice,
  PluginConfigCatalogEntry,
  PromptTemplate,
  ProviderConfig,
  SkillSummary,
} from '@helmx/protocol/browser'
import type { ModelCatalogDefaults, ModelDescriptor } from '../api.js'
import { emptyPlan } from './helpers.js'
import type { CatalogSlice, NotifyPlan, ProfilesSlice } from './types.js'

export class StoreCatalogController {
  private catalogState: CatalogSlice = {
    profiles: [],
    profilesLoaded: false,
    assetsLoaded: false,
    models: [],
    modelDefaults: {},
    providers: [],
    credentials: [],
    skills: [],
    actions: [],
    pluginConfigCatalog: [],
    templates: [],
  }
  private profilesSlice: ProfilesSlice = {
    profiles: [],
    profilesLoaded: false,
    assetsLoaded: false,
  }
  private hostModelsSlice: HostModelsSlice | undefined = undefined
  private modelsLoaded = false
  private hostProfilesSlice: HostProfilesSlice | undefined = undefined
  private readonly emit: (plan: NotifyPlan) => void

  constructor(options: { onEmit: (plan: NotifyPlan) => void }) {
    this.emit = options.onEmit
  }

  getCatalogSlice = (): CatalogSlice => this.catalogState
  getProfilesSlice = (): ProfilesSlice => this.profilesSlice
  getModels = (): ModelDescriptor[] => this.catalogState.models
  getModelDefaults = (): ModelCatalogDefaults => this.catalogState.modelDefaults
  getHostModelsSlice = (): HostModelsSlice | undefined => this.hostModelsSlice
  getHostProfilesSlice = (): HostProfilesSlice | undefined => this.hostProfilesSlice
  getProviders = (): ProviderConfig[] => this.catalogState.providers
  getCredentials = (): CredentialSummary[] => this.catalogState.credentials
  getSkills = (): SkillSummary[] => this.catalogState.skills
  getActionsList = (): ActionManifest[] => this.catalogState.actions
  getPluginConfigCatalog = (): PluginConfigCatalogEntry[] => this.catalogState.pluginConfigCatalog
  getTemplates = (): PromptTemplate[] => this.catalogState.templates

  patchCatalog = (patch: Partial<CatalogSlice>, plan = emptyPlan(), deferEmit = false): void => {
    const prev = this.catalogState
    const next: CatalogSlice = { ...prev, ...patch }
    let changed = false
    if (
      next.profiles !== prev.profiles ||
      next.profilesLoaded !== prev.profilesLoaded ||
      next.assetsLoaded !== prev.assetsLoaded
    ) {
      this.profilesSlice = {
        profiles: next.profiles,
        profilesLoaded: next.profilesLoaded,
        assetsLoaded: next.assetsLoaded,
      }
      plan.domains.add('profiles')
      changed = true
    }
    if (
      next.profilesLoaded !== prev.profilesLoaded ||
      (next.profilesLoaded && next.profiles !== prev.profiles)
    ) {
      this.hostProfilesSlice = next.profilesLoaded ? next.profiles : undefined
      plan.domains.add('hostProfiles')
      changed = true
    }
    const prevModelsLoaded = this.modelsLoaded
    const nextModelsLoaded =
      patch.assetsLoaded === false
        ? false
        : patch.models !== undefined
          ? true
          : prevModelsLoaded
    if (nextModelsLoaded !== prevModelsLoaded) {
      this.modelsLoaded = nextModelsLoaded
      changed = true
    }
    if (next.models !== prev.models || next.modelDefaults !== prev.modelDefaults) {
      plan.domains.add('models')
      changed = true
    }
    const prevHostModelsReady = prev.assetsLoaded && prevModelsLoaded
    const nextHostModelsReady = next.assetsLoaded && nextModelsLoaded
    if (
      nextHostModelsReady !== prevHostModelsReady ||
      (nextHostModelsReady && (next.models !== prev.models || next.modelDefaults !== prev.modelDefaults))
    ) {
      this.hostModelsSlice = nextHostModelsReady ? { models: next.models, ...next.modelDefaults } : undefined
      plan.domains.add('hostModels')
      changed = true
    }
    if (next.providers !== prev.providers) { plan.domains.add('providers'); changed = true }
    if (next.credentials !== prev.credentials) { plan.domains.add('credentials'); changed = true }
    if (next.skills !== prev.skills) { plan.domains.add('skills'); changed = true }
    if (next.actions !== prev.actions) { plan.domains.add('actions'); changed = true }
    if (next.pluginConfigCatalog !== prev.pluginConfigCatalog) { plan.domains.add('pluginConfigCatalog'); changed = true }
    if (next.templates !== prev.templates) { plan.domains.add('templates'); changed = true }
    if (!changed) return
    this.catalogState = next
    plan.domains.add('catalog')
    plan.domains.add('all')
    if (!deferEmit) this.emit(plan)
  }

  resetOnLogout(plan: NotifyPlan, deferEmit: boolean): void {
    this.patchCatalog(
      {
        profilesLoaded: false,
        assetsLoaded: false,
        profiles: [],
        models: [],
        modelDefaults: {},
        providers: [],
        credentials: [],
        skills: [],
        actions: [],
        pluginConfigCatalog: [],
        templates: [],
      },
      plan,
      deferEmit,
    )
  }
}
