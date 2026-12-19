/** Kernel-owned `helmx-cli` managed skill (`managedByPlugin: core:host`). */
import { loadCoreSkillAsset } from './assets.js'

export const HELMX_CLI_SKILL_ID = 'helmx-cli'
export const HELMX_CLI_SKILL_OWNER = 'core:host'
export const HELMX_CLI_SKILL_ASSET = loadCoreSkillAsset(HELMX_CLI_SKILL_ID, ['skill-authoring.md'])
export const HELMX_CLI_SKILL_MD = HELMX_CLI_SKILL_ASSET.skillMd
export const HELMX_CLI_SKILL_AUTHORING_MD = HELMX_CLI_SKILL_ASSET.references['skill-authoring.md']!
