/**
 * Attachment upload of the composer send pipeline: per-file upload with explicit
 * per-file task status (`uploading` / `failed`), inline retry/dismiss, and failure
 * notices. After every await the live draft is used, so the stale text / anchor
 * of the render snapshot that started the upload never flows back into the draft.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WebMessageTranslator } from '../../i18n/catalog.js'
import { conversationsApi } from '../../lib/api.js'
import type { PendingAttachment } from '../composer-model.js'
import type { ComposerSendCore } from './core.js'
import type { ComposerNotices } from './notices.js'
import type { UploadFileTask } from './types.js'

export interface ComposerUpload {
  /** Number of attachment uploads in flight. */
  readonly uploading: number
  /** Per-file active or failed upload tasks for the current conversation. */
  readonly uploadTasks: ReadonlyArray<UploadFileTask>
  /** Upload attachments file by file (images and plain files share the path;
   * failures notify explicitly and retain a retryable task chip). */
  readonly uploadFiles: (files: ReadonlyArray<File>) => Promise<void>
  /** Retry a failed per-file upload task by key. */
  readonly retryUpload: (key: string) => Promise<void>
  /** Dismiss a failed upload task chip by key. */
  readonly dismissUpload: (key: string) => void
}

let uploadTaskSeq = 0

export function useComposerUpload(
  core: ComposerSendCore,
  notices: ComposerNotices,
  t: WebMessageTranslator,
): ComposerUpload {
  const {
    conversationId,
    uploading,
    setUploading,
    uploadingRef,
    setAttachments,
    liveDraftRef,
    isActiveConversation,
    isActiveMountedConversation,
    publishHiddenDirty,
  } = core
  const { notifyErrorFor } = notices
  const [uploadTasks, setUploadTasks] = useState<UploadFileTask[]>([])
  const uploadTasksRef = useRef<UploadFileTask[]>([])
  uploadTasksRef.current = uploadTasks

  useEffect(() => {
    uploadTasksRef.current = []
    setUploadTasks([])
  }, [conversationId])

  const uploadFiles = useCallback(
    async (files: ReadonlyArray<File>): Promise<void> => {
      if (files.length === 0) return
      const targetConversationId = conversationId
      const createdTasks: UploadFileTask[] = files.map((file) => ({
        key: `up-${++uploadTaskSeq}`,
        file,
        name: file.name || t('composer.standby.unnamedFile'),
        size: file.size,
        mimeType: file.type || 'application/octet-stream',
        status: 'uploading',
      }))

      if (isActiveConversation(targetConversationId)) {
        setUploadTasks((prev) => {
          const next = [...prev, ...createdTasks]
          uploadTasksRef.current = next
          return next
        })
      }

      uploadingRef.current += files.length
      setUploading(uploadingRef.current)
      for (const task of createdTasks) {
        const { file, key } = task
        try {
          if (file.size > 15 * 1024 * 1024) throw new Error(t('composer.attach.tooLarge'))
          const meta = await conversationsApi.uploadArtifact(targetConversationId, file)
          if (!isActiveConversation(targetConversationId)) continue
          const isImageFile =
            file.type.toLowerCase().startsWith('image/') || meta.mimeType.toLowerCase().startsWith('image/')
          const uploaded: PendingAttachment = {
            artifactId: meta.id,
            name: meta.name,
            size: meta.size,
            mimeType: meta.mimeType,
            ...(isImageFile ? { localFile: file } : {}),
          }
          if (!liveDraftRef.current.attachments.includes(meta.id)) {
            liveDraftRef.current = {
              ...liveDraftRef.current,
              attachments: [...liveDraftRef.current.attachments, meta.id],
            }
          }
          setAttachments((prev) => (prev.some((a) => a.artifactId === meta.id) ? prev : [...prev, uploaded]))
          setUploadTasks((prev) => {
            const next = prev.filter((item) => item.key !== key)
            uploadTasksRef.current = next
            return next
          })
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err)
          if (isActiveConversation(targetConversationId)) {
            setUploadTasks((prev) => {
              const next = prev.map((item) =>
                item.key === key ? { ...item, status: 'failed' as const, error: errorMessage } : item,
              )
              uploadTasksRef.current = next
              return next
            })
          }
          if (isActiveMountedConversation(targetConversationId)) {
            notifyErrorFor(targetConversationId, t('composer.attach.uploadFailedTitle', { name: task.name }), err)
          }
        } finally {
          uploadingRef.current--
          if (isActiveConversation(targetConversationId)) {
            setUploading(uploadingRef.current)
            publishHiddenDirty()
          }
        }
      }
    },
    [conversationId, isActiveConversation, isActiveMountedConversation, notifyErrorFor, publishHiddenDirty, t],
  )

  const dismissUpload = useCallback((key: string): void => {
    setUploadTasks((prev) => {
      const next = prev.filter((item) => item.key !== key)
      uploadTasksRef.current = next
      return next
    })
  }, [])

  const retryUpload = useCallback(
    async (key: string): Promise<void> => {
      const target = uploadTasksRef.current.find((item) => item.key === key && item.status === 'failed')
      if (target === undefined) return
      dismissUpload(key)
      await uploadFiles([target.file])
    },
    [dismissUpload, uploadFiles],
  )

  return { uploading, uploadTasks, uploadFiles, retryUpload, dismissUpload }
}
