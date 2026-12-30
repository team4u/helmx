import { useCallback, useContext, type DragEvent } from 'react'
import { isContextReference, selectionReference, selectionSizeIssue } from '@helmx/protocol/browser'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { usePrimaryTarget, useStoreActions } from '../lib/store-context.js'
import { PaneShortcutContext } from '../lib/pane-shortcuts.js'
import { useConversationLineage } from '../lib/store/use-retained-conversation-summaries.js'
import type { PreviewControllerState } from './preview-blob-hooks.js'
import { dispatchComposerInsert, type ComposerInsertPayload } from './composer-inserts.js'
import {
  buildAuthorizedWorkspaceReference, buildOutsideWorkspacePathReference, buildArtifactTextReference,
  isArtifactLineageAuthorized, writeArtifactDragData, writeContextRefDragData,
  formatPreviewDisplayRange, type PreviewLineRange, type PreviewSelectionSnapshot,
} from './preview-selection-model.js'

interface PreviewReference extends Pick<ComposerInsertPayload, 'attachments' | 'references'> {
  fallback?: string
  outsideCwd?: boolean
}

export function usePreviewComposer(preview: PreviewControllerState, range?: PreviewLineRange, onClose?: () => void) {
  const { document: doc, meta, insideCwd, name } = preview
  const primary = usePrimaryTarget()
  const paneId = useContext(PaneShortcutContext)
  const file = doc.kind === 'file'
  const artifactId = file ? undefined : doc.artifactId
  const loaded = preview.state.phase === 'loaded' ? preview.state : undefined
  const title = file ? loaded?.workspacePath ?? doc.path : name
  const sourceConversationId = meta?.conversationId ?? doc.conversationId
  const conversationId = file ? doc.conversationId : !paneId && primary.kind === 'conversation'
    ? primary.conversationId : doc.conversationId ?? meta?.conversationId
  const lineage = useConversationLineage(file ? undefined : conversationId)
  const reference = useCallback((startLine?: number, endLine?: number): PreviewReference => {
    if (artifactId === undefined) {
      const ref = buildAuthorizedWorkspaceReference({ path: title, insideCwd, workspace: preview.workspace, revision: loaded?.revision, startLine, endLine })
      return ref ? { references: [ref] } : { outsideCwd: true, fallback: buildOutsideWorkspacePathReference(title, startLine, endLine) }
    }
    if (meta && conversationId !== undefined && isArtifactLineageAuthorized(lineage, conversationId, meta.conversationId)) {
      return { attachments: [{ artifactId: meta.id, name: meta.name, mimeType: meta.mimeType, size: meta.size, sourceConversationId: meta.conversationId }] }
    }
    return { fallback: buildArtifactTextReference(artifactId, title) }
  }, [artifactId, title, insideCwd, meta, conversationId, lineage, preview.workspace, loaded?.revision])
  const onDragStartSource = (event: DragEvent<HTMLElement>) => {
    if (meta) writeArtifactDragData(event.dataTransfer, { artifactId: meta.id, name: meta.name, mimeType: meta.mimeType, size: meta.size, conversationId: meta.conversationId })
    else {
      const ref = reference(range?.start, range?.end).references?.[0]
      if (ref && isContextReference(ref)) writeContextRefDragData(event.dataTransfer, ref, buildOutsideWorkspacePathReference(title, range?.start, range?.end).trim())
    }
  }
  const { t, locale } = useWebLocale()
  const { openTarget, pushNotice } = useStoreActions()
  // Highlighted lines can be unrelated to the actual DOM selection.
  const quote = useCallback(({ text, startLine, endLine }: PreviewSelectionSnapshot) => {
    const ref = reference(startLine, endLine)
    const source = ref.references?.[0] ?? {
      id: artifactId ? `artifact:${artifactId}` : name,
      label: `${name}${formatPreviewDisplayRange(startLine, endLine)}`,
      ...(startLine && { range: { startLine, ...(endLine && { endLine }) } }),
      ...(artifactId && { target: `artifact:${artifactId}` }),
    }
    return selectionReference(text, source, artifactId ? sourceConversationId : conversationId)
  }, [reference, artifactId, sourceConversationId, name, conversationId])
  const insert = useCallback((selection?: PreviewSelectionSnapshot) => {
    if (conversationId === undefined) return
    const ref = selection && quote(selection)
    const issue = ref && selectionSizeIssue(ref, locale)
    if (issue) { pushNotice({ type: 'notification', level: 'error', title: issue }); return }
    const { fallback, outsideCwd, ...payload }: PreviewReference = ref
      ? { references: [ref] } : reference(range?.start, range?.end)
    if (payload.references?.some(item => !isContextReference(item))) {
      pushNotice({ type: 'notification', level: 'error', title: t('conv.workspaceFile.reselect') })
      return
    }
    const delivered = dispatchComposerInsert({ conversationId, ...payload, insertText: fallback, focus: true })
    if (!delivered) openTarget({ kind: 'conversation', conversationId })
    if (!selection) pushNotice({
      type: 'notification', level: 'success',
      title: t(outsideCwd ? 'conv.preview.outsideCwdTextRefNotice' : 'conv.preview.referencedNotice'),
    })
    onClose?.()
  }, [conversationId, onClose, reference, quote, range, openTarget, pushNotice, t, locale])
  const onReferenceToComposer = useCallback(() => insert(), [insert])
  return {
    onDragStartSource: insideCwd || meta ? onDragStartSource : undefined,
    ...(conversationId === undefined || conversationId <= 0 ? {} : { onReferenceToComposer, onAskSelection: insert, selectionReference: quote }),
  }
}
