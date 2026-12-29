export const DEFAULT_PROJECT_ID = 'personal' as const
export const PROJECTS_PLUGIN_ID = 'builtin:projects' as const
export const PROJECTS_SCREEN_ID = 'projects' as const
export const PROJECT_DIRECTORY_DOC = 'directory' as const
export const PROJECT_QUERY_REVISION_DOC = 'query-revision' as const

export const projectsTarget = `screen:${PROJECTS_PLUGIN_ID}/${PROJECTS_SCREEN_ID}`

export const projectResourcesTarget = (id: string, dialog?: string) =>
  `${projectsTarget}?projectId=${encodeURIComponent(id)}${dialog ? `&dialog=${encodeURIComponent(dialog)}` : ''}`

export const projectConversationsTarget = (id: string, bucket?: 'needs_attention' | 'running') =>
  `overview?scope=${encodeURIComponent(`groups:${PROJECTS_PLUGIN_ID}/${PROJECT_DIRECTORY_DOC}/${id}`)}&fixed=1${bucket ? `&bucket=${bucket}&source=all` : ''}`
