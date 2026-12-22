/**
 * Kernel-owned core managed skills (`managedByPlugin: core:*`) and startup bootstrapper.
 *
 * All five host/domain manuals live directly in `@helmx/kernel`:
 * - `helmx-cli` -> `core:host`
 * - `plugin-dev` -> `core:plugins`
 * - `conversations` -> `core:conversations`
 * - `profiles` -> `core:profiles`
 * - `nodes` -> `core:nodes`
 *
 * The companion kit SOP (`skill-kits`) is a `builtin:skill-kits` plugin managed skill, not a core skill.
 *
 * Bootstrapped during `KernelRuntime.initialize()` before plugin activation so kernel-owned skill
 * directories already carry `core:*` ownership on disk before active plugin owner reconciliation runs.
 */
import { HelmxError, isValidCoreOwnerId, parseSkillFrontmatter, type SkillBundleAsset } from '@helmx/protocol'
import type { ManagedSkillStore } from '../../platform-ports.js'
import { loadCoreSkillAsset } from './assets.js'

export const HELMX_CLI_SKILL_ID = 'helmx-cli'
export const HELMX_CLI_SKILL_OWNER = 'core:host'
export const HELMX_CLI_SKILL_ASSET = loadCoreSkillAsset(HELMX_CLI_SKILL_ID, ['skill-authoring.md', 'ask-user.md'])
export const HELMX_CLI_SKILL_MD = HELMX_CLI_SKILL_ASSET.skillMd
export const HELMX_CLI_SKILL_AUTHORING_MD = HELMX_CLI_SKILL_ASSET.references['skill-authoring.md']!

export const PLUGIN_DEV_SKILL_ID = 'plugin-dev'
export const PLUGIN_DEV_SKILL_OWNER = 'core:plugins'
export const PLUGIN_DEV_SKILL_ASSET = loadCoreSkillAsset(PLUGIN_DEV_SKILL_ID, [
  'backend-api.md',
  'frontend-sdk.md',
  'ui-hig.md',
  'ui-patterns.md',
  'code-splitting.md',
])
export const PLUGIN_DEV_SKILL_MD = PLUGIN_DEV_SKILL_ASSET.skillMd
export const PLUGIN_DEV_BACKEND_API_MD = PLUGIN_DEV_SKILL_ASSET.references['backend-api.md']!
export const PLUGIN_DEV_FRONTEND_SDK_MD = PLUGIN_DEV_SKILL_ASSET.references['frontend-sdk.md']!
export const PLUGIN_DEV_CODE_SPLITTING_MD = PLUGIN_DEV_SKILL_ASSET.references['code-splitting.md']!
export const HELMX_UI_HIG_BODY_MD = PLUGIN_DEV_SKILL_ASSET.references['ui-hig.md']!
export const HELMX_UI_HIG_PATTERNS_MD = PLUGIN_DEV_SKILL_ASSET.references['ui-patterns.md']!

export const CONVERSATIONS_SKILL_ID = 'conversations'
export const CONVERSATIONS_SKILL_OWNER = 'core:conversations'
export const CONVERSATIONS_SKILL_ASSET = loadCoreSkillAsset(CONVERSATIONS_SKILL_ID)
export const CONVERSATIONS_SKILL_MD = CONVERSATIONS_SKILL_ASSET.skillMd

export const NODES_SKILL_ID = 'nodes'
export const NODES_SKILL_OWNER = 'core:nodes'
export const NODES_SKILL_ASSET = loadCoreSkillAsset(NODES_SKILL_ID)
export const NODES_SKILL_MD = NODES_SKILL_ASSET.skillMd

export const PROFILES_SKILL_ID = 'profiles'
export const PROFILES_SKILL_OWNER = 'core:profiles'
export const PROFILES_SKILL_ASSET = loadCoreSkillAsset(PROFILES_SKILL_ID)
export const PROFILES_SKILL_MD = PROFILES_SKILL_ASSET.skillMd

export interface CoreManagedSkillEntry {
  readonly owner: string
  readonly asset: SkillBundleAsset
}

export const CORE_MANAGED_SKILLS: readonly CoreManagedSkillEntry[] = [
  { owner: HELMX_CLI_SKILL_OWNER, asset: HELMX_CLI_SKILL_ASSET },
  { owner: PLUGIN_DEV_SKILL_OWNER, asset: PLUGIN_DEV_SKILL_ASSET },
  { owner: CONVERSATIONS_SKILL_OWNER, asset: CONVERSATIONS_SKILL_ASSET },
  { owner: PROFILES_SKILL_OWNER, asset: PROFILES_SKILL_ASSET },
  { owner: NODES_SKILL_OWNER, asset: NODES_SKILL_ASSET },
]

/**
 * All kernel-owned `core:*` domains reconciled on startup: because core domains are always
 * active, any on-disk skill directory still claiming one of these owners that is not declared
 * in `CORE_MANAGED_SKILLS` is retired cleanly at boot.
 */
const CORE_SKILL_OWNERS: readonly string[] = [
  'core:host',
  'core:conversations',
  'core:profiles',
  'core:models',
  'core:nodes',
  'core:plugins',
  'core:asks',
  'core:skills',
]

/**
 * Sync all kernel-owned core managed skills into `skills/<id>/` and reconcile retired `core:*`
 * skill directories in a single pass.
 */
export async function bootstrapCoreSkills(skills: ManagedSkillStore): Promise<void> {
  for (const entry of CORE_MANAGED_SKILLS) {
    if (!isValidCoreOwnerId(entry.owner)) {
      throw new HelmxError(
        'invalid_core_skill',
        `Core managed skill '${entry.asset.id}' must use a valid 'core:<domain>' owner (got: '${entry.owner}')`,
        500,
        { skillId: entry.asset.id, owner: entry.owner },
      )
    }
    let declaredOwner: string | undefined
    try {
      declaredOwner = parseSkillFrontmatter(entry.asset.skillMd).managedByPlugin
    } catch (error) {
      throw new HelmxError(
        'invalid_core_skill',
        `Core managed skill '${entry.asset.id}' has invalid SKILL.md frontmatter: ${error instanceof Error ? error.message : String(error)}`,
        500,
        { skillId: entry.asset.id, owner: entry.owner },
      )
    }
    if (declaredOwner !== entry.owner) {
      throw new HelmxError(
        'invalid_core_skill',
        `Core managed skill '${entry.asset.id}' must declare 'managedByPlugin: ${entry.owner}' in SKILL.md frontmatter (got: ${declaredOwner ?? 'missing'})`,
        500,
        { skillId: entry.asset.id, owner: entry.owner },
      )
    }
    await skills.ensureSkill(entry.asset, { deferOwnerReconcile: true })
  }
  await skills.reconcileManagedOwners(CORE_SKILL_OWNERS)
}
