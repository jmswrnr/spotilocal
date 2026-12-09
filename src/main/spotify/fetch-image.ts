import { session } from 'electron'
import { isAllowedSpotifyImageUrl } from './image-url'

const SPOTIFY_PARTITION = 'persist:spotify'
const FETCH_IMAGE_TIMEOUT_MS = 15_000
const MAX_IMAGE_BYTES = 10 * 1024 * 1024 // 10 MB
const MAX_REDIRECTS = 2

const hasValidImageMagicBytes = (bytes: Uint8Array): boolean => {
  if (bytes.byteLength < 12) {
    return false
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return true
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true
  }
  return false
}

const readBoundedBody = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new Error(`Image exceeds ${maxBytes} byte limit (${bytes.byteLength} bytes)`)
    }
    return bytes
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      const value = result.value
      if (!value || value.byteLength === 0) {
        continue
      }
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`Image exceeds ${maxBytes} byte limit (${totalBytes} bytes)`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }

  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

const cancelResponseBody = async (response: Response | undefined): Promise<void> => {
  const body = response?.body as { cancel?: () => Promise<unknown> } | null | undefined
  if (body && typeof body.cancel === 'function') {
    await body.cancel().catch(() => {})
  }
}

/**
 * Fetch cover artwork directly in the main process using the Spotify Electron
 * session (shares Chromium's network stack without sending Spotify cookies).
 */
export const fetchImage = async (url: string): Promise<Uint8Array> => {
  let currentUrl = url
  if (!isAllowedSpotifyImageUrl(currentUrl)) {
    throw new Error(`Refusing to fetch image from disallowed URL: ${currentUrl}`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_IMAGE_TIMEOUT_MS)
  try {
    const spotifySession = session.fromPartition(SPOTIFY_PARTITION)
    let response: Response | undefined

    for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
      response = await spotifySession.fetch(currentUrl, {
        signal: controller.signal,
        credentials: 'omit',
        redirect: 'manual'
      })

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location')
        await cancelResponseBody(response)
        if (!location || redirectCount === MAX_REDIRECTS) {
          throw new Error(
            `Image fetch rejected redirect (HTTP ${response.status}) for ${currentUrl}`
          )
        }
        const resolvedRedirect = new URL(location, currentUrl).href
        if (!isAllowedSpotifyImageUrl(resolvedRedirect)) {
          throw new Error(`Refusing image redirect to disallowed URL: ${resolvedRedirect}`)
        }
        currentUrl = resolvedRedirect
        continue
      }
      break
    }

    if (!response || !response.ok) {
      await cancelResponseBody(response)
      throw new Error(
        `Image fetch failed with HTTP ${response?.status ?? 'unknown'} for ${currentUrl}`
      )
    }

    const contentType = (response.headers.get('content-type') || '').trim().toLowerCase()
    if (!contentType.startsWith('image/')) {
      await cancelResponseBody(response)
      throw new Error(`Refusing non-image content-type "${contentType}" for ${currentUrl}`)
    }

    const contentLength = Number(response.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      await cancelResponseBody(response)
      throw new Error(`Image exceeds ${MAX_IMAGE_BYTES} byte limit (${contentLength} bytes)`)
    }

    const bytes = await readBoundedBody(response, MAX_IMAGE_BYTES)
    if (!hasValidImageMagicBytes(bytes)) {
      throw new Error(`Refusing invalid image payload (unrecognized magic bytes) for ${currentUrl}`)
    }
    return bytes
  } finally {
    clearTimeout(timer)
  }
}
