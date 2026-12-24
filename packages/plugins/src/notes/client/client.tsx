/**
 * Unified React client entrypoint for `builtin:notes` (`client.tsx`):
 * - Imports shared hub widget styles (`./hub-widgets.css`);
 * - Exports `NotesLibraryScreen` (full-screen Notes Library),
 *   `ComposerCaptureMenuItem` (`COMPOSER_MENU_SLOT` silent `/capture` trigger),
 *   and `PreviewSaveToNotesButton` (`PREVIEW_TOOLBAR_SLOT` one-click import action).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './hub-widgets.css'

export { NoteActivityPreview } from './NoteActivityPreview.tsx'
export { NotesLibraryScreen, type NotesLibraryScreenProps } from './screen.tsx'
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
