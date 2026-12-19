/** Kernel-owned `conversations` managed skill (`managedByPlugin: core:conversations`). */
import { loadCoreSkillAsset } from './assets.js'

export const CONVERSATIONS_SKILL_ID = 'conversations'
export const CONVERSATIONS_SKILL_OWNER = 'core:conversations'
export const CONVERSATIONS_SKILL_ASSET = loadCoreSkillAsset(CONVERSATIONS_SKILL_ID)
export const CONVERSATIONS_SKILL_MD = CONVERSATIONS_SKILL_ASSET.skillMd
