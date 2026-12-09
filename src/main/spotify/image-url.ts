const ALLOWED_IMAGE_HOST_RE = /(^|\.)(scdn\.co|spotifycdn\.com)$/i
const SPOTIFY_IMAGE_URI_RE = /^spotify:image:([A-Za-z0-9_-]+)$/

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const isSafeSpotifyKey = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 512 &&
  !FORBIDDEN_OBJECT_KEYS.has(value)

export const isSafeHttpsUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value || value.length > 2048) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  return (
    parsed.protocol === 'https:' &&
    !parsed.username &&
    !parsed.password &&
    parsed.hostname.length > 0
  )
}

export const isAllowedSpotifyImageUrl = (value: unknown): value is string => {
  if (typeof value !== 'string' || !value) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') {
    return false
  }
  if (parsed.username || parsed.password || parsed.port) {
    return false
  }
  return ALLOWED_IMAGE_HOST_RE.test(parsed.hostname)
}

export const spotifyImageToUrl = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value) {
    return null
  }
  const uriMatch = SPOTIFY_IMAGE_URI_RE.exec(value)
  if (uriMatch) {
    return `https://i.scdn.co/image/${uriMatch[1]}`
  }
  if (isAllowedSpotifyImageUrl(value)) {
    return value
  }
  return null
}
