/**
 * On-demand lazy loader for the Headless Milkdown WYSIWYG runtime chunk (`./markdown-wysiwyg-runtime.ts`).
 *
 * Mirrors `packages/plugins/src/mermaid/client/mermaid-loader.ts`:
 * - Deduplicates concurrent dynamic imports;
 * - Clears cached promise on load failure so retries work cleanly;
 * - Supports injectable `NoteWysiwygLoader` overrides for `happy-dom` unit tests.
 */
import type {
  WysiwygActiveState,
  WysiwygEditorInstance,
  WysiwygEditorOptions,
  WysiwygResolvedImage,
} from './markdown-wysiwyg-runtime.ts'

export type {
  WysiwygActiveState,
  WysiwygEditorInstance,
  WysiwygEditorOptions,
  WysiwygResolvedImage,
}

export interface NoteWysiwygRuntime {
  createWysiwygEditor: (options: WysiwygEditorOptions) => Promise<WysiwygEditorInstance>
}

export type NoteWysiwygImporter = () => Promise<NoteWysiwygRuntime>

export interface NoteWysiwygLoader {
  load: () => Promise<NoteWysiwygRuntime>
  reset: () => void
}

const importDefaultRuntime: NoteWysiwygImporter = () => import('./markdown-wysiwyg-runtime.ts')

export function createNoteWysiwygLoader(
  importer: NoteWysiwygImporter = importDefaultRuntime,
): NoteWysiwygLoader {
  let currentAttempt: Promise<NoteWysiwygRuntime> | null = null

  const load = (): Promise<NoteWysiwygRuntime> => {
    if (currentAttempt !== null) return currentAttempt
    const attempt = (async () => {
      const mod = await importer()
      if (!mod || typeof mod.createWysiwygEditor !== 'function') {
        throw new Error('Loaded Notes WYSIWYG runtime is missing createWysiwygEditor')
      }
      return mod
    })().catch((err: unknown) => {
      if (currentAttempt === attempt) currentAttempt = null
      throw err
    })
    currentAttempt = attempt
    return attempt
  }

  return {
    load,
    reset: () => {
      currentAttempt = null
    },
  }
}

export const defaultNoteWysiwygLoader: NoteWysiwygLoader = createNoteWysiwygLoader()

export function loadNoteWysiwygRuntime(): Promise<NoteWysiwygRuntime> {
  return defaultNoteWysiwygLoader.load()
}
