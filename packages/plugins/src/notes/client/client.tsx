/**
 * Unified React client entrypoint for `builtin:notes` (`client.tsx`):
 * - Imports shared hub widget styles (`./hub-widgets.css`);
 * - Exports `NotesLibraryScreen` (full-screen Notes Library),
 *   `ComposerCaptureMenuItem` (`COMPOSER_MENU_SLOT` silent `/capture` trigger),
 *   `PreviewSaveToNotesButton` (`PREVIEW_TOOLBAR_SLOT` one-click import action),
 *   and `NoteReferencePreview` (read-only note reference content).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './hub-widgets.css'

export { NotesLibraryScreen, type NotesLibraryScreenProps } from './screen.tsx'
export { NoteReferencePreview, type NoteReferencePreviewProps } from './NoteReferencePreview.tsx'
export {
  ComposerCaptureMenuItem,
  type CaptureConversationResult,
  type ComposerCaptureMenuItemProps,
} from './ComposerCaptureMenuItem.tsx'
export {
  PreviewSaveToNotesButton,
  type ImportedNoteSummary,
  type PreviewSaveToNotesButtonProps,
} from './PreviewSaveToNotesButton.tsx'
