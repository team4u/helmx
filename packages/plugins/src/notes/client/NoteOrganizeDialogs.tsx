/**
 * Compact `<ModalDialog size="sm">` and `<ConfirmDialog danger>` organization dialogs
 * for `builtin:notes`:
 * - `FolderNameDialog`: create a new folder (root or nested under parent) or rename/move a folder;
 * - `RenameNoteDialog`: rename a note directly from the sidebar tree menu;
 * - `MoveNoteDialog`: searchable folder picker (with vault root & inline new-folder creation);
 * - `DeleteFolderDialog`: destructive confirmation showing real note & non-note counts + orphan asset cleanup.
 * Fast Refresh compliant: exports only React components and TS types.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  HelmxIcon,
  Input,
  ModalDialog,
  SearchBox,
  Stack,
  resolveLocalizedText,
} from '@helmx/ui'
import type { HelmxLocale } from '@helmx/protocol/browser'
import {
  NOTES_COPY,
  NOTES_EDITOR_COPY,
  notesActionFailed,
  notesConfirmDeleteFolderBody,
} from './copy.ts'
import {
  getParentFolder,
  isAlreadyExistsError,
  normalizeFolderParam,
  validateClientFolderPath,
  type ClientFolderValidationError,
} from './models.ts'
import { validateClientNoteTitle, type NoteTitleValidationError } from './note-segments.ts'

export type FolderDialogMode =
  | { kind: 'create'; parentFolder: string }
  | { kind: 'rename'; folderPath: string }

export interface FolderNameDialogProps {
  mode: FolderDialogMode | null
  locale: HelmxLocale
  inline?: boolean
  onClose: () => void
  onCreateFolder: (folderPath: string) => Promise<unknown>
  onRenameFolder: (oldPath: string, newPath: string) => Promise<unknown>
}

export interface RenameNoteDialogProps {
  target: { path: string; title: string } | null
  locale: HelmxLocale
  inline?: boolean
  onClose: () => void
  onRenameNote: (path: string, title: string) => Promise<unknown>
}

export interface MoveNoteDialogProps {
  target: { path: string; title: string } | null
  folders: readonly string[]
  locale: HelmxLocale
  inline?: boolean
  onClose: () => void
  onCreateFolder: (folderPath: string) => Promise<unknown>
  onMoveNote: (path: string, destFolder: string) => Promise<unknown>
}

export interface PendingDeleteFolder {
  path: string
  noteCount: number
  otherFileCount: number
}

export interface DeleteFolderDialogProps {
  target: PendingDeleteFolder | null
  locale: HelmxLocale
  inline?: boolean
  pending: boolean
  onClose: () => void
  onConfirm: (path: string, options: { recursive: boolean; deleteOrphanAssets: boolean }) => void
}

function resolveFolderValidationMessage(code: ClientFolderValidationError, locale: HelmxLocale): string {
  switch (code) {
    case 'empty':
      return resolveLocalizedText(NOTES_COPY.folderNamePlaceholder, locale)
    case 'illegal_chars':
      return resolveLocalizedText(NOTES_COPY.folderIllegalCharsError, locale)
    case 'reserved_dot':
      return resolveLocalizedText(NOTES_COPY.folderReservedDotError, locale)
    case 'reserved_name':
      return resolveLocalizedText(NOTES_COPY.folderReservedNameError, locale)
    case 'too_long':
      return resolveLocalizedText(NOTES_COPY.folderTooLongError, locale)
  }
}

function resolveNoteTitleValidationMessage(code: NoteTitleValidationError, locale: HelmxLocale): string {
  switch (code) {
    case 'empty':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titlePlaceholder, locale)
    case 'illegal_chars':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleIllegalCharsError, locale)
    case 'reserved_dot':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleReservedDotError, locale)
    case 'too_long':
      return resolveLocalizedText(NOTES_EDITOR_COPY.titleTooLongError, locale)
  }
}

export function FolderNameDialog({
  mode,
  locale,
  inline,
  onClose,
  onCreateFolder,
  onRenameFolder,
}: FolderNameDialogProps): ReactNode {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (mode === null) return
    setDraft(mode.kind === 'rename' ? mode.folderPath : '')
    setError(undefined)
    setSubmitting(false)
    const timer = setTimeout(() => inputRef.current?.focus(), 0)
    return () => clearTimeout(timer)
  }, [mode])

  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)
  const parentPrefix = mode?.kind === 'create' && mode.parentFolder !== '' ? `${mode.parentFolder}/` : undefined

  const handleSubmit = async (ev?: FormEvent): Promise<void> => {
    ev?.preventDefault()
    if (mode === null || submitting) return
    const cleaned = normalizeFolderParam(draft)
    const fullTarget =
      mode.kind === 'create' && mode.parentFolder !== ''
        ? cleaned === ''
          ? ''
          : `${mode.parentFolder}/${cleaned}`
        : cleaned

    const validation = validateClientFolderPath(fullTarget)
    if (validation !== null) {
      setError(resolveFolderValidationMessage(validation, locale))
      return
    }
    if (mode.kind === 'rename') {
      if (fullTarget === mode.folderPath) {
        onClose()
        return
      }
      if (fullTarget.startsWith(`${mode.folderPath}/`)) {
        setError(t(NOTES_COPY.folderDescendantCycleError))
        return
      }
    }

    setSubmitting(true)
    setError(undefined)
    try {
      if (mode.kind === 'create') {
        await onCreateFolder(fullTarget)
      } else {
        await onRenameFolder(mode.folderPath, fullTarget)
      }
      onClose()
    } catch (err) {
      setError(isAlreadyExistsError(err) ? t(NOTES_COPY.folderAlreadyExistsError) : notesActionFailed(err, locale))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalDialog
      open={mode !== null}
      onClose={onClose}
      closeDisabled={submitting}
      size="sm"
      inline={inline}
      icon="folder"
      title={mode?.kind === 'rename' ? t(NOTES_COPY.renameFolderTitle) : t(NOTES_COPY.createFolderTitle)}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={submitting} onClick={onClose}>
            {t(NOTES_COPY.cancel)}
          </Button>
          <Button
            variant="primary"
            size="md"
            pending={submitting}
            disabled={submitting || draft.trim() === ''}
            onClick={() => void handleSubmit()}
          >
            {mode?.kind === 'rename' ? t(NOTES_COPY.confirmRename) : t(NOTES_COPY.create)}
          </Button>
        </>
      }
    >
      <form onSubmit={(ev) => void handleSubmit(ev)}>
        <Field
          label={mode?.kind === 'create' && parentPrefix !== undefined ? t(NOTES_COPY.folderNameLabel) : t(NOTES_COPY.folderPathLabel)}
          error={error}
          required
        >
          <Input
            ref={inputRef}
            size="md"
            mono
            prefix={parentPrefix}
            value={draft}
            disabled={submitting}
            placeholder={
              mode?.kind === 'create' && parentPrefix !== undefined
                ? t(NOTES_COPY.folderNamePlaceholder)
                : t(NOTES_COPY.folderPathPlaceholder)
            }
            onChange={(ev) => {
              setDraft(ev.target.value)
              if (error !== undefined) setError(undefined)
            }}
          />
        </Field>
      </form>
    </ModalDialog>
  )
}

export function RenameNoteDialog({
  target,
  locale,
  inline,
  onClose,
  onRenameNote,
}: RenameNoteDialogProps): ReactNode {
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (target === null) return
    setDraft(target.title)
    setError(undefined)
    setSubmitting(false)
    const timer = setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 0)
    return () => clearTimeout(timer)
  }, [target])

  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)

  const handleSubmit = async (ev?: FormEvent): Promise<void> => {
    ev?.preventDefault()
    if (target === null || submitting) return
    const trimmed = draft.replace(/[\r\n]+/g, ' ').trim()
    const validation = validateClientNoteTitle(trimmed)
    if (validation !== null) {
      setError(resolveNoteTitleValidationMessage(validation, locale))
      return
    }
    if (trimmed === target.title) {
      onClose()
      return
    }
    setSubmitting(true)
    setError(undefined)
    try {
      await onRenameNote(target.path, trimmed)
      onClose()
    } catch (err) {
      setError(
        isAlreadyExistsError(err)
          ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, locale)
          : notesActionFailed(err, locale),
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalDialog
      open={target !== null}
      onClose={onClose}
      closeDisabled={submitting}
      size="sm"
      inline={inline}
      icon="edit-3"
      title={t(NOTES_COPY.renameNoteTitle)}
      description={target?.path}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={submitting} onClick={onClose}>
            {t(NOTES_COPY.cancel)}
          </Button>
          <Button
            variant="primary"
            size="md"
            pending={submitting}
            disabled={submitting || draft.trim() === ''}
            onClick={() => void handleSubmit()}
          >
            {t(NOTES_COPY.confirmRename)}
          </Button>
        </>
      }
    >
      <form onSubmit={(ev) => void handleSubmit(ev)}>
        <Field label={resolveLocalizedText(NOTES_EDITOR_COPY.titleLabel, locale)} error={error} required>
          <Input
            ref={inputRef}
            size="md"
            value={draft}
            disabled={submitting}
            placeholder={resolveLocalizedText(NOTES_EDITOR_COPY.titlePlaceholder, locale)}
            onChange={(ev) => {
              setDraft(ev.target.value)
              if (error !== undefined) setError(undefined)
            }}
          />
        </Field>
      </form>
    </ModalDialog>
  )
}

export function MoveNoteDialog({
  target,
  folders,
  locale,
  inline,
  onClose,
  onCreateFolder,
  onMoveNote,
}: MoveNoteDialogProps): ReactNode {
  const currentFolder = target !== null ? getParentFolder(target.path) : ''
  const [search, setSearch] = useState('')
  const [selectedFolder, setSelectedFolder] = useState<string>('')
  const [creatingFolder, setCreatingFolder] = useState(false)
  const [newFolderDraft, setNewFolderDraft] = useState('')
  const [error, setError] = useState<string | undefined>(undefined)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    if (target === null) return
    setSearch('')
    setSelectedFolder(getParentFolder(target.path))
    setCreatingFolder(false)
    setNewFolderDraft('')
    setError(undefined)
    setSubmitting(false)
  }, [target])

  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)

  const sortedFolders = useMemo(() => {
    const uniq = new Set<string>(folders.filter((f) => f !== ''))
    return [...uniq].sort((a, b) => a.localeCompare(b))
  }, [folders])

  const normalizedQuery = search.trim().toLowerCase()
  const filteredFolders = useMemo(
    () =>
      normalizedQuery === ''
        ? sortedFolders
        : sortedFolders.filter((f) => f.toLowerCase().includes(normalizedQuery)),
    [sortedFolders, normalizedQuery],
  )
  const showRootOption = normalizedQuery === '' || t(NOTES_COPY.vaultRootFolder).toLowerCase().includes(normalizedQuery)

  const handleConfirmMove = async (): Promise<void> => {
    if (target === null || submitting) return
    let destFolder = selectedFolder
    if (creatingFolder) {
      const cleaned = normalizeFolderParam(newFolderDraft)
      const validation = validateClientFolderPath(cleaned)
      if (validation !== null) {
        setError(resolveFolderValidationMessage(validation, locale))
        return
      }
      destFolder = cleaned
    }
    if (destFolder === currentFolder) {
      onClose()
      return
    }
    setSubmitting(true)
    setError(undefined)
    try {
      if (creatingFolder && !sortedFolders.includes(destFolder)) {
        try {
          await onCreateFolder(destFolder)
        } catch (err) {
          if (!isAlreadyExistsError(err)) throw err
        }
      }
      await onMoveNote(target.path, destFolder)
      onClose()
    } catch (err) {
      setError(
        isAlreadyExistsError(err)
          ? resolveLocalizedText(NOTES_EDITOR_COPY.titleAlreadyExistsError, locale)
          : notesActionFailed(err, locale),
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <ModalDialog
      open={target !== null}
      onClose={onClose}
      closeDisabled={submitting}
      size="sm"
      inline={inline}
      icon="folder"
      title={t(NOTES_COPY.moveNoteTitle)}
      description={target?.title}
      footer={
        <>
          <Button variant="ghost" size="md" disabled={submitting} onClick={onClose}>
            {t(NOTES_COPY.cancel)}
          </Button>
          <Button
            variant="primary"
            size="md"
            pending={submitting}
            disabled={
              submitting ||
              (creatingFolder ? newFolderDraft.trim() === '' : selectedFolder === currentFolder)
            }
            onClick={() => void handleConfirmMove()}
          >
            {t(NOTES_COPY.move)}
          </Button>
        </>
      }
    >
      <Stack gap="sm">
        <SearchBox
          surface="subtle"
          size="sm"
          value={search}
          onChange={setSearch}
          placeholder={t(NOTES_COPY.searchFoldersPlaceholder)}
          ariaLabel={t(NOTES_COPY.searchFoldersPlaceholder)}
        />

        <div className="notes-move-folder-list flex-col" role="listbox" aria-label={t(NOTES_COPY.folderPathLabel)}>
          {showRootOption ? (
            <button
              type="button"
              role="option"
              aria-selected={!creatingFolder && selectedFolder === ''}
              className={`notes-move-folder-option flex-row min-w-0${!creatingFolder && selectedFolder === '' ? ' is-selected' : ''}`}
              onClick={() => {
                setCreatingFolder(false)
                setSelectedFolder('')
                setError(undefined)
              }}
            >
              <HelmxIcon name="folder" size={13} />
              <span className="flex-1 truncate">{t(NOTES_COPY.vaultRootFolder)}</span>
              {currentFolder === '' ? (
                <span className="notes-move-current-tag text-muted">{t(NOTES_COPY.currentFolderBadge)}</span>
              ) : null}
            </button>
          ) : null}

          {filteredFolders.map((folderPath) => {
            const isSelected = !creatingFolder && selectedFolder === folderPath
            return (
              <button
                key={folderPath}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`notes-move-folder-option flex-row min-w-0${isSelected ? ' is-selected' : ''}`}
                onClick={() => {
                  setCreatingFolder(false)
                  setSelectedFolder(folderPath)
                  setError(undefined)
                }}
              >
                <HelmxIcon name="folder" size={13} />
                <span className="flex-1 truncate mono">{folderPath}</span>
                {currentFolder === folderPath ? (
                  <span className="notes-move-current-tag text-muted">{t(NOTES_COPY.currentFolderBadge)}</span>
                ) : null}
              </button>
            )
          })}

          {!showRootOption && filteredFolders.length === 0 ? (
            <div className="notes-move-folder-empty text-muted">{t(NOTES_COPY.noMatchingFolders)}</div>
          ) : null}
        </div>

        {creatingFolder ? (
          <Field label={t(NOTES_COPY.newFolder)} error={error}>
            <Input
              size="sm"
              mono
              value={newFolderDraft}
              disabled={submitting}
              placeholder={t(NOTES_COPY.folderPathPlaceholder)}
              onChange={(ev) => {
                setNewFolderDraft(ev.target.value)
                if (error !== undefined) setError(undefined)
              }}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter') {
                  ev.preventDefault()
                  void handleConfirmMove()
                }
              }}
            />
          </Field>
        ) : (
          <>
            <Button
              variant="inline"
              size="sm"
              icon="plus"
              onClick={() => {
                setCreatingFolder(true)
                setNewFolderDraft(search.trim())
                setError(undefined)
              }}
            >
              {t(NOTES_COPY.newFolder)}
            </Button>
            {error !== undefined ? (
              <div className="notes-move-error text-err" role="alert">
                {error}
              </div>
            ) : null}
          </>
        )}
      </Stack>
    </ModalDialog>
  )
}

export function DeleteFolderDialog({
  target,
  locale,
  inline,
  pending,
  onClose,
  onConfirm,
}: DeleteFolderDialogProps): ReactNode {
  const [deleteOrphanAssets, setDeleteOrphanAssets] = useState(true)

  useEffect(() => {
    if (target !== null) setDeleteOrphanAssets(target.noteCount > 0)
  }, [target])

  const t = (entry: (typeof NOTES_COPY)[keyof typeof NOTES_COPY]): string => resolveLocalizedText(entry, locale)

  return (
    <ConfirmDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open && !pending) onClose()
      }}
      title={t(NOTES_COPY.confirmDeleteFolderTitle)}
      description={
        target !== null
          ? notesConfirmDeleteFolderBody(target.path, target.noteCount, target.otherFileCount, locale)
          : ''
      }
      confirmText={t(NOTES_COPY.delete)}
      cancelText={t(NOTES_COPY.cancel)}
      danger
      pending={pending}
      inline={inline}
      onConfirm={() => {
        if (target !== null) {
          onConfirm(target.path, { recursive: true, deleteOrphanAssets: target.noteCount > 0 && deleteOrphanAssets })
        }
      }}
      onCancel={onClose}
    >
      {target !== null && target.noteCount > 0 ? (
        <div className="notes-delete-assets-box flex-col gap-2">
          <Checkbox
            checked={deleteOrphanAssets}
            onChange={setDeleteOrphanAssets}
            disabled={pending}
            label={t(NOTES_COPY.deleteFolderOrphanAssetsLabel)}
          />
        </div>
      ) : null}
    </ConfirmDialog>
  )
}
