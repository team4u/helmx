/**
 * Preview toolbar action (`PREVIEW_TOOLBAR_SLOT`) contributed by `builtin:notes`.
 *
 * - Shown only for loaded, non-truncated Markdown previews (and for artifacts, only
 *   when `conversationId` is present so `readArtifact` authorization can succeed).
 * - Single online vault: clicking saves immediately to the default Vault's inbox.
 * - Multiple online vaults: opens a lightweight `DropdownMenu` to pick the target
 *   Vault and save in one click (zero nested form modal).
 * - After saving, transitions to an `Open note` button targeting the new note.
 *
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { HelmxLocale, LocalizedText, PreviewToolbarSlotProps } from '@helmx/protocol/browser'
import {
  Button,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRoot,
  DropdownMenuTrigger,
  HelmxIcon,
  resolveLocalizedText,
} from '@helmx/ui'
import { usePluginContext, usePluginLocale } from '@helmx/plugin-client'

export interface ImportedNoteSummary {
  vault?: string
  path?: string
  title?: string
  target?: string
}

interface OnlineVaultChoice {
  id: string
  label: string
  isDefault: boolean
  nodeId: string
}

export interface PreviewSaveToNotesButtonProps extends PreviewToolbarSlotProps {
  /** Optional callback invoked after import succeeds (useful for tests). */
  onImported?: (result: ImportedNoteSummary) => void
}

const PREVIEW_SAVE_COPY = {
  saveToNotes: { en: 'Save to Notes', 'zh-CN': '转为笔记' },
  saving: { en: 'Saving…', 'zh-CN': '转存中…' },
  openNote: { en: 'Open note', 'zh-CN': '打开笔记' },
  chooseVault: { en: 'Save to Vault', 'zh-CN': '存入笔记库' },
  defaultVaultLabel: { en: 'Default Vault', 'zh-CN': '默认笔记库' },
  defaultVaultDesc: { en: 'Save to inbox', 'zh-CN': '存入收件箱' },
  savedFallback: { en: 'Saved to Notes.', 'zh-CN': '已转为笔记。' },
  failedPrefix: { en: 'Failed to save to Notes: ', 'zh-CN': '转为笔记失败：' },
} as const satisfies Record<string, LocalizedText>

function parseImportedNote(raw: unknown): ImportedNoteSummary {
  if (typeof raw !== 'object' || raw === null) return {}
  const record = raw as Record<string, unknown>
  return {
    ...(typeof record.vault === 'string' ? { vault: record.vault } : {}),
    ...(typeof record.path === 'string' ? { path: record.path } : {}),
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    ...(typeof record.target === 'string' ? { target: record.target } : {}),
  }
}

function parseOnlineVaults(raw: unknown): OnlineVaultChoice[] {
  if (typeof raw !== 'object' || raw === null) return []
  const list = (raw as Record<string, unknown>).vaults
  if (!Array.isArray(list)) return []
  const out: OnlineVaultChoice[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== 'string' || rec.id.trim() === '') continue
    if (rec.online === false) continue
    out.push({
      id: rec.id,
      label: typeof rec.label === 'string' && rec.label.trim() !== '' ? rec.label.trim() : rec.id,
      isDefault: rec.isDefault === true || rec.id === 'default',
      nodeId: typeof rec.nodeId === 'string' && rec.nodeId.trim() !== '' ? rec.nodeId : 'local',
    })
  }
  return out
}

function formatSavedNotice(result: ImportedNoteSummary, locale: HelmxLocale): string {
  const title = result.title?.trim() ?? ''
  const notePath = result.path?.trim() ?? ''
  if (title !== '' && notePath !== '') {
    return locale === 'zh-CN'
      ? `已转为笔记：${title} (${notePath})`
      : `Saved to Notes: ${title} (${notePath})`
  }
  const label = title || notePath
  if (label === '') return resolveLocalizedText(PREVIEW_SAVE_COPY.savedFallback, locale)
  return locale === 'zh-CN' ? `已转为笔记：${label}` : `Saved to Notes: ${label}`
}

function buildSourceKey(source: PreviewToolbarSlotProps['source']): string {
  return source.kind === 'artifact'
    ? `artifact:${source.conversationId ?? ''}:${source.artifactId}`
    : `file:${source.conversationId}:${source.resolvedPath ?? source.path}:${source.nodeId ?? ''}`
}

