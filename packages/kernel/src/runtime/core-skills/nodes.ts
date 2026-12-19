/** Kernel-owned `nodes` managed skill (`managedByPlugin: core:nodes`). */
import { loadCoreSkillAsset } from './assets.js'

export const NODES_SKILL_ID = 'nodes'
export const NODES_SKILL_OWNER = 'core:nodes'
export const NODES_SKILL_ASSET = loadCoreSkillAsset(NODES_SKILL_ID)
export const NODES_SKILL_MD = NODES_SKILL_ASSET.skillMd
