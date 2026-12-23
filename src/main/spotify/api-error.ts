import { net } from 'electron'
import type { SpotilocalApiErrorCode } from '@shared/types/state'

export type SpotifyFetchImpl = (input: string, init?: RequestInit) => Promise<Response>

export const DEFAULT_RATE_LIMIT_MS = 10_000
export const MIN_RATE_LIMIT_MS = 2_000
export const MAX_RATE_LIMIT_MS = 120_000

export class SpotifyApiError extends Error {
  public readonly retryAfterMs?: number
  public readonly upstreamStatus?: number

  constructor(
    public readonly status: number,
    public readonly code: SpotilocalApiErrorCode,
    message: string,
    extra?: { retryAfterMs?: number; upstreamStatus?: number }
  ) {
    super(message)
    this.name = 'SpotifyApiError'
    if (extra?.retryAfterMs !== undefined) {
      this.retryAfterMs = extra.retryAfterMs
    }
    if (extra?.upstreamStatus !== undefined) {
      this.upstreamStatus = extra.upstreamStatus
    }
  }
}

export const monotonicNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()

export const parseUpstreamRetryAfterMs = (headerValue: string | null): number => {
  if (!headerValue) {
    return DEFAULT_RATE_LIMIT_MS
  }
  const trimmed = headerValue.trim()
  if (!trimmed) {
    return DEFAULT_RATE_LIMIT_MS
  }
  const secs = Number(trimmed)
  if (Number.isFinite(secs)) {
    if (secs > 0) {
      return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, Math.round(secs * 1000)))
    }
    return DEFAULT_RATE_LIMIT_MS
  }
  const retryAtMs = Date.parse(trimmed)
  if (Number.isFinite(retryAtMs)) {
    const deltaMs = retryAtMs - Date.now()
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, Math.round(deltaMs)))
  }
  return DEFAULT_RATE_LIMIT_MS
}

export const resolveSpotifyFetch = (customFetch?: SpotifyFetchImpl): SpotifyFetchImpl => {
  if (customFetch) {
    return customFetch
  }
  if (typeof net?.fetch === 'function') {
    return (input, init) => net.fetch(input, init)
  }
  return (input, init) => fetch(input, init)
}

export const cancelResponseBody = (response: Response): void => {
  try {
    if (response.body && typeof response.body.cancel === 'function') {
      void response.body.cancel().catch(() => {})
    }
  } catch {
    // Best-effort cancellation.
  }
}

export const readBoundedResponseText = async (
  response: Response,
  maxBytes: number
): Promise<string | null> => {
  const rawLength = response.headers?.get?.('content-length')
  if (rawLength !== null && rawLength !== undefined) {
    const parsedLength = Number(rawLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      cancelResponseBody(response)
      return null
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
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
          return null
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    if (totalBytes === 0) {
      return ''
    }
    const combined = new Uint8Array(totalBytes)
    let offset = 0
    for (const chunk of chunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    return new TextDecoder().decode(combined)
  }

  if (typeof response.arrayBuffer === 'function') {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) {
      return null
    }
    return new TextDecoder().decode(buffer)
  }

  if (typeof response.text === 'function') {
    const text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return null
    }
    return text
  }

  return ''
}

const BEARER_OR_JWT_RE =
  /\bBearer\s+[A-Za-z0-9._~+/=-]+|\b(?:access_token|client_token|refresh_token)=[^&\s"']+|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?\b|[A-Za-z0-9+/_=-]{48,}/gi

/**
 * Normalize an upstream HTTP error response snippet for diagnostics while redacting
 * anything resembling a bearer/JWT/opaque credential token.
 */
export const sanitizeAuthErrorBodySnippet = (
  text: string | null | undefined,
  maxLength = 200
): string => {
  if (!text) {
    return ''
  }
  const normalized = text
    .replace(/[\r\n\t\0]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!normalized) {
    return ''
  }
  const redacted = normalized.replace(BEARER_OR_JWT_RE, '<redacted>')
  return redacted.length > maxLength ? `${redacted.slice(0, maxLength)}...` : redacted
}
