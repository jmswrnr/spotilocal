export const MAX_TIME_SYNC_RTT_MS = 5_000
export const MAX_WALL_CLOCK_JUMP_MS = 100
export const MIN_VALID_SERVER_TIMESTAMP_MS = 1_577_836_800_000 // 2020-01-01T00:00:00Z
export const DEALER_ACTIVITY_THROTTLE_MS = 10_000
export const MAX_PASSIVE_EXTENDED_METADATA_BYTES = 8 * 1024 * 1024
export const MAX_PASSIVE_LYRICS_BYTES = 512 * 1024
export const MAX_AUTH_TOKEN_BYTES = 64 * 1024

const getUtf8ByteLength = (text: string): number => {
  if (typeof TextEncoder === 'function') {
    return new TextEncoder().encode(text).byteLength
  }
  return text.length
}

const readBoundedStreamBytes = async (
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<Uint8Array | null> => {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      const value = result.value
      if (!value || value.byteLength === 0) continue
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
    return null
  }
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

export const tapBoundedResponseJson = (
  response: Response,
  maxBytes: number,
  onJson: (json: unknown) => void
): void => {
  if (!response.ok) {
    return
  }
  const rawContentLength = response.headers?.get?.('content-length')
  if (rawContentLength !== null && rawContentLength !== undefined) {
    const contentLength = Number(rawContentLength)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return
    }
  }
  let cloned: Response
  try {
    cloned = response.clone()
  } catch {
    // Ignore non-cloneable responses.
    return
  }
  void (async () => {
    try {
      if (cloned.body && typeof cloned.body.getReader === 'function') {
        const bytes = await readBoundedStreamBytes(cloned.body, maxBytes)
        if (!bytes) return
        const text = new TextDecoder().decode(bytes)
        onJson(JSON.parse(text))
        return
      }
      if (typeof cloned.arrayBuffer === 'function') {
        const buffer = await cloned.arrayBuffer()
        if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) {
          return
        }
        const text = new TextDecoder().decode(buffer)
        onJson(JSON.parse(text))
        return
      }
      if (typeof cloned.text === 'function') {
        const text = await cloned.text()
        if (!text || text.length > maxBytes || getUtf8ByteLength(text) > maxBytes) {
          return
        }
        onJson(JSON.parse(text))
        return
      }
      if (typeof cloned.json === 'function') {
        const json = await cloned.json()
        const serialized = JSON.stringify(json)
        if (
          !serialized ||
          serialized.length > maxBytes ||
          getUtf8ByteLength(serialized) > maxBytes
        ) {
          return
        }
        onJson(json)
      }
    } catch {
      // Ignore unreadable or non-JSON responses.
    }
  })()
}

export const tapBoundedResponseBytes = (
  response: Response,
  maxBytes: number,
  onBytes: (bytes: Uint8Array) => void
): void => {
  if (!response.ok) {
    return
  }
  const rawContentLength = response.headers?.get?.('content-length')
  if (rawContentLength !== null && rawContentLength !== undefined) {
    const contentLength = Number(rawContentLength)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      return
    }
  }
  let cloned: Response
  try {
    cloned = response.clone()
  } catch {
    return
  }
  void (async () => {
    try {
      if (cloned.body && typeof cloned.body.getReader === 'function') {
        const bytes = await readBoundedStreamBytes(cloned.body, maxBytes)
        if (bytes) {
          onBytes(bytes)
        }
        return
      }
      if (typeof cloned.arrayBuffer === 'function') {
        const buffer = await cloned.arrayBuffer()
        if (buffer.byteLength > 0 && buffer.byteLength <= maxBytes) {
          onBytes(new Uint8Array(buffer))
        }
      }
    } catch {
      // Ignore unreadable binary responses.
    }
  })()
}

export const isSpotifyAccessTokenUrl = (
  parsedUrl: URL,
  playerHostname: string = __PLAYER_HOSTNAME__
): boolean => {
  const host = parsedUrl.hostname.toLowerCase()
  const path = parsedUrl.pathname
  return (
    parsedUrl.protocol === 'https:' &&
    parsedUrl.port === '' &&
    host === playerHostname.toLowerCase() &&
    (path === '/api/token' || path === '/get_access_token')
  )
}

