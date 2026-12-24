import { createContext } from 'react'
import type { HelmxStoreActions } from '../lib/helmx-store.js'

// A reader that remains open can display link failures alongside its content.
export const MarkdownNoticeContext = createContext<HelmxStoreActions['pushNotice'] | null>(null)
