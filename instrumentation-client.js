import posthog from 'posthog-js'
import { isCredentialPath, redactString, redactAnalyticsEvent } from './lib/redact-url'

// Analytics records the full page URL (query string and #fragment) on every
// event. It also stores the FIRST URL it sees on the person profile and sends it
// with the feature-flag request, which does not pass through `before_send`.
//
// So analytics is not started at all on a page load whose URL carries
// credentials:
//   - the extension auth callback (access + refresh token)
//   - any URL with token-like parameters, e.g. Supabase email links that land
//     with #access_token=...
// Cost: that one page load is not tracked. Analytics starts normally on the
// next full page load.
function urlCarriesCredentials() {
  if (typeof window === 'undefined') return false
  const { pathname, href } = window.location
  return isCredentialPath(pathname) || redactString(href) !== href
}

if (!urlCarriesCredentials()) {
  posthog.init(process.env.NEXT_PUBLIC_POSTHOG_KEY, {
    api_host: '/ingest',
    ui_host: 'https://us.posthog.com',
    defaults: '2026-01-30',
    capture_exceptions: true,
    debug: process.env.NODE_ENV === 'development',
    // Second line of defence for client-side navigations after init: strip
    // credential values (token, refresh_token, OAuth code, #access_token, bare
    // JWTs) from all event and person properties before they leave the browser.
    before_send: redactAnalyticsEvent,
    // Session replay, if enabled for the project, must not record what users type
    session_recording: {
      maskAllInputs: true
    }
  })
}
