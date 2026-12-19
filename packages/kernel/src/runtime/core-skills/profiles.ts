/** Kernel-owned `profiles` managed skill (`managedByPlugin: core:profiles`). */
import { loadCoreSkillAsset } from './assets.js'

export const PROFILES_SKILL_ID = 'profiles'
export const PROFILES_SKILL_OWNER = 'core:profiles'
export const PROFILES_SKILL_ASSET = loadCoreSkillAsset(PROFILES_SKILL_ID)
export const PROFILES_SKILL_MD = PROFILES_SKILL_ASSET.skillMd
