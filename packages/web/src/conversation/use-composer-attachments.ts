/** Shared paste, drag-and-drop, and hidden file-input attachment handlers. */
import { useCallback, useRef, useState } from 'react'
import type * as React from 'react'
import type { ContextReference } from '@helmx/protocol/browser'
import {
  dataTransferHasSupportedComposerDrop,
  parseComposerDrop,
  type DroppedArtifactDescriptor,
} from './composer-drag-drop.js'

export interface UseComposerAttachmentsOptions {
  onFiles: (files: File[]) => void
  onDropReferences?: (references: ContextReference[]) => void
  onDropArtifacts?: (artifacts: DroppedArtifactDescriptor[]) => void
  onDropRejectedArtifact?: (count: number) => void
  disabled?: boolean
}

export type UseComposerAttachmentsResult = ReturnType<typeof useComposerAttachments>

// React bubbles drag events through portals, including dialogs opened by another composer.
function ownsDrag(event: React.DragEvent) {
  return event.currentTarget.contains(event.target as Node)
}

export function useComposerAttachments({
  onFiles, onDropReferences, onDropArtifacts, onDropRejectedArtifact, disabled = false,
}: UseComposerAttachmentsOptions) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [dragging, setDragging] = useState(false)

  const openFilePicker = useCallback(() => { if (!disabled) fileInputRef.current?.click() }, [disabled])
  const onPaste = useCallback((e: React.ClipboardEvent) => {
    if (disabled) return
    const files = Array.from(e.clipboardData?.files ?? [])
    if (files.length > 0) { e.preventDefault(); onFiles(files) }
  }, [disabled, onFiles])
  const onDragEnter = useCallback((e: React.DragEvent) => {
    if (disabled || !ownsDrag(e) || !dataTransferHasSupportedComposerDrop(e.dataTransfer)) return
    e.preventDefault(); dragDepthRef.current += 1; setDragging(true)
  }, [disabled])
  const onDragOver = useCallback((e: React.DragEvent) => {
    if (disabled || !ownsDrag(e) || !dataTransferHasSupportedComposerDrop(e.dataTransfer)) return
    e.preventDefault()
    try { e.dataTransfer.dropEffect = 'copy' } catch { /* synthetic events may lack mutable dropEffect */ }
  }, [disabled])
  const onDragLeave = useCallback((e: React.DragEvent) => {
    if (dragDepthRef.current === 0 || !ownsDrag(e)) return
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setDragging(false)
  }, [])
  const onDrop = useCallback((e: React.DragEvent) => {
    if (!ownsDrag(e)) return
    const supported = dataTransferHasSupportedComposerDrop(e.dataTransfer)
    dragDepthRef.current = 0; setDragging(false)
    if (disabled || !supported) return
    e.preventDefault()
    const parsed = parseComposerDrop(e.dataTransfer)
    if (parsed.files.length > 0) onFiles(parsed.files)
    if (parsed.references.length > 0) onDropReferences?.(parsed.references)
    if (parsed.artifacts.length > 0) onDropArtifacts?.(parsed.artifacts)
    if (parsed.rejectedArtifactCount > 0) onDropRejectedArtifact?.(parsed.rejectedArtifactCount)
  }, [disabled, onDropArtifacts, onDropReferences, onDropRejectedArtifact, onFiles])
  const onFileInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? [])
    e.target.value = ''
    if (!disabled && files.length > 0) onFiles(files)
  }, [disabled, onFiles])

  return { fileInputRef, dragging, openFilePicker, onPaste, onDragEnter, onDragOver, onDragLeave, onDrop, onFileInputChange }
}
