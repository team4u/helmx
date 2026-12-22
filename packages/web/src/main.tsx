import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import './responsive.css'
import { App } from './App.js'
import { preloadWebLocale } from './i18n/catalog.js'
import { preloadAuthStatus } from './lib/api.js'
import { registerBrowserNotificationServiceWorker } from './lib/browser-notification.js'
import { resolveInitialLocale } from './lib/theme-preferences.js'
import { detectDocumentProductionEntry } from './shell/version-watch-model.js'
import { ViewBoundary, WindowViewportProvider } from '@helmx/ui'

const container = document.getElementById('root')
if (container) {
  // Capture the pristine initial HTML build signature synchronously before any
  // dynamic import (such as locale chunks) can append runtime `<link>` tags.
  const initialProductionEntry = detectDocumentProductionEntry(document)
  void registerBrowserNotificationServiceWorker()
  preloadAuthStatus()
  const initialLocale = resolveInitialLocale()
  void preloadWebLocale(initialLocale)
    .catch(() => {
      // Fallback: mount even if chunk preload fails so ViewBoundary/UI remains reachable.
    })
    .finally(() => {
      createRoot(container).render(
        <StrictMode>
          <ViewBoundary label="Helmx Console">
            <WindowViewportProvider titlebar={document.getElementById('helmx-window-titlebar')}>
              <App initialProductionEntry={initialProductionEntry} />
            </WindowViewportProvider>
          </ViewBoundary>
        </StrictMode>,
      )
    })
}
