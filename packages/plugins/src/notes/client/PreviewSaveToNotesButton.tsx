/**
 * Preview toolbar action (`PREVIEW_TOOLBAR_SLOT`) contributed by `builtin:notes`.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { LocalizedText, PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import {
  Button, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRoot,
  DropdownMenuTrigger, HelmxIcon,
} from '@helmx/ui'
import { usePluginContext } from '@helmx/plugin-client'

import { useNoteCreation, type CreatedNote } from './use-note-creation.ts'
import type { NotesVaultInfo } from './models.ts'

export interface ImportedNoteSummary extends CreatedNote {}
type OnlineVaultChoice = Pick<NotesVaultInfo, 'id' | 'label' | 'isDefault' | 'nodeId'>

export interface PreviewSaveToNotesButtonProps extends PreviewToolbarSlotProps {
  onImported?: (result: ImportedNoteSummary) => void
}

const PREVIEW_SAVE_COPY = {
  saveToNotes: { en: 'Save to Notes', 'zh-CN': '转为笔记' },
  saving: { en: 'Saving…', 'zh-CN': '转存中…' },
  openNote: { en: 'Open note', 'zh-CN': '打开笔记' },
  chooseVault: { en: 'Save to Vault', 'zh-CN': '存入笔记库' },
  defaultVaultLabel: { en: 'Default Vault', 'zh-CN': '默认笔记库' },
  defaultVaultDesc: { en: 'Save to inbox', 'zh-CN': '存入收件箱' },
  success: { en: 'Saved to Notes: ', 'zh-CN': '已转为笔记：' },
  fallback: { en: 'Saved to Notes.', 'zh-CN': '已转为笔记。' },
  failedPrefix: { en: 'Failed to save to Notes: ', 'zh-CN': '转为笔记失败：' },
} as const satisfies Record<string, LocalizedText>

function parseOnlineVaults(raw: unknown): OnlineVaultChoice[] {
  const list = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>).vaults : null
  if (!Array.isArray(list)) return []
  const out: OnlineVaultChoice[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || rec.id.trim() === '' || rec.online === false) continue
    out.push({
      id: rec.id,
      label: typeof rec.label === 'string' && rec.label.trim() !== '' ? rec.label.trim() : rec.id,
      isDefault: rec.isDefault === true || rec.id === 'default',
      nodeId: typeof rec.nodeId === 'string' && rec.nodeId.trim() !== '' ? rec.nodeId : 'local',
    })
  }
  return out
}

const buildSourceKey = (source: PreviewToolbarSlotProps['source']): string =>
  source.kind === 'artifact'
    ? `artifact:${source.conversationId ?? ''}:${source.artifactId}`
    : `file:${source.conversationId}:${source.resolvedPath ?? source.path}:${source.nodeId ?? ''}`

export function PreviewSaveToNotesButton({
  source, markdown, loaded, textExceeded, onImported, onFeedback,
}: PreviewSaveToNotesButtonProps): ReactNode {
  const ctx = usePluginContext()
  const { t, pending, run, mounted } = useNoteCreation(PREVIEW_SAVE_COPY)
  const [saved, setSaved] = useState<ImportedNoteSummary | null>(null)
  const [vaults, setVaults] = useState<OnlineVaultChoice[]>([])

  const canImport = markdown && loaded && textExceeded !== true && (source.kind === 'workspace-file' || source.conversationId !== undefined)
  const sourceKey = buildSourceKey(source)

  useEffect(() => { setSaved(null) }, [sourceKey])
  useEffect(() => {
    if (!canImport) return
    let cancelled = false
    void ctx.callAction('vaults', {}).then((raw) => { if (!cancelled && mounted.current) setVaults(parseOnlineVaults(raw)) }).catch(() => {})
    return () => { cancelled = true }
  }, [canImport, ctx, mounted])

  if (!canImport) return null
  const feedback = (message: string, level: 'success' | 'error') => {
    if (mounted.current && onFeedback) onFeedback(message, level)
    else ctx.notify(message, level)
  }
  const runImport = (vaultId?: string) => run(() => {
    const payload: Record<string, unknown> = source.kind === 'artifact'
      ? { artifactId: source.artifactId, conversationId: source.conversationId }
      : { sourcePath: source.resolvedPath ?? source.path, conversationId: source.conversationId, ...(source.nodeId !== undefined ? { nodeId: source.nodeId } : {}) }
    if (vaultId && vaultId !== 'default') payload.vault = vaultId
    return ctx.callAction('import', payload, source.conversationId !== undefined ? { conversationId: source.conversationId } : {})
  }, (result, message) => {
    if (mounted.current) setSaved(result)
    feedback(message, 'success')
    onImported?.(result)
  }, message => feedback(message, 'error'))

  if (saved?.target) {
    const openLabel = t(PREVIEW_SAVE_COPY.openNote)
    return (
      <Button
        variant="secondary" size="sm" icon={<HelmxIcon name="check" size={12} />}
        data-notes-preview-open="true" title={openLabel} aria-label={openLabel}
        onClick={() => ctx.openScreen(saved.target!)}
      >
        <span className="pane-action-label">{openLabel}</span>
      </Button>
    )
  }

  const label = pending ? t(PREVIEW_SAVE_COPY.saving) : t(PREVIEW_SAVE_COPY.saveToNotes)
  const triggerBtn = (onClick?: () => void): ReactNode => (
    <Button
      variant="secondary" size="sm" pending={pending} icon={<HelmxIcon name="notebook-pen" size={12} />}
      data-notes-preview-save="true" title={label} aria-label={label} onClick={onClick}
    >
      <span className="pane-action-label">{label}</span>
    </Button>
  )

  if (vaults.length > 1) {
    return (
      <DropdownMenuRoot>
        <DropdownMenuTrigger asChild>{triggerBtn()}</DropdownMenuTrigger>
        <DropdownMenuContent align="end" portalled>
          <DropdownMenuLabel>{t(PREVIEW_SAVE_COPY.chooseVault)}</DropdownMenuLabel>
          {vaults.map((vault) => (
            <DropdownMenuItem
              key={vault.id} icon={vault.isDefault ? 'book-open' : 'folder'} disabled={pending}
              description={vault.isDefault ? t(PREVIEW_SAVE_COPY.defaultVaultDesc) : vault.nodeId !== 'local' ? vault.nodeId : undefined}
              onSelect={() => void runImport(vault.id)}
            >
              {vault.isDefault ? t(PREVIEW_SAVE_COPY.defaultVaultLabel) : vault.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenuRoot>
    )
  }
  return triggerBtn(() => void runImport())
}
