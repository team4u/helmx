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
 * Bootstrapped during `KernelRuntime.initialize()` before plugin activation so kernel-owned skill
 * directories already carry `core:*` ownership on disk before active plugin owner reconciliation runs.
 */
import { HelmxError, isValidCoreOwnerId, parseSkillFrontmatter } from '@helmx/protocol'
import type { BuiltinSkillAsset } from '../../services/skill-service.js'
import type { ManagedSkillStore } from '../../platform-ports.js'
import {
  CONVERSATIONS_SKILL_ASSET,
  CONVERSATIONS_SKILL_ID,
  CONVERSATIONS_SKILL_MD,
  CONVERSATIONS_SKILL_OWNER,
} from './conversations.js'
import {
  HELMX_CLI_SKILL_ASSET,
  HELMX_CLI_SKILL_AUTHORING_MD,
  HELMX_CLI_SKILL_ID,
  HELMX_CLI_SKILL_MD,
  HELMX_CLI_SKILL_OWNER,
} from './helmx-cli.js'
import {
  NODES_SKILL_ASSET,
  NODES_SKILL_ID,
  NODES_SKILL_MD,
  NODES_SKILL_OWNER,
} from './nodes.js'
import {
  PLUGIN_DEV_BACKEND_API_MD,
  PLUGIN_DEV_CODE_SPLITTING_MD,
  PLUGIN_DEV_FRONTEND_SDK_MD,
  PLUGIN_DEV_SKILL_ASSET,
  PLUGIN_DEV_SKILL_ID,
  PLUGIN_DEV_SKILL_MD,
  PLUGIN_DEV_SKILL_OWNER,
} from './plugin-dev.js'
import {
  PROFILES_SKILL_ASSET,
  PROFILES_SKILL_ID,
  PROFILES_SKILL_MD,
  PROFILES_SKILL_OWNER,
} from './profiles.js'
import {
  SKILL_KITS_SKILL_ASSET,
  SKILL_KITS_SKILL_ID,
  SKILL_KITS_SKILL_MD,
  SKILL_KITS_SKILL_OWNER,
} from './skill-kits.js'
import {
  HELMX_UI_HIG_BODY_MD,
  HELMX_UI_HIG_PATTERNS_MD,
} from './ui-hig.js'

export { renderSkillTemplate } from './template.js'
export {
  HELMX_CLI_SKILL_ID,
  HELMX_CLI_SKILL_OWNER,
  HELMX_CLI_SKILL_ASSET,
  HELMX_CLI_SKILL_MD,
  HELMX_CLI_SKILL_AUTHORING_MD,
  HELMX_UI_HIG_BODY_MD,
  HELMX_UI_HIG_PATTERNS_MD,
  PLUGIN_DEV_SKILL_ID,
  PLUGIN_DEV_SKILL_OWNER,
  PLUGIN_DEV_SKILL_ASSET,
  PLUGIN_DEV_SKILL_MD,
  PLUGIN_DEV_BACKEND_API_MD,
  PLUGIN_DEV_FRONTEND_SDK_MD,
  PLUGIN_DEV_CODE_SPLITTING_MD,
  CONVERSATIONS_SKILL_ID,
  CONVERSATIONS_SKILL_OWNER,
  CONVERSATIONS_SKILL_ASSET,
  CONVERSATIONS_SKILL_MD,
  NODES_SKILL_ID,
  NODES_SKILL_OWNER,
  NODES_SKILL_ASSET,
  NODES_SKILL_MD,
  PROFILES_SKILL_ID,
  PROFILES_SKILL_OWNER,
  PROFILES_SKILL_ASSET,
  PROFILES_SKILL_MD,
  SKILL_KITS_SKILL_ID,
  SKILL_KITS_SKILL_OWNER,
  SKILL_KITS_SKILL_ASSET,
  SKILL_KITS_SKILL_MD,
}

export interface CoreManagedSkillEntry {
  readonly owner: string
  readonly asset: BuiltinSkillAsset
}

export const CORE_MANAGED_SKILLS: readonly CoreManagedSkillEntry[] = [
  { owner: HELMX_CLI_SKILL_OWNER, asset: HELMX_CLI_SKILL_ASSET },
  { owner: PLUGIN_DEV_SKILL_OWNER, asset: PLUGIN_DEV_SKILL_ASSET },
  { owner: CONVERSATIONS_SKILL_OWNER, asset: CONVERSATIONS_SKILL_ASSET },
  { owner: PROFILES_SKILL_OWNER, asset: PROFILES_SKILL_ASSET },
  { owner: NODES_SKILL_OWNER, asset: NODES_SKILL_ASSET },
  { owner: SKILL_KITS_SKILL_OWNER, asset: SKILL_KITS_SKILL_ASSET },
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