export const isSpotifyClientTokenUrl = (parsedUrl: URL): boolean =>
  parsedUrl.protocol === 'https:' &&
  parsedUrl.port === '' &&
  parsedUrl.hostname.toLowerCase() === 'clienttoken.spotify.com' &&
  parsedUrl.pathname === '/v1/clienttoken'

export const extractDealerWsAccessToken = (rawUrl: string | URL): string | null => {
  try {
    const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl))
    const token = parsed.searchParams.get('access_token')
    if (
      typeof token === 'string' &&
      token.length >= 10 &&
      token.length <= 4096 &&
      !/[\s\r\n\0]/.test(token)
    ) {
      return token
    }
    return null
  } catch {
    return null
  }
}

const COLOR_LYRICS_TRACK_RE = /\/color-lyrics\/v2\/track\/([A-Za-z0-9]+)(?:\/|$)/

export const extractLyricsTrackUri = (pathname: string): string | null => {
  const match = COLOR_LYRICS_TRACK_RE.exec(pathname)
  return match ? `spotify:track:${match[1]}` : null
}

export const ensureRightSidebarNowPlayingView = (
  storage: Pick<Storage, 'length' | 'key' | 'setItem'> | undefined
): void => {
  if (!storage) {
    return
  }
  try {
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i)
      if (key && key.endsWith(':ui.right_sidebar_content')) {
        storage.setItem(key, '"now_playing_view"')
      }
    }
  } catch {
    // Best-effort sidebar state guard.
  }
}

export type DealerStatusEvent = 'open' | 'activity' | 'close'

export type DealerStatusPayload = {
  event: DealerStatusEvent
  openCount: number
  code?: number
  wasClean?: boolean
}

export type ConnectStateErrorPayload = {
  status: number
  method?: string
}

export type PreloadIpcSender = {
  send: (channel: string, ...args: unknown[]) => void
}

export const isSpotifyPlayerLocation = (
  rawHref: string | undefined,
  playerHostname: string = __PLAYER_HOSTNAME__
): boolean => {
  if (!rawHref) {
    return false
  }
  try {
    const parsed = new URL(rawHref)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.toLowerCase() === playerHostname.toLowerCase() &&
      parsed.port === ''
    )
  } catch {
    return false
  }
}

export const extractRequestUrl = (input: RequestInfo | URL | undefined): string | undefined => {
  if (typeof input === 'string') {
    return input
  }
  if (input instanceof URL) {
    return input.href
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.url
  }
  return undefined
}

export const extractRequestMethod = (
  input: RequestInfo | URL | undefined,
  init?: RequestInit
): string => {
  if (typeof init?.method === 'string' && init.method.trim()) {
    return init.method.trim().toUpperCase()
  }
  if (
    typeof Request !== 'undefined' &&
    input instanceof Request &&
    typeof input.method === 'string'
  ) {
    const trimmed = input.method.trim()
    if (trimmed) {
      return trimmed.toUpperCase()
    }
  }
  return 'GET'
}

export const isAbortError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') {
    return false
  }
  return (error as { name?: unknown }).name === 'AbortError'
}

export const parseSpotifyHttpsUrl = (
  rawUrl: string,
  baseHref: string = 'https://open.spotify.com/'
): URL | null => {
  try {
    const parsed = new URL(rawUrl, baseHref)
    if (parsed.protocol !== 'https:') {
      return null
    }
    const host = parsed.hostname.toLowerCase()
    if (host === 'spotify.com' || host.endsWith('.spotify.com')) {
      return parsed
    }
    return null
  } catch {
    return null
  }
}

