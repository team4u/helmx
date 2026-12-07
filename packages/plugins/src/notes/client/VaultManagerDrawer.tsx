/**
 * Right-side `<DetailDrawer>` (`520~560px`) for linking external local or remote
 * folder vaults (`mode="link"`) and managing mounted vaults (`mode="manage"`):
 * - Link mode: `32px` (`md`) Radix `<Select>` node picker (Local + registered remote
 *   nodes via `useHostNodes()`) bound to `<DirectoryInput mode="directory" nodeId={...} size="md" />`
 *   plus optional display name `<Input size="md">`, `Cmd/Ctrl+Enter` submit;
 * - Manage mode: lists Default Vault + external vaults with mono `<nodeId> · <path>`
 *   display, honest `Offline` / missing-folder badges, inline rename, and
 *   `<ConfirmDialog danger>` unlink (never deleting files on disk).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Badge,
  Button,
  Callout,
  ConfirmDialog,
  DetailDrawer,
  Field,
  IconButton,
  Input,
  List,
  ListRow,
  Select,
  Stack,
  Switch,
  type SelectOption,
} from '@helmx/ui'
import { DirectoryInput, useHostNodes, usePluginTranslator } from '@helmx/plugin-client'
import type { HelmxLocale } from '@helmx/protocol/browser'
import { formatVaultMetaPath, type NotesVaultInfo } from './models.ts'
import {
  NOTES_COPY,
  notesActionFailed,
  notesVaultUnlinkConfirmBody,
} from './copy.ts'

export type VaultDrawerMode = 'link' | 'manage' | null

export interface VaultManagerDrawerProps {
  mode: VaultDrawerMode
  locale: HelmxLocale
  vaults: readonly NotesVaultInfo[]
  activeVaultId: string
  inline?: boolean
  onClose: () => void
  onSwitchMode: (mode: Exclude<VaultDrawerMode, null>) => void
  onSelectVault: (vaultId: string) => void
  onAddVault: (input: {
    nodeId?: string
    path: string
    label?: string
    autoCommit?: boolean
  }) => Promise<NotesVaultInfo>
  onRenameVault: (id: string, label: string) => Promise<NotesVaultInfo>
  onToggleAutoCommit?: (id: string, autoCommit: boolean) => Promise<NotesVaultInfo>
  onRemoveVault: (id: string) => Promise<void>
}

export function VaultManagerDrawer({
  mode,
  locale,
  vaults,
  activeVaultId,
  inline,
  onClose,
  onSwitchMode,
  onSelectVault,
  onAddVault,
  onRenameVault,
  onToggleAutoCommit,
  onRemoveVault,
}: VaultManagerDrawerProps): ReactNode {
  const t = usePluginTranslator()
  const hostNodes = useHostNodes()
  const [selectedNodeId, setSelectedNodeId] = useState('local')
  const [pathDraft, setPathDraft] = useState('')
  const [labelDraft, setLabelDraft] = useState('')
  const [autoCommitDraft, setAutoCommitDraft] = useState(false)
  const [submittingLink, setSubmittingLink] = useState(false)
  const [linkError, setLinkError] = useState<string | undefined>(undefined)

  const nodeOptions = useMemo<SelectOption<string>[]>(() => {
    const out: SelectOption<string>[] = [
      {
        value: 'local',
        label: t(NOTES_COPY.linkVaultNodeLocal),
        icon: 'folder',
      },
    ]
    const seen = new Set<string>(['local'])
    if (Array.isArray(hostNodes)) {
      for (const node of hostNodes) {
        if (node.id === 'local' || seen.has(node.id)) continue
        seen.add(node.id)
        const baseLabel =
          typeof node.hostname === 'string' && node.hostname.trim() !== '' && node.hostname.trim() !== node.id
            ? `${node.id} (${node.hostname.trim()})`
            : node.id
        out.push({
          value: node.id,
          label: node.online ? baseLabel : `${baseLabel} · ${t(NOTES_COPY.linkVaultNodeOfflineTag)}`,
          icon: 'server',
          ...(node.online ? {} : { meta: t(NOTES_COPY.linkVaultNodeOfflineTag) }),
        })
      }
    }
    return out
  }, [hostNodes, t])

  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [renamingBusy, setRenamingBusy] = useState(false)
  const [togglingAutoCommitIds, setTogglingAutoCommitIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [manageError, setManageError] = useState<string | undefined>(undefined)

  const [pendingUnlink, setPendingUnlink] = useState<NotesVaultInfo | null>(null)
  const [unlinkingBusy, setUnlinkingBusy] = useState(false)

  useEffect(() => {
    if (mode === 'link') {
      setSelectedNodeId('local')
      setPathDraft('')
      setLabelDraft('')
      setAutoCommitDraft(false)
      setLinkError(undefined)
    } else if (mode === 'manage') {
      setRenamingId(null)
      setRenameDraft('')
      setManageError(undefined)
      setPendingUnlink(null)
    }
  }, [mode])

  const submitLink = async (): Promise<void> => {
    const trimmedPath = pathDraft.trim()
    if (trimmedPath === '' || submittingLink) return
    setSubmittingLink(true)
    setLinkError(undefined)
    try {
      const trimmedLabel = labelDraft.trim()
      await onAddVault({
        ...(selectedNodeId !== 'local' ? { nodeId: selectedNodeId } : {}),
        path: trimmedPath,
        ...(trimmedLabel !== '' ? { label: trimmedLabel } : {}),
        ...(autoCommitDraft ? { autoCommit: true } : {}),
      })
      onClose()
    } catch (err) {
      setLinkError(notesActionFailed(err, locale))
    } finally {
      setSubmittingLink(false)
    }
  }

  const handleLinkKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      void submitLink()
    }
  }

  const startRename = (vault: NotesVaultInfo): void => {
    setRenamingId(vault.id)
    setRenameDraft(vault.label)
    setManageError(undefined)
  }

  const cancelRename = (): void => {
    setRenamingId(null)
    setRenameDraft('')
  }

  const submitRename = async (vaultId: string): Promise<void> => {
    const trimmed = renameDraft.trim()
    if (trimmed === '' || renamingBusy) return
    setRenamingBusy(true)
    setManageError(undefined)
    try {
      await onRenameVault(vaultId, trimmed)
      setRenamingId(null)
      setRenameDraft('')
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
    } finally {
      setRenamingBusy(false)
    }
  }

  const handleToggleAutoCommit = async (vaultId: string, nextAutoCommit: boolean): Promise<void> => {
    if (onToggleAutoCommit === undefined || togglingAutoCommitIds.has(vaultId)) return
    setTogglingAutoCommitIds((prev) => {
      const next = new Set(prev)
      next.add(vaultId)
      return next
    })
    setManageError(undefined)
    try {
      await onToggleAutoCommit(vaultId, nextAutoCommit)
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
    } finally {
      setTogglingAutoCommitIds((prev) => {
        const next = new Set(prev)
        next.delete(vaultId)
        return next
      })
    }
  }

  const confirmUnlink = async (): Promise<void> => {
    if (pendingUnlink === null || unlinkingBusy) return
    const target = pendingUnlink
    setUnlinkingBusy(true)
    setManageError(undefined)
    try {
      await onRemoveVault(target.id)
      setPendingUnlink(null)
    } catch (err) {
      setManageError(notesActionFailed(err, locale))
      setPendingUnlink(null)
    } finally {
      setUnlinkingBusy(false)
    }
  }

  if (mode === 'link') {
    return (
      <DetailDrawer
        open
        onClose={onClose}
        inline={inline}
        title={t(NOTES_COPY.linkVaultDrawerTitle)}
        initialFocus="first-field"
        footer={
          <>
            <div className="flex-1" />
            <Button variant="ghost" size="sm" onClick={onClose} disabled={submittingLink}>
              {t(NOTES_COPY.cancel)}
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon="plus"
              pending={submittingLink}
              disabled={submittingLink || pathDraft.trim() === ''}
              onClick={() => void submitLink()}
            >
              {t(NOTES_COPY.linkVaultSubmit)}
            </Button>
          </>
        }
      >
        <Stack gap="md" onKeyDown={handleLinkKeyDown}>
          {linkError !== undefined ? (
            <Callout tone="err">
              <div className="break-word">{linkError}</div>
            </Callout>
          ) : null}

          <Field label={t(NOTES_COPY.linkVaultNodeLabel)}>
            <Select
              size="md"
              value={selectedNodeId}
              options={nodeOptions}
              aria-label={t(NOTES_COPY.linkVaultNodeLabel)}
              inline={inline}
              disabled={submittingLink}
              onChange={(event) => {
                const nextNodeId = event.target.value || 'local'
                if (nextNodeId !== selectedNodeId) {
                  setSelectedNodeId(nextNodeId)
                  setPathDraft('')
                  setLinkError(undefined)
                }
              }}
            />
          </Field>

          <Field
            label={t(NOTES_COPY.linkVaultPathLabel)}
            hint={t(NOTES_COPY.linkVaultPathHint)}
            required
          >
            <DirectoryInput
              mode="directory"
              nodeId={selectedNodeId}
              resetKey={selectedNodeId}
              size="md"
              value={pathDraft}
              onChange={setPathDraft}
              placeholder={t(NOTES_COPY.linkVaultPathPlaceholder)}
              inline={inline}
              disabled={submittingLink}
              locale={locale}
            />
          </Field>

          <Field label={t(NOTES_COPY.linkVaultNameLabel)}>
            <Input
              size="md"
              value={labelDraft}
              onChange={(event) => setLabelDraft(event.target.value)}
              placeholder={t(NOTES_COPY.linkVaultNamePlaceholder)}
              disabled={submittingLink}
              maxLength={80}
            />
          </Field>

          <Field
            label={t(NOTES_COPY.vaultAutoCommitLabel)}
            hint={t(NOTES_COPY.vaultAutoCommitHint)}
            htmlFor={false}
          >
            <Switch
              checked={autoCommitDraft}
              onChange={setAutoCommitDraft}
              disabled={submittingLink}
              aria-label={t(NOTES_COPY.vaultAutoCommitLabel)}
            />
          </Field>
        </Stack>
      </DetailDrawer>
    )
  }

  return (
    <DetailDrawer
      open={mode === 'manage'}
      onClose={onClose}
      inline={inline}
      title={t(NOTES_COPY.manageVaultsDrawerTitle)}
      footer={
        <>
          <div className="flex-1" />
          <Button variant="secondary" size="sm" onClick={onClose}>
            {t(NOTES_COPY.done)}
          </Button>
          <Button
            variant="primary"
            size="sm"
            icon="plus"
            onClick={() => onSwitchMode('link')}
          >
            {t(NOTES_COPY.manageVaultsAddButton)}
          </Button>
        </>
      }
      aux={
        <ConfirmDialog
          open={pendingUnlink !== null}
          onOpenChange={(open) => {
            if (!open && !unlinkingBusy) setPendingUnlink(null)
          }}
          title={t(NOTES_COPY.vaultUnlinkConfirmTitle)}
          description={
            pendingUnlink !== null
              ? notesVaultUnlinkConfirmBody(pendingUnlink.label, pendingUnlink.path, locale)
              : ''
          }
          confirmText={t(NOTES_COPY.vaultUnlinkConfirmButton)}
          cancelText={t(NOTES_COPY.cancel)}
          danger
          pending={unlinkingBusy}
          inline={inline}
          onConfirm={() => void confirmUnlink()}
          onCancel={() => setPendingUnlink(null)}
        />
      }
    >
      <Stack gap="md">
        {manageError !== undefined ? (
          <Callout tone="err">
            <div className="break-word">{manageError}</div>
          </Callout>
        ) : null}

        <List>
          {vaults.map((vault) => {
            const displayLabel = vault.isDefault
              ? t(NOTES_COPY.defaultVaultLabel)
              : vault.label
            const isActive = vault.id === activeVaultId
            const isRenaming = renamingId === vault.id

            return (
              <ListRow
                key={vault.id}
                title={
                  isRenaming ? (
                    <div className="notes-vault-rename-row">
                      <Input
                        size="sm"
                        value={renameDraft}
                        onChange={(event) => setRenameDraft(event.target.value)}
                        placeholder={t(NOTES_COPY.vaultRenamePlaceholder)}
                        aria-label={t(NOTES_COPY.vaultRenamePlaceholder)}
                        disabled={renamingBusy}
                        maxLength={80}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            void submitRename(vault.id)
                          } else if (event.key === 'Escape') {
                            event.preventDefault()
                            cancelRename()
                          }
                        }}
                      />
                      <Button
                        variant="primary"
                        size="xs"
                        pending={renamingBusy}
                        disabled={renamingBusy || renameDraft.trim() === ''}
                        onClick={() => void submitRename(vault.id)}
                      >
                        {t(NOTES_COPY.save)}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={renamingBusy}
                        onClick={cancelRename}
                      >
                        {t(NOTES_COPY.cancel)}
                      </Button>
                    </div>
                  ) : (
                    <span className="notes-vault-row-title">
                      <span>{displayLabel}</span>
                      {vault.isDefault ? (
                        <Badge tone="neutral">{t(NOTES_COPY.vaultBadgeDefault)}</Badge>
                      ) : null}
                      {vault.online === false ? (
                        <Badge tone="warn">{t(NOTES_COPY.vaultBadgeOffline)}</Badge>
                      ) : !vault.exists ? (
                        <Badge tone="warn">{t(NOTES_COPY.vaultBadgeMissing)}</Badge>
                      ) : null}
                    </span>
                  )
                }
                meta={(() => {
                  const metaPath = formatVaultMetaPath(vault)
                  const showAutoCommitControl =
                    !vault.isDefault && !isRenaming && onToggleAutoCommit !== undefined
                  if (metaPath === undefined && !showAutoCommitControl) return undefined
                  const toggling = togglingAutoCommitIds.has(vault.id)
                  return (
                    <div className="notes-vault-row-meta">
                      {metaPath !== undefined ? (
                        <span className="mono break-word">{metaPath}</span>
                      ) : null}
                      {showAutoCommitControl ? (
                        <div className="notes-vault-autocommit-row">
                          <Switch
                            checked={vault.autoCommit === true}
                            disabled={toggling}
                            onChange={(checked) => void handleToggleAutoCommit(vault.id, checked)}
                            label={t(NOTES_COPY.vaultAutoCommitLabel)}
                          />
                          <span className="notes-vault-autocommit-hint">
                            {t(NOTES_COPY.vaultAutoCommitHint)}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  )
                })()}
                trailing={
                  !isRenaming ? (
                    <div className="notes-vault-row-actions">
                      {!isActive ? (
                        <Button
                          variant="secondary"
                          size="xs"
                          onClick={() => {
                            onSelectVault(vault.id)
                            onClose()
                          }}
                        >
                          {t(NOTES_COPY.vaultOpenAction)}
                        </Button>
                      ) : null}
                      {!vault.isDefault ? (
                        <>
                          <IconButton
                            variant="ghost"
                            size="xs"
                            icon="edit"
                            label={t(NOTES_COPY.vaultRenameAction)}
                            onClick={() => startRename(vault)}
                          />
                          <IconButton
                            variant="ghost"
                            size="xs"
                            icon="trash-2"
                            label={t(NOTES_COPY.vaultUnlinkAction)}
                            onClick={() => setPendingUnlink(vault)}
                          />
                        </>
                      ) : null}
                    </div>
                  ) : null
                }
              />
            )
          })}
        </List>
      </Stack>
    </DetailDrawer>
  )
}
