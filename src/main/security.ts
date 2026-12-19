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
  if (options.isDev && options.devRendererUrl) {
    try {
      const parsed = new URL(rawUrl)
      const expected = new URL(options.devRendererUrl)
      return !parsed.username && !parsed.password && parsed.origin === expected.origin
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