export const createDealerWsHostMatcher = (
  pattern: string = __WEBSOCKET_HOSTNAME_PARTIAL__
): ((rawUrl: string | URL) => boolean) => {
  const wsHostRegExp = new RegExp(pattern, 'i')
  return (rawUrl: string | URL): boolean => {
    try {
      const parsed = rawUrl instanceof URL ? rawUrl : new URL(String(rawUrl))
      if (parsed.protocol !== 'wss:') {
        return false
      }
      const host = parsed.hostname.toLowerCase()
      return (host === 'spotify.com' || host.endsWith('.spotify.com')) && wsHostRegExp.test(host)
    } catch {
      return false
    }
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

export const handleSpotifyJsonByPath = (
  pathname: string,
  json: unknown,
  ipc: PreloadIpcSender,
  timing?: { startTimestamp: number; requestDuration: number }
): boolean => {
  if (!isRecord(json)) {
    return false
  }

  if (pathname.includes('/pathfinder/v2/query')) {
    let emitted = false
    const data = json.data
    if (isRecord(data)) {
      if ('tracks' in data && Array.isArray(data.tracks)) {
        ipc.send('spotify-track-data-v2', data.tracks)
        emitted = true
      }
      if ('episodes' in data && Array.isArray(data.episodes)) {
        ipc.send('spotify-episode-data-v2', data.episodes)
        emitted = true
      }
      const trackUnion = data.trackUnion
      if (isRecord(trackUnion) && typeof trackUnion.uri === 'string' && 'canvas' in trackUnion) {
        if (isRecord(trackUnion.canvas)) {
          ipc.send('spotify-canvas-data', trackUnion)
          emitted = true
        } else if (trackUnion.canvas === null) {
          ipc.send('spotify-canvas-data', { uri: trackUnion.uri, canvas: null })
          emitted = true
        }
      }
    }
    return emitted
  }

  if (pathname.includes('/v1/tracks')) {
    if (json.tracks) {
      ipc.send('spotify-track-data', json.tracks)
      return true
    }
    return false
  }

  if (pathname.includes('/connect-state/v1')) {
    const cluster = isRecord(json.cluster)
      ? json.cluster
      : 'active_device_id' in json || 'devices' in json || 'not_playing_since_timestamp' in json
        ? json
        : undefined
    const playerState = json.player_state ?? cluster?.player_state
    if (playerState) {
      ipc.send('spotify-player-state', playerState, cluster, 'http')
      return true
    } else if (cluster) {
      ipc.send('spotify-cluster-data', cluster, 'http')
      return true
    }
    return false
  }

  if (pathname.includes('/melody/v1/time') && timing) {
    const serverTimestamp = json.timestamp
    if (
      typeof serverTimestamp === 'number' &&
      Number.isFinite(serverTimestamp) &&
      serverTimestamp > MIN_VALID_SERVER_TIMESTAMP_MS &&
      Number.isFinite(timing.startTimestamp) &&
      Number.isFinite(timing.requestDuration) &&
      timing.requestDuration >= 0 &&
      timing.requestDuration <= MAX_TIME_SYNC_RTT_MS
    ) {
      const expectedServerTimestamp = timing.startTimestamp + timing.requestDuration * 0.5
      const timestampDrift = Math.round(expectedServerTimestamp - serverTimestamp)
      if (Number.isFinite(timestampDrift)) {
        ipc.send('set-system-clock-offset', timestampDrift)
        return true
      }
    }
  }
  return false
}

const dispatchDealerClusterPayload = (payload: unknown, ipc: PreloadIpcSender): void => {
  if (!isRecord(payload)) {
    return
  }
  const cluster = isRecord(payload.cluster) ? payload.cluster : undefined
  const player_state = cluster?.player_state
  if (player_state) {
    ipc.send('spotify-player-state', player_state, cluster, 'ws')
  } else if (cluster) {
    ipc.send('spotify-cluster-data', cluster, 'ws')
  }
}

const isGzipEncodedHeaders = (headers: unknown): boolean => {
  if (!isRecord(headers)) {
    return false
  }
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase()
    if (
      (lower === 'transfer-encoding' || lower === 'content-encoding') &&
      typeof value === 'string' &&
      value.toLowerCase().includes('gzip')
    ) {
      return true
    }
  }
  return false
}

const decompressBase64GzipJson = async (
  base64Payload: string,
  maxBytes: number = MAX_PASSIVE_EXTENDED_METADATA_BYTES
): Promise<unknown> => {
  if (typeof DecompressionStream !== 'function' || typeof atob !== 'function') {
    return null
  }
  const maxEncodedLength = Math.ceil(((maxBytes + 65_536) * 4) / 3)
  if (base64Payload.length > maxEncodedLength) {
    return null
  }
  try {
    const binary = atob(base64Payload)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
    const decompressed = await readBoundedStreamBytes(stream, maxBytes)
    if (!decompressed) {
      return null
    }
    const text = new TextDecoder().decode(decompressed)
    return JSON.parse(text)
  } catch {
    return null
  }
}

let dealerDispatchChain: Promise<void> = Promise.resolve()
let pendingDispatchCount = 0

const enqueueDealerDispatch = (task: () => Promise<void> | void) => {
  pendingDispatchCount += 1
  dealerDispatchChain = dealerDispatchChain
    .then(task)
    .catch(() => {
      // Never poison the dispatch queue if a single payload fails decompression or parsing.
    })
    .finally(() => {
      pendingDispatchCount = Math.max(0, pendingDispatchCount - 1)
    })
}

export const handleDealerMessageData = (data: unknown, ipc: PreloadIpcSender): void => {
  if (typeof data !== 'string') {
    return
  }
  try {
    const json = JSON.parse(data)
    if (!isRecord(json)) {
      return
    }
    if (typeof json.type === 'string' && json.type !== 'message') {
      return
    }
    const payloads = Array.isArray(json.payloads) ? json.payloads : []
    const isGzip = isGzipEncodedHeaders(json.headers)

    for (const payload of payloads) {
      if (isRecord(payload)) {
        if (pendingDispatchCount > 0) {
          enqueueDealerDispatch(() => dispatchDealerClusterPayload(payload, ipc))
        } else {
          dispatchDealerClusterPayload(payload, ipc)
        }
      } else if (typeof payload === 'string') {
        if (isGzip) {
          // Start decompression immediately while serializing IPC emission in strict arrival order.
          const decodedPromise = decompressBase64GzipJson(payload)
          enqueueDealerDispatch(async () => {
            const decoded = await decodedPromise
            dispatchDealerClusterPayload(decoded, ipc)
          })
        } else {
          let parsed: unknown
          try {
            parsed = JSON.parse(payload)
          } catch {
            // Ignore non-JSON string payloads.
            continue
          }
          if (pendingDispatchCount > 0) {
            enqueueDealerDispatch(() => dispatchDealerClusterPayload(parsed, ipc))
          } else {
            dispatchDealerClusterPayload(parsed, ipc)
          }
        }
      }
    }
  } catch (e) {
    console.error(e)
  }
}

/**
 * Prevent Spotify's hidden observer window from attempting DRM-protected audio playback.
 *
 * Harmony's startup EME probe only checks `requestMediaKeySystemAccess` / `createMediaKeys` /
 * `createSession` and never calls `HTMLMediaElement.prototype.setMediaKeys`. Rejecting non-null
 * `setMediaKeys` attachments causes Harmony to treat an accidental transfer onto Spotilocal's
 * hidden player as an unrecoverable EME attach error — skipping 0 tracks and deregistering the
 * hidden playback target via stock `DELETE /track-playback/v1/devices/<id>` while leaving the
 * `hobs_` Connect state observer active. Unencrypted Canvas `<video>` elements never call
 * `setMediaKeys`, and `setMediaKeys(null)` teardown passes through untouched.
 */
export const disableProtectedMediaPlayback = <T>(
  mediaElementProto: { setMediaKeys?: (mediaKeys: T | null) => Promise<void> } | undefined
): void => {
  if (!mediaElementProto || typeof mediaElementProto.setMediaKeys !== 'function') {
    return
  }
  const originalSetMediaKeys = mediaElementProto.setMediaKeys
  mediaElementProto.setMediaKeys = function (mediaKeys: T | null) {
    if (mediaKeys == null) {
      return originalSetMediaKeys.call(this, mediaKeys)
    }
    const error =
      typeof DOMException !== 'undefined'
        ? new DOMException(
            'Encrypted media playback is disabled in Spotilocal observer window',
            'NotSupportedError'
          )
        : new Error('Encrypted media playback is disabled in Spotilocal observer window')
    return Promise.reject(error)
  }
}
