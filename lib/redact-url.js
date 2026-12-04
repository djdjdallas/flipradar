/**
 * Credential redaction for anything that leaves the browser as telemetry.
 *
 * Analytics SDKs record the full page URL (query string AND #fragment) on every
 * event, and copy it into person properties such as $initial_current_url.
 * Auth flows put secrets in URLs: the extension hand-off (token, refresh_token),
 * OAuth (code) and Supabase email links (#access_token=...). Those must never
 * be sent to a third party, so every outgoing event is passed through here.
 *
 * Pure functions, no browser or framework imports, so they are unit-testable.
 */

// Parameter names whose VALUE is a credential or personal data
const SENSITIVE_PARAMS = [
  'token', 'access_token', 'refresh_token', 'id_token',
  'provider_token', 'provider_refresh_token',
  'code', 'token_hash', 'password', 'secret', 'api_key', 'apikey',
  'user', 'email'
]

export const REDACTED = '[redacted]'

// name=value where name is sensitive, preceded by ? & # or start of string.
// The value runs to the next & or # or whitespace or quote.
const PARAM_PATTERN = new RegExp(
  `(^|[?&#])(${SENSITIVE_PARAMS.join('|')})=([^&#\\s"'<>]*)`,
  'gi'
)

// A bare JWT anywhere in a string (three base64url segments starting with eyJ)
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g

/**
 * Pages whose URL carries session credentials. Analytics is not started on
 * these at all; redaction is the second line of defence, not the first.
 * @param {string} pathname
 * @returns {boolean}
 */
export function isCredentialPath(pathname) {
  return typeof pathname === 'string' && /^\/auth\/extension\/callback\/?$/.test(pathname)
}

/**
 * Redact credential values inside a string (usually a URL).
 * @param {string} value
 * @returns {string}
 */
export function redactString(value) {
  if (typeof value !== 'string' || value.length === 0) return value
  // Cheap pre-check: most strings contain neither '=' nor a JWT prefix
  if (!value.includes('=') && !value.includes('eyJ')) return value
  return value
    .replace(PARAM_PATTERN, (_m, sep, name) => `${sep}${name}=${REDACTED}`)
    .replace(JWT_PATTERN, REDACTED)
}

/**
 * Redact every string inside a value, recursively, without mutating the input.
 * @param {*} value
 * @param {number} [depth]
 * @returns {*}
 */
export function redactDeep(value, depth = 0) {
  if (typeof value === 'string') return redactString(value)
  if (value === null || typeof value !== 'object' || depth > 8) return value
  if (Array.isArray(value)) return value.map(v => redactDeep(v, depth + 1))
  const out = {}
  for (const key of Object.keys(value)) {
    out[key] = redactDeep(value[key], depth + 1)
  }
  return out
}

/**
 * `before_send` hook for the analytics SDK.
 * Drops events raised on credential pages and redacts everything else.
 * @param {object|null} event
 * @returns {object|null}
 */
export function redactAnalyticsEvent(event) {
  if (!event) return event

  const pathname = event.properties?.$pathname
  if (isCredentialPath(pathname)) return null

  return {
    ...event,
    properties: redactDeep(event.properties),
    $set: redactDeep(event.$set),
    $set_once: redactDeep(event.$set_once)
  }
}
