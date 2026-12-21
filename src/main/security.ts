import { SPOTILOCAL_DEFAULT_PORT } from '@shared/types/state'
import { DEFAULT_RELEASES_URL } from './update-check'

const ALLOWED_SPOTIFY_AUTH_HOST_RE =
  /(^|\.)(spotify\.com|accounts\.google\.com|accounts\.youtube\.com|appleid\.apple\.com|idmsa\.apple\.com|facebook\.com|auth\.meta\.com)$/i

const ALLOWED_SPOTIFY_TOKEN_HOSTS = new Set([
  'spclient.wg.spotify.com',
  'api-partner.spotify.com',
  'api.spotify.com'
])
const REGIONAL_SPCLIENT_HOST_RE = /^[a-z0-9-]+-spclient\.spotify\.com$/i

const HTTP_REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

export const isAllowedSpotifyTokenHost = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) {
      return false
    }
    const host = parsed.hostname.toLowerCase()
    return ALLOWED_SPOTIFY_TOKEN_HOSTS.has(host) || REGIONAL_SPCLIENT_HOST_RE.test(host)
  } catch {
    return false
  }
}

export const extractBearerToken = (headers: Record<string, string> | undefined): string | null => {
  if (!headers) {
    return null
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === 'authorization' && typeof value === 'string') {
      const match = /^Bearer\s+([^\s]+)$/i.exec(value.trim())
      if (match && match[1].length >= 10 && match[1].length <= 4096) {
        return match[1]
      }
      return null
    }
  }
  return null
}

export const extractRegionalSpclientOrigin = (rawUrl: string): string | null => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) {
      return null
    }
    const host = parsed.hostname.toLowerCase()
    if (REGIONAL_SPCLIENT_HOST_RE.test(host)) {
      return `https://${host}`
    }
    return null
  } catch {
    return null
  }
}

const LOCAL_DEVICE_PATH_PATTERNS: readonly RegExp[] = [
  /^\/connect-state\/v1\/devices\/([0-9a-f]{40})(?:\/|$)/i,
  /^\/track-playback\/v1\/devices\/([0-9a-f]{40})(?:\/|$)/i,
  /^\/connect-state\/v1\/(?:player\/command|connect\/(?:volume|transfer))\/from\/([0-9a-f]{40})\/to\//i
]

const LOCAL_OBSERVER_DEVICE_PREFIX_PATTERN =
  /^\/connect-state\/v1\/devices\/hobs_([0-9a-f]{32,40})(?:\/|$)/i

/**
 * Extract the hidden web player's 40-hex local Spotify Connect device ID from outgoing
 * spclient URLs (explicitly excluding `hobs_*` observer IDs).
 */
export const extractLocalDeviceId = (rawUrl: string): string | null => {
  if (!isAllowedSpotifyTokenHost(rawUrl)) {
    return null
  }
  try {
    const { pathname } = new URL(rawUrl)
    for (const pattern of LOCAL_DEVICE_PATH_PATTERNS) {
      const match = pattern.exec(pathname)
      if (match?.[1]) {
        return match[1].toLowerCase()
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * Extract the hex prefix from Harmony's `hobs_<prefix>` observer registration URL.
 * Spotify Web Player derives its observer ID directly from its 40-hex local player ID
 * (`("hobs_" + localDeviceId).slice(0, 40)` → 35 hex chars), allowing Spotilocal to
 * match and promote the exact 40-hex local device ID when cluster devices arrive.
 */
export const extractLocalObserverDevicePrefix = (rawUrl: string): string | null => {
  if (!isAllowedSpotifyTokenHost(rawUrl)) {
    return null
  }
  try {
    const { pathname } = new URL(rawUrl)
    const match = LOCAL_OBSERVER_DEVICE_PREFIX_PATTERN.exec(pathname)
    return match?.[1] ? match[1].toLowerCase() : null
  } catch {
    return null
  }
}

export const extractBoundedHeader = (
  headers: Record<string, string> | undefined,
  headerName: string,
  minLen: number = 1,
  maxLen: number = 4096
): string | null => {
  if (!headers) {
    return null
  }
  const target = headerName.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length >= minLen && trimmed.length <= maxLen && !/[\r\n\0]/.test(trimmed)) {
        return trimmed
      }
      return null
    }
  }
  return null
}

const LOOPBACK_DEV_RENDERER_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

export const resolveSafeDevRendererOrigin = (rawUrl: string | undefined): string | null => {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null
  }
  try {
    const parsed = new URL(rawUrl.trim())
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username !== '' ||
      parsed.password !== ''
    ) {
      return null
    }
    if (!LOOPBACK_DEV_RENDERER_HOSTS.has(parsed.hostname.toLowerCase())) {
      return null
    }
    return parsed.origin
  } catch {
    return null
  }
}

export const buildDevDebugWidgetUrl = (
  rawRendererUrl: string | undefined,
  port: number | null | undefined
): string | null => {
  const origin = resolveSafeDevRendererOrigin(rawRendererUrl)
  if (!origin) {
    return null
  }
  const safePort =
    typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535
      ? port
      : SPOTILOCAL_DEFAULT_PORT
  const target = new URL('/debug/', origin)
  target.searchParams.set('__wsport', String(safePort))
  return target.toString()
}

export const buildLocalApiPlaygroundUrl = (port: number | null | undefined): string | null => {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null
  }
  return `http://127.0.0.1:${port}/debug/`
}

export const ALLOWED_SPOTIFY_PERMISSIONS = new Set([
  'mediaKeySystem',
  'fullscreen',
  'speaker-selection',
  'persistent-storage',
  'storage-access',
  'top-level-storage-access',
  'window-management',
  'clipboard-sanitized-write'
])

export const isAllowedSpotifyNavigationUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') {
      return false
    }
    if (parsed.username || parsed.password || parsed.port) {
      return false
    }
    return ALLOWED_SPOTIFY_AUTH_HOST_RE.test(parsed.hostname)
  } catch {
    return false
  }
}

export const isSpotifyPlayerOrigin = (
  rawUrl: string | undefined,
  playerHostname: string = __PLAYER_HOSTNAME__
): boolean => {
  if (!rawUrl) {
    return false
  }
  try {
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === playerHostname &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

export const MAX_SYSTEM_CLOCK_OFFSET_MS = 365 * 24 * 60 * 60 * 1_000

export const isValidSystemClockOffset = (drift: unknown): drift is number =>
  typeof drift === 'number' &&
  Number.isFinite(drift) &&
  Math.abs(drift) <= MAX_SYSTEM_CLOCK_OFFSET_MS

export const isAllowedSettingsUrl = (
  rawUrl: string,
  options: {
    expectedFileUrl: string
    devRendererUrl?: string
    isDev?: boolean
    platform?: NodeJS.Platform
  }
): boolean => {
  if (typeof rawUrl !== 'string' || !rawUrl) {
    return false
  }
  const devOrigin = options.isDev ? resolveSafeDevRendererOrigin(options.devRendererUrl) : null
  if (devOrigin) {
    try {
      const parsed = new URL(rawUrl)
      return !parsed.username && !parsed.password && parsed.origin === devOrigin
    } catch {
      return false
    }
  }
  try {
    const parsed = new URL(rawUrl)
    const expected = new URL(options.expectedFileUrl)
    if (parsed.protocol !== 'file:' || expected.protocol !== 'file:') {
      return false
    }
    if (
      parsed.hostname.toLowerCase() !== expected.hostname.toLowerCase() ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== ''
    ) {
      return false
    }
    const parsedPath = decodeURIComponent(parsed.pathname)
    const expectedPath = decodeURIComponent(expected.pathname)
    const platform = options.platform ?? process.platform
    return platform === 'win32'
      ? parsedPath.toLowerCase() === expectedPath.toLowerCase()
      : parsedPath === expectedPath
  } catch {
    return false
  }
}

export const isAllowedSpotifyPermission = (
  origin: string | undefined,
  permission: string,
  playerHostname: string = __PLAYER_HOSTNAME__
): boolean =>
  isSpotifyPlayerOrigin(origin, playerHostname) && ALLOWED_SPOTIFY_PERMISSIONS.has(permission)

export const resolveSafeExternalReleaseUrl = (candidateUrl: unknown): string => {
  if (typeof candidateUrl !== 'string' || !candidateUrl) {
    return DEFAULT_RELEASES_URL
  }
  try {
    const parsed = new URL(candidateUrl)
    if (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'github.com' &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname.startsWith('/jmswrnr/spotilocal/releases/')
    ) {
      return parsed.href
    }
  } catch {
    // Fall through to default releases URL.
  }
  return DEFAULT_RELEASES_URL
}

const getResponseHeaderValue = (
  headers: Record<string, string[]> | undefined,
  name: string
): string | undefined => {
  if (!headers) {
    return undefined
  }
  const target = name.toLowerCase()
  for (const [key, values] of Object.entries(headers)) {
    if (key.toLowerCase() === target && Array.isArray(values) && values.length > 0) {
      return values[0]
    }
  }
  return undefined
}

const isSpotifyAccountsLoginUrl = (rawUrl: string): boolean => {
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.port || parsed.username || parsed.password) {
      return false
    }
    const host = parsed.hostname.toLowerCase()
    if (host === 'accounts.spotify.com') {
      return /\/(?:login(?:[-/]|$)|authorize(?:\/|$))/i.test(parsed.pathname)
    }
    return host === 'login.spotify.com' || host === 'challenge.spotify.com'
  } catch {
    return false
  }
}

/**
 * Classify a main-frame HTTP response on the Spotify login flow:
 * - Returns `true` only when a login redirect (301/302/303/307/308) points directly to the
 *   Spotify player origin.
 * - Returns `false` when a login or challenge page renders with 2xx or 304 (including localized
 *   `/en/login`, `/en/login-passwordless`, `/authorize`, `login.spotify.com`, and
 *   `challenge.spotify.com`).
 * - Returns `null` when the response is an intermediate redirect, missing Location header,
 *   or an unrelated URL so login state is left unchanged.
 */
export const classifySpotifyLoginResponse = (
  details: {
    resourceType: string
    url: string
    statusCode: number
    responseHeaders?: Record<string, string[]>
  },
  loginUrl: string = __LOGIN_URL__,
  playerHostname: string = __PLAYER_HOSTNAME__
): boolean | null => {
  if (details.resourceType !== 'mainFrame') {
    return null
  }
  const isLoginEndpoint = details.url === loginUrl || isSpotifyAccountsLoginUrl(details.url)
  if (!isLoginEndpoint) {
    return null
  }
  if (HTTP_REDIRECT_STATUS_CODES.has(details.statusCode)) {
    const location = getResponseHeaderValue(details.responseHeaders, 'location')
    if (!location) {
      return null
    }
    try {
      const resolvedLocation = new URL(location, details.url).href
      if (isSpotifyPlayerOrigin(resolvedLocation, playerHostname)) {
        return true
      }
      return null
    } catch {
      return null
    }
  }
  if ((details.statusCode >= 200 && details.statusCode < 300) || details.statusCode === 304) {
    return false
  }
  return null
}
