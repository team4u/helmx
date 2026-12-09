/**
 * Prefetch-then-Open controller for workspace & node file preview links (pure .ts, Fast Refresh safe).
 *
 * Fetches the target file once with `scope: 'node'` before opening `WorkspaceFileSurface` /
 * `WorkspaceFilePreviewModal`:
 * - On success: normalizes to the server's canonical path (preventing duplicate right-stage
 *   tabs between `~/a.toml` and `/root/a.toml`, or `./src/a.ts` and `/repo/src/a.ts`), primes
 *   the one-shot prefetch slot so the preview renders immediately with zero second request,
 *   and opens the right-stage tab / modal.
 * - On failure (404, directory, pseudo-file, offline node, >15 MiB): pushes an inline notice
 *   toast and leaves navigation untouched (never pops an empty error tab).
 */
import { useCallback, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { useWebLocale } from '../../i18n/use-web-locale.js'
import { conversationsApi } from '../../lib/api.js'
import { errorText } from '../../lib/error-text.js'
import type { RightStageTabMode } from '../../lib/right-stage-model.js'
import { useStoreActions } from '../../lib/store-context.js'
import type { HelmxStoreValue } from '../../lib/types.js'
import { primeWorkspaceFilePrefetch } from './workspace-file-prefetch.js'

export interface OpenWorkspaceFileRequest {
  readonly conversationId: number
  readonly path: string
  readonly startLine?: number
  readonly endLine?: number
  readonly mode?: RightStageTabMode
}

export interface OpenWorkspaceFileDeps {
  readonly openFilePreview: HelmxStoreValue['openFilePreview']
  readonly pushNotice: HelmxStoreValue['pushNotice']
  readonly t: WebMessageTranslator
}

export function workspaceFileRequestKey(req: Pick<OpenWorkspaceFileRequest, 'conversationId' | 'path'>): string {
  return `${req.conversationId}:${req.path}`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export async function openWorkspaceFileVerified(
  req: OpenWorkspaceFileRequest,
  deps: OpenWorkspaceFileDeps,
  signal?: AbortSignal,
): Promise<{ ok: true; path: string } | { ok: false }> {
  try {
    const result = await conversationsApi.fetchWorkspaceFile(req.conversationId, req.path, {
      inline: true,
      scope: 'node',
      ...(signal !== undefined ? { signal } : {}),
    })
    const canonicalPath =
      result.insideCwd === true && result.workspacePath !== undefined
        ? result.workspacePath
        : result.resolvedPath ?? req.path
    primeWorkspaceFilePrefetch(req.conversationId, canonicalPath, result)
    deps.openFilePreview({
      conversationId: req.conversationId,
      path: canonicalPath,
      ...(req.startLine !== undefined ? { startLine: req.startLine } : {}),
      ...(req.endLine !== undefined ? { endLine: req.endLine } : {}),
      ...(req.mode !== undefined ? { mode: req.mode } : {}),
    })
    return { ok: true, path: canonicalPath }
  } catch (error: unknown) {
    if (isAbortError(error)) return { ok: false }
    deps.pushNotice({
      type: 'notification',
      level: 'error',
      title: deps.t('conv.workspaceFile.openFailed'),
      body: `${req.path} — ${errorText(error)}`,
    })
    return { ok: false }
  }
}

export interface WorkspaceFileOpener {
  readonly openingKey: string | null
  readonly openFile: (req: OpenWorkspaceFileRequest) => Promise<void>
}

export function useOpenWorkspaceFile(): (req: OpenWorkspaceFileRequest) => Promise<void> {
  const { openFilePreview, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const inFlightKeysRef = useRef<Set<string>>(new Set())

  return useCallback(
    async (req: OpenWorkspaceFileRequest): Promise<void> => {
      const key = workspaceFileRequestKey(req)
      if (inFlightKeysRef.current.has(key)) return
      inFlightKeysRef.current.add(key)
      try {
        await openWorkspaceFileVerified(req, { openFilePreview, pushNotice, t })
      } finally {
        inFlightKeysRef.current.delete(key)
      }
    },
    [openFilePreview, pushNotice, t],
  )
}

export function useWorkspaceFileOpener(): WorkspaceFileOpener {
  const { openFilePreview, pushNotice } = useStoreActions()
  const { t } = useWebLocale()
  const [openingKey, setOpeningKey] = useState<string | null>(null)
  const inFlightKeysRef = useRef<Set<string>>(new Set())

  const openFile = useCallback(
    async (req: OpenWorkspaceFileRequest): Promise<void> => {
      const key = workspaceFileRequestKey(req)
      if (inFlightKeysRef.current.has(key)) return
      inFlightKeysRef.current.add(key)
      setOpeningKey(key)
      try {
        await openWorkspaceFileVerified(req, { openFilePreview, pushNotice, t })
      } finally {
        inFlightKeysRef.current.delete(key)
        setOpeningKey((current) => (current === key ? null : current))
      }
    },
    [openFilePreview, pushNotice, t],
  )

  return { openingKey, openFile }
}
