/** Kernel-owned `plugin-dev` managed skill (`managedByPlugin: core:plugins`). */
import { loadCoreSkillAsset } from './assets.js'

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
