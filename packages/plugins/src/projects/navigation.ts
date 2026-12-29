import type { CONVERSATION_SIGNAL_BUCKETS } from '@helmx/protocol/browser'

export const DEFAULT_PROJECT_ID = 'personal' as const
export const PROJECTS_PLUGIN_ID = 'builtin:projects' as const
export const PROJECTS_SCREEN_ID = 'projects' as const
export const PROJECT_DIRECTORY_DOC = 'directory' as const
export const PROJECT_QUERY_REVISION_DOC = 'query-revision' as const

export const projectsTarget = `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}`

export const projectSettingsTarget = (id: string, dialog?: string) =>
  `${projectsTarget}?projectId=${encodeURIComponent(id)}${dialog ? `&dialog=${encodeURIComponent(dialog)}` : ''}`

export const projectConversationsTarget = (id: string, bucket?: (typeof CONVERSATION_SIGNAL_BUCKETS)[number]) =>
  `overview?scope=${encodeURIComponent(`groups:${PROJECTS_PLUGIN_ID}/${PROJECT_DIRECTORY_DOC}/${id}`)}&fixed=1${bucket ? `&bucket=${bucket}&source=all` : ''}`
