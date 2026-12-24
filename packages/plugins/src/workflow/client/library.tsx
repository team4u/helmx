/**
 * Dedicated client entrypoint for builtin:workflow's full-screen Workflow Library (`WorkflowLibraryScreen`),
 * split from lightweight always-mounted conversation surfaces (`index.tsx`).
 */
import './styles.css'

export { WorkflowLibraryScreen } from './WorkflowLibrary.js'
export type { WorkflowLibraryScreenProps } from './WorkflowLibrary.js'

export { WorkflowActivityPreview } from './WorkflowActivityPreview.js'
