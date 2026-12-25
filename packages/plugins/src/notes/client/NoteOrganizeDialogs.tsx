/**
 * Compact `<ModalDialog size="sm">` and `<ConfirmDialog danger>` organization dialogs
 * for `builtin:notes`. Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Button, Callout, Checkbox, ConfirmDialog, Field, HelmxIcon, Input, ModalDialog, SearchBox, Stack, resolveLocalizedText, useIsomorphicLayoutEffect,
} from '@helmx/ui'
import type { HelmxLocale, LocalizedText } from '@helmx/protocol/browser'
import { NOTES_COPY, NOTES_EDITOR_COPY, notesActionFailed, notesConfirmDeleteFolderBody, notesFolderKeptAfterMoveFailed } from './copy.ts'
import {
  getParentFolder, isAlreadyExistsError, normalizeFolderParam, validateClientFolderPath,
  type ClientFolderValidationError, type CreateFolderResult,
} from './models.ts'
import { validateClientNoteTitle, type NoteTitleValidationError } from './note-title.ts'

export type FolderDialogMode =
  | { kind: 'create'; parentFolder: string }
  | { kind: 'rename'; folderPath: string }

interface OrganizeDialogProps {
  locale: HelmxLocale
  inline?: boolean
  onClose: () => void
}

export interface FolderNameDialogProps extends OrganizeDialogProps {
  mode: FolderDialogMode | null
  onCreateFolder: (folderPath: string) => Promise<unknown>
  onRenameFolder: (oldPath: string, newPath: string) => Promise<unknown>
}

export interface RenameNoteDialogProps extends OrganizeDialogProps {
  target: { path: string; title: string } | null
  onRenameNote: (path: string, title: string) => Promise<unknown>
}

export interface MoveNoteDialogProps extends OrganizeDialogProps {
  target: { path: string; title: string } | null
  folders: readonly string[]
  onCreateFolder: (folderPath: string) => Promise<CreateFolderResult>
  onMoveNote: (path: string, destFolder: string) => Promise<unknown>
  onDetachedFailure?: (message: string, createdFolder?: string) => void
}

export interface PendingDeleteFolder {
  path: string
  noteCount: number
  otherFileCount: number
}

export interface DeleteFolderDialogProps extends OrganizeDialogProps {
  target: PendingDeleteFolder | null
  pending: boolean
  onConfirm: (path: string, options: { recursive: boolean; deleteOrphanAssets: boolean }) => void
}

const FOLDER_ERR_COPY: Record<ClientFolderValidationError, (typeof NOTES_COPY)[keyof typeof NOTES_COPY]> = {
  empty: NOTES_COPY.folderNamePlaceholder,
  illegal_chars: NOTES_COPY.folderIllegalCharsError,
  reserved_dot: NOTES_COPY.folderReservedDotError,
  reserved_name: NOTES_COPY.folderReservedNameError,
  too_long: NOTES_COPY.folderTooLongError,
}

const TITLE_ERR_COPY: Record<NoteTitleValidationError, (typeof NOTES_EDITOR_COPY)[keyof typeof NOTES_EDITOR_COPY]> = {
  empty: NOTES_EDITOR_COPY.titlePlaceholder,
  illegal_chars: NOTES_EDITOR_COPY.titleIllegalCharsError,
  reserved_dot: NOTES_EDITOR_COPY.titleReservedDotError,
  too_long: NOTES_EDITOR_COPY.titleTooLongError,
}

export function FolderNameDialog(props: FolderNameDialogProps): ReactNode {
  return <NameDialog {...props} />
}

export function RenameNoteDialog(props: RenameNoteDialogProps): ReactNode {
  return <NameDialog {...props} />
}

function NameDialog(props: FolderNameDialogProps | RenameNoteDialogProps) {
  const { locale, inline, onClose } = props
  const note = 'target' in props
  const target = note ? props.target : props.mode
  const parent = !note && props.mode?.kind === 'create' ? props.mode.parentFolder : ''
  const prefix = parent ? `${parent}/` : undefined
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string>()
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const t = (entry: LocalizedText) => resolveLocalizedText(entry, locale)

  useEffect(() => {
    if (!target) return
    setDraft('title' in target ? target.title : target.kind === 'rename' ? target.folderPath : '')
    setError(undefined)
    setSubmitting(false)
    const timer = setTimeout(() => {
      inputRef.current?.focus()
      if (note) inputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [target, note])

  const submit = async () => {
    if (submitting) return
    let save: () => Promise<unknown>
    if (note) {
      const target = props.target
      if (!target) return
      const title = draft.replace(/[\r\n]+/g, ' ').trim()
      const validation = validateClientNoteTitle(title)
      if (validation) return setError(t(TITLE_ERR_COPY[validation]))
      if (title === target.title) return onClose()
      save = () => props.onRenameNote(target.path, title)
    } else {
      const target = props.mode
      if (!target) return
      const cleaned = normalizeFolderParam(draft)
      const path = prefix && cleaned ? prefix + cleaned : cleaned
      const validation = validateClientFolderPath(path)
      if (validation) return setError(t(FOLDER_ERR_COPY[validation]))
      if (target.kind === 'rename') {
        if (path === target.folderPath) return onClose()
        if (path.startsWith(`${target.folderPath}/`)) return setError(t(NOTES_COPY.folderDescendantCycleError))
        save = () => props.onRenameFolder(target.folderPath, path)
      } else save = () => props.onCreateFolder(path)
    }
    setSubmitting(true)
    setError(undefined)
    try {
      await save()
      onClose()
    } catch (err) {
      const duplicate = note ? NOTES_EDITOR_COPY.titleAlreadyExistsError : NOTES_COPY.folderAlreadyExistsError
      setError(isAlreadyExistsError(err) ? t(duplicate) : notesActionFailed(err, locale))
    } finally {
      setSubmitting(false)
    }
  }

  const label = note ? NOTES_EDITOR_COPY.titleLabel : prefix ? NOTES_COPY.folderNameLabel : NOTES_COPY.folderPathLabel
  const placeholder = note ? NOTES_EDITOR_COPY.titlePlaceholder : prefix ? NOTES_COPY.folderNamePlaceholder : NOTES_COPY.folderPathPlaceholder
  return (
    <ModalDialog
      open={target !== null} onClose={onClose} closeDisabled={submitting} size="sm" inline={inline} icon={note ? 'edit-3' : 'folder'}
      title={t(note ? NOTES_COPY.renameNoteTitle : props.mode?.kind === 'rename' ? NOTES_COPY.renameFolderTitle : NOTES_COPY.createFolderTitle)}
      description={note ? props.target?.path : undefined}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={submitting} onClick={onClose}>{t(NOTES_COPY.cancel)}</Button>
          <Button variant="primary" size="md" pending={submitting} disabled={submitting || draft.trim() === ''} onClick={() => void submit()}>
            {t(note || props.mode?.kind === 'rename' ? NOTES_COPY.confirmRename : NOTES_COPY.create)}
          </Button>
        </>
      }
    >
      <form onSubmit={(ev) => { ev.preventDefault(); void submit() }}>
        <Field label={t(label)} error={error} required>
          <Input
            ref={inputRef} size="md" mono={!note} prefix={prefix} value={draft} disabled={submitting} placeholder={t(placeholder)}
            onChange={(ev) => { setDraft(ev.target.value); if (error !== undefined) setError(undefined) }}
          />
        </Field>
      </form>
    </ModalDialog>
  )
}

export function MoveNoteDialog({
  target, folders, locale, inline, onClose, onCreateFolder, onMoveNote, onDetachedFailure,
}: MoveNoteDialogProps): ReactNode {
  const currentFolder = target !== null ? getParentFolder(target.path) : ''
  const [search, setSearch] = useState('')
  const [selectedFolder, setSelectedFolder] = useState('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderDraft, setNewFolderDraft] = useState('')
  const [keptFolders, setKeptFolders] = useState<string[]>([])
  const [error, setError] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  const currentTarget = useRef<typeof target>(null)
  useIsomorphicLayoutEffect(() => {
    currentTarget.current = target
    return () => { currentTarget.current = null }
  }, [target])
  useEffect(() => {
    if (target === null) return
    setSearch(''); setSelectedFolder(getParentFolder(target.path))
    setCreatingFolder(false); setNewFolderDraft(''); setKeptFolders([]); setError(undefined); setSubmitting(false)
  }, [target])

  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)
  const sortedFolders = useMemo(() => [...new Set([...folders, ...keptFolders].filter((f) => f !== ''))].sort((a, b) => a.localeCompare(b)), [folders, keptFolders])
  const normalizedQuery = search.trim().toLowerCase()
  const filteredFolders = useMemo(
    () => (normalizedQuery === '' ? sortedFolders : sortedFolders.filter((f) => f.toLowerCase().includes(normalizedQuery))),
    [sortedFolders, normalizedQuery],
  )
  const showRootOption = normalizedQuery === '' || t(NOTES_COPY.vaultRootFolder).toLowerCase().includes(normalizedQuery)

  const handleConfirmMove = async (): Promise<void> => {
    if (target === null || submitting) return
    let destFolder = selectedFolder
    if (creatingFolder) {
      const cleaned = normalizeFolderParam(newFolderDraft)
      const validation = validateClientFolderPath(cleaned)
      if (validation !== null) { setError(t(FOLDER_ERR_COPY[validation])); return }
      destFolder = cleaned
    }
    if (destFolder === currentFolder) { onClose(); return }
    setSubmitting(true)
    setError(undefined)
    let createdFolder: string | undefined
    try {
      if (creatingFolder && !sortedFolders.includes(destFolder)) {
        try {
          const result = await onCreateFolder(destFolder)
          createdFolder = result?.path || destFolder
          destFolder = createdFolder
        } catch (err) { if (!isAlreadyExistsError(err)) throw err }
      }
      await onMoveNote(target.path, destFolder)
      onClose()
    } catch (err) {
      const message = isAlreadyExistsError(err)
        ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, locale)
        : notesActionFailed(err, locale)
      if (currentTarget.current !== target) {
        onDetachedFailure?.(message, createdFolder)
        return
      }
      if (createdFolder !== undefined) {
        const folder = createdFolder
        setKeptFolders((current) => [...current, folder])
        setSelectedFolder(folder)
        setCreatingFolder(false)
      }
      setError(message)
    } finally {
      if (currentTarget.current === target) setSubmitting(false)
    }
  }

  const renderFolderOption = (folderPath: string, label: string, mono: boolean): ReactNode => {
    const isSelected = !creatingFolder && selectedFolder === folderPath
    return (
      <button
        key={folderPath || '__root__'} type="button" role="option" aria-selected={isSelected}
        className={`notes-move-folder-option flex-row min-w-0${isSelected ? ' is-selected' : ''}`}
        onClick={() => { setCreatingFolder(false); setSelectedFolder(folderPath); setError(undefined) }}
      >
        <HelmxIcon name="folder" size={13} />
        <span className={`flex-1 truncate${mono ? ' mono' : ''}`}>{label}</span>
        {currentFolder === folderPath ? <span className="notes-move-current-tag text-muted">{t(NOTES_COPY.currentFolderBadge)}</span> : null}
      </button>
    )
  }

  return (
    <ModalDialog
      open={target !== null} onClose={onClose} closeDisabled={submitting} size="sm" inline={inline} icon="folder"
      title={t(NOTES_COPY.moveNoteTitle)} description={target?.title}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={submitting} onClick={onClose}>{t(NOTES_COPY.cancel)}</Button>
          <Button
            variant="primary" size="md" pending={submitting}
            disabled={submitting || (creatingFolder ? newFolderDraft.trim() === '' : selectedFolder === currentFolder)}
            onClick={() => void handleConfirmMove()}
          >
            {t(NOTES_COPY.move)}
          </Button>
        </>
      }
    >
      <Stack gap="sm">
        {keptFolders.map((folder) => (
          <Callout key={folder} tone="warn"><span role="status">{notesFolderKeptAfterMoveFailed(folder, locale)}</span></Callout>
        ))}
        <SearchBox
          surface="subtle" size="sm" value={search} onChange={setSearch}
          placeholder={t(NOTES_COPY.searchFoldersPlaceholder)} ariaLabel={t(NOTES_COPY.searchFoldersPlaceholder)}
        />
        <div className="notes-move-folder-list flex-col" role="listbox" aria-label={t(NOTES_COPY.folderPathLabel)}>
          {showRootOption ? renderFolderOption('', t(NOTES_COPY.vaultRootFolder), false) : null}
          {filteredFolders.map((folderPath) => renderFolderOption(folderPath, folderPath, true))}
          {!showRootOption && filteredFolders.length === 0 ? (
            <div className="notes-move-folder-empty text-muted">{t(NOTES_COPY.noMatchingFolders)}</div>
          ) : null}
        </div>
        {creatingFolder ? (
          <Field label={t(NOTES_COPY.newFolder)} error={error}>
            <Input
              size="sm" mono value={newFolderDraft} disabled={submitting} placeholder={t(NOTES_COPY.folderPathPlaceholder)}
              onChange={(ev) => { setNewFolderDraft(ev.target.value); if (error !== undefined) setError(undefined) }}
              onKeyDown={(ev) => { if (ev.key === 'Enter') { ev.preventDefault(); void handleConfirmMove() } }}
            />
          </Field>
        ) : (
          <>
            <Button
              variant="inline" size="sm" icon="plus"
              onClick={() => { setCreatingFolder(true); setNewFolderDraft(search.trim()); setError(undefined) }}
            >
              {t(NOTES_COPY.newFolder)}
            </Button>
            {error !== undefined ? <div className="notes-move-error text-err" role="alert">{error}</div> : null}
          </>
        )}
      </Stack>
    </ModalDialog>
  )
}

export function DeleteFolderDialog({
  target, locale, inline, pending, onClose, onConfirm,
}: DeleteFolderDialogProps): ReactNode {
  const [deleteOrphanAssets, setDeleteOrphanAssets] = useState(true)
  useEffect(() => { if (target !== null) setDeleteOrphanAssets(target.noteCount > 0) }, [target])
  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(open) => { if (!open && !pending) onClose() }}
      title={t(NOTES_COPY.confirmDeleteFolderTitle)}
      description={target !== null ? notesConfirmDeleteFolderBody(target.path, target.noteCount, target.otherFileCount, locale) : ''}
      confirmText={t(NOTES_COPY.delete)} cancelText={t(NOTES_COPY.cancel)} danger pending={pending} inline={inline}
      onConfirm={() => {
        if (target !== null) onConfirm(target.path, { recursive: true, deleteOrphanAssets: target.noteCount > 0 && deleteOrphanAssets })
      }}
      onCancel={onClose}
    >
      {target !== null && target.noteCount > 0 ? (
        <div className="notes-delete-assets-box flex-col gap-2">
          <Checkbox
            checked={deleteOrphanAssets} onChange={setDeleteOrphanAssets} disabled={pending}
            label={t(NOTES_COPY.deleteFolderOrphanAssetsLabel)}
          />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
