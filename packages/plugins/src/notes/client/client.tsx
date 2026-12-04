/**
 * Unified React client entrypoint for `builtin:notes` (`client.tsx`):
 * - Imports shared hub widget styles (`./hub-widgets.css`);
 * - Exports `NotesLibraryScreen` (full-screen Notes Library) and
 *   `ComposerCaptureMenuItem` (`COMPOSER_MENU_SLOT` silent `/capture` trigger).
 * Fast Refresh compliant: exports only React components and TS types.
 */
import './hub-widgets.css'

export { NotesLibraryScreen, type NotesLibraryScreenProps } from './screen.tsx'
export {
  ComposerCaptureMenuItem,
  type CaptureConversationResult,
  type ComposerCaptureMenuItemProps,
} from './ComposerCaptureMenuItem.tsx'
