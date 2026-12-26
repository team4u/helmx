export const SKILL_KIT_MANIFEST_PATH = 'helmx/kit.json' as const
export const SKILL_KIT_SOURCES = ['data', 'agents', 'node'] as const
export const SKILL_KIT_STATUSES = ['uninstalled', 'outdated', 'up_to_date', 'invalid_manifest'] as const
export type SkillKitStatus = (typeof SKILL_KIT_STATUSES)[number]

export const SKILL_KIT_ASSET_STATUSES = [
  'uninstalled',
  'unmanaged_collision',
  'deleted_locally',
  'up_to_date',
  'local_ahead',
  'clean_update',
  'conflict',
  'owned_by_other_kit',
] as const
export type SkillKitAssetStatus = (typeof SKILL_KIT_ASSET_STATUSES)[number]

export const SKILL_KIT_PLUGIN_STATUSES = [
  'missing',
  'source_changed',
  'installed',
  'remote_plugin_path_unsupported',
] as const
export type SkillKitPluginStatus = (typeof SKILL_KIT_PLUGIN_STATUSES)[number]
