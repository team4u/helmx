import { useCallback } from 'react'
import type { ConversationSummary } from '@helmx/protocol/browser'
import { assertAssistantTarget, canUseAssistant } from '../assistant/personal.js'
import type { WebMessageTranslator } from '../i18n/catalog.js'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useHelmxExternalStore } from '../lib/store-context.js'
import { HELMX_MAX_ATTACHMENT_BYTES } from './composer-drag-drop.js'
import { hasDraft, uploadsInFlight, visibleAttachments, type ComposerEditor, type UploadFileTask } from './composer-editor.js'
import { standbyWriteScope } from './agent-standby/conversation-draft-scope.js'
import { readComposerGroups, sameComposerGroups } from './composer-groups.js'
import { uploadedAttachment, type PendingAttachment } from './composer-model.js'

let uploadTaskSeq = 0

export function useComposerUploads(
  editor: ComposerEditor, conversation: ConversationSummary, personalAssistant: boolean | undefined, t: WebMessageTranslator,
  notifyError: (title: string, err: unknown) => void, warnBlocked: (key: 'composer.send.busyOrEmpty' | 'composer.command.checkGroup') => void,
) {
  const externalStore = useHelmxExternalStore()
  const { id: conversationId, read, update, patch: patchDraft, isBusy } = editor
  const addAttachment = useCallback((attachment: PendingAttachment) => {
    const current = read().draft.attachments
    if (!current.some((item) => item.artifactId === attachment.artifactId)) patchDraft({ attachments: [...current, attachment] })
  }, [patchDraft])

  const stageAttachment = useCallback((attachment: PendingAttachment) => {
    if (!read().sending) addAttachment(attachment)
  }, [addAttachment])

  const removeAttachment = useCallback((artifactId: string) => {
    const state = read()
    const attachments = visibleAttachments(state).filter(item => item.artifactId !== artifactId)
    if (typeof state.sending === 'object') update({ sending: { attachments } })
    else patchDraft({ attachments })
  }, [editor])

  const dismissUpload = useCallback((key: string) => {
    // Dismissing a progress chip does not cancel its upload or release the send lock.
    update({ uploadTasks: read().uploadTasks.flatMap(task => {
      if (task.key !== key) return [task]
      return task.status === 'failed' ? [] : [{ ...task, hidden: true }]
    }) })
  }, [editor])

  const uploadFiles = useCallback(async (files: readonly File[], retry?: UploadFileTask) => {
    if (!files.length || !editor.active()) return
    if (isBusy()) { warnBlocked('composer.send.busyOrEmpty'); return }
    const { draft, uploadTasks } = read()
    const privateUpload = personalAssistant || draft.personalAssistant || retry?.personalAssistant
    const membership = readComposerGroups(externalStore, conversationId)
    if (!membership.ready) { warnBlocked('composer.command.checkGroup'); return }
    const groups = retry?.groups ?? draft.groups ?? membership.groups
    const created: UploadFileTask[] = files.map(file => ({
      groups, ...(privateUpload && { personalAssistant: true }),
      key: `up-${++uploadTaskSeq}`, file, name: file.name || t('composer.standby.unnamedFile'),
      size: file.size, mimeType: file.type || 'application/octet-stream', status: 'uploading',
    }))
    update({ uploadTasks: [...uploadTasks.filter(task => task.key !== retry?.key), ...created] })
    // Capture a file-only draft when the file is selected, before the upload can race a move.
    if (!draft.groups) patchDraft({ groups })
    let uploadedAny = false
    for (const task of created) {
      if (editor.stale()) return
      try {
        if (task.size > HELMX_MAX_ATTACHMENT_BYTES) throw new Error(t('composer.attach.tooLarge'))
        if (!sameComposerGroups(membership.groups, groups) || (draft.groups && !sameComposerGroups(draft.groups, groups))) throw new Error(t('composer.command.checkGroup'))
        if (privateUpload) {
          if (!externalStore || !canUseAssistant(externalStore.zustand.getState(), conversationId, conversation)) throw new Error(t('shell.assistant.unavailable'))
          await assertAssistantTarget(externalStore, conversationId, t)
          if (editor.stale()) return
        }
        const uploaded = await conversationsApi.uploadArtifact(conversationId, task.file, standbyWriteScope(externalStore, groups[0]))
        if (editor.stale()) return
        if (privateUpload && !read().draft.personalAssistant) patchDraft({ personalAssistant: true })
        addAttachment(uploadedAttachment(uploaded, task.file))
        uploadedAny = true
        update({ uploadTasks: read().uploadTasks.filter(item => item.key !== task.key) })
      } catch (err) {
        if (editor.stale()) return
        update({ uploadTasks: read().uploadTasks.flatMap(item => {
          if (item.key !== task.key) return [item]
          return item.hidden ? [] : [{ ...item, status: 'failed' as const, error: errorText(err) }]
        }) })
        if (!uploadsInFlight(read()) && !hasDraft(read().draft)) patchDraft({})
        if (editor.mounted) notifyError(t('composer.attach.uploadFailedTitle', { name: task.name }), err)
      }
    }
    if (uploadedAny && !editor.mounted) editor.preserve(read().draft)
  }, [personalAssistant, conversation, externalStore, editor, addAttachment, notifyError, t, warnBlocked])

  const retryUpload = useCallback(async (key: string) => {
    const target = read().uploadTasks.find(task => task.key === key && task.status === 'failed')
    if (!target) return
    await uploadFiles([target.file], target)
  }, [editor, uploadFiles])

  return { uploadFiles, retryUpload, dismissUpload, stageAttachment, removeAttachment }
}
