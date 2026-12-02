import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import ErrorBoundary from './components/ErrorBoundary.tsx'
import { initTelemetry } from './utils/telemetry'
import { initPerf } from './utils/perf'
import { LanguageProvider } from './i18n/LanguageProvider'
import { registerServiceWorker, clearAppBadge } from './services/webPush'

// Catch-all client error reporting (uncaught errors + unhandled rejections) so
// we don't hand-write a clientLog in every component.
initTelemetry()
initPerf()

// 手機推播: register public/sw.js after first paint (it only handles pushes,
// never caches), and clear the app-icon badge whenever the user is looking.
window.addEventListener('load', () => { void registerServiceWorker() })
clearAppBadge()
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') clearAppBadge()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary context="app">
      <LanguageProvider>
        <App />
      </LanguageProvider>
    </ErrorBoundary>
  </StrictMode>,
)