export function PreviewSaveToNotesButton(props: PreviewSaveToNotesButtonProps): ReactNode {
  const { source, markdown, loaded, textExceeded, surface, onImported } = props
  const ctx = usePluginContext()
  const locale = usePluginLocale()
  const [pending, setPending] = useState(false)
  const [saved, setSaved] = useState<ImportedNoteSummary | null>(null)
  const [vaults, setVaults] = useState<OnlineVaultChoice[]>([])
  const inFlightRef = useRef(false)
  const mountedRef = useRef(true)

  const canImport =
    markdown &&
    loaded &&
    textExceeded !== true &&
    (source.kind === 'workspace-file' || source.conversationId !== undefined)

  const sourceKey = buildSourceKey(source)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setSaved(null)
  }, [sourceKey])

  useEffect(() => {
    if (!canImport) return
    let cancelled = false
    void ctx
      .callAction('vaults', {})
      .then((raw) => {
        if (cancelled || !mountedRef.current) return
        setVaults(parseOnlineVaults(raw))
      })
      .catch(() => {
        // Default single-vault fallback remains fully functional if vault listing fails.
      })
    return () => {
      cancelled = true
    }
  }, [canImport, ctx])

  if (!canImport) return null

  const t = (text: LocalizedText): string => resolveLocalizedText(text, locale)
  const buttonClassName = surface === 'modal' ? 'preview-toolbar-action-btn' : 'preview-surface-notes-btn'

  const runImport = async (vaultId?: string): Promise<void> => {
    if (inFlightRef.current) return
    inFlightRef.current = true
    if (mountedRef.current) setPending(true)
    try {
      const payload: Record<string, unknown> =
        source.kind === 'artifact'
          ? {
              artifactId: source.artifactId,
              conversationId: source.conversationId,
            }
          : {
              sourcePath: source.resolvedPath ?? source.path,
              conversationId: source.conversationId,
              ...(source.nodeId !== undefined ? { nodeId: source.nodeId } : {}),
            }
      if (vaultId !== undefined && vaultId !== '' && vaultId !== 'default') {
        payload.vault = vaultId
      }
      const raw = await ctx.callAction('import', payload, {
        ...(source.conversationId !== undefined ? { conversationId: source.conversationId } : {}),
      })
      const result = parseImportedNote(raw)
      if (mountedRef.current) setSaved(result)
      ctx.notify(formatSavedNotice(result, locale), 'info')
      onImported?.(result)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      ctx.notify(`${t(PREVIEW_SAVE_COPY.failedPrefix)}${detail}`, 'error')
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) setPending(false)
    }
  }

  if (saved?.target) {
    const openLabel = t(PREVIEW_SAVE_COPY.openNote)
    return (
      <Button
        variant="secondary"
        size="sm"
        icon={<HelmxIcon name="check" size={12} />}
        className={buttonClassName}
        data-notes-preview-open="true"
        title={openLabel}
        aria-label={openLabel}
        onClick={() => {
          ctx.openScreen(saved.target!)
        }}
      >
        <span className="pane-action-label">{openLabel}</span>
      </Button>
    )
  }

  const label = pending ? t(PREVIEW_SAVE_COPY.saving) : t(PREVIEW_SAVE_COPY.saveToNotes)

  if (vaults.length > 1) {
    return (
      <DropdownMenuRoot>
        <DropdownMenuTrigger asChild>
          <Button
            variant="secondary"
            size="sm"
            pending={pending}
            icon={<HelmxIcon name="notebook-pen" size={12} />}
            className={buttonClassName}
            data-notes-preview-save="true"
            title={label}
            aria-label={label}
          >
            <span className="pane-action-label">{label}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" portalled>
          <DropdownMenuLabel>{t(PREVIEW_SAVE_COPY.chooseVault)}</DropdownMenuLabel>
          {vaults.map((vault) => (
            <DropdownMenuItem
              key={vault.id}
              icon={vault.isDefault ? 'book-open' : 'folder'}
              description={
                vault.isDefault
                  ? t(PREVIEW_SAVE_COPY.defaultVaultDesc)
                  : vault.nodeId !== 'local'
                    ? vault.nodeId
                    : undefined
              }
              disabled={pending}
              onSelect={() => {
                void runImport(vault.id)
              }}
            >
              {vault.isDefault ? t(PREVIEW_SAVE_COPY.defaultVaultLabel) : vault.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenuRoot>
    )
  }

  return (
    <Button
      variant="secondary"
      size="sm"
      pending={pending}
      icon={<HelmxIcon name="notebook-pen" size={12} />}
      className={buttonClassName}
      data-notes-preview-save="true"
      title={label}
      aria-label={label}
      onClick={() => {
        void runImport()
      }}
    >
      <span className="pane-action-label">{label}</span>
    </Button>
  )
}
