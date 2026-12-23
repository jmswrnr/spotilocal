import { ipcRenderer } from 'electron'
import {
  createDealerWsHostMatcher,
  DEALER_ACTIVITY_THROTTLE_MS,
  disableProtectedMediaPlayback,
  ensureRightSidebarNowPlayingView,
  extractDealerWsAccessToken,
  extractLyricsTrackUri,
  extractRequestMethod,
  extractRequestUrl,
  handleDealerMessageData,
  handleSpotifyJsonByPath,
  isAbortError,
  isSpotifyAccessTokenUrl,
  isSpotifyClientTokenUrl,
  isSpotifyPlayerLocation,
  MAX_AUTH_TOKEN_BYTES,
  MAX_PASSIVE_EXTENDED_METADATA_BYTES,
  MAX_PASSIVE_LYRICS_BYTES,
  MAX_TIME_SYNC_RTT_MS,
  MAX_WALL_CLOCK_JUMP_MS,
  MIN_VALID_SERVER_TIMESTAMP_MS,
  parseSpotifyHttpsUrl,
  tapBoundedResponseBytes,
  tapBoundedResponseJson
} from './helpers'

const tapResponseJson = (response: Response, onJson: (json: unknown) => void) => {
  if (!response.ok) {
    return
  }
  try {
    const cloned = response.clone()
    void cloned
      .json()
      .then(onJson)
      .catch(() => {})
  } catch {
    // Ignore non-cloneable or non-JSON responses.
  }
}

const tapResponseBytes = (
  response: Response,
  maxBytes: number,
  onBytes: (bytes: Uint8Array) => void
) => {
  if (!response.ok) {
    return
  }
  const contentLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return
  }
  try {
    const cloned = response.clone()
    void cloned
      .arrayBuffer()
      .then((buffer) => {
        if (buffer.byteLength > 0 && buffer.byteLength <= maxBytes) {
          onBytes(new Uint8Array(buffer))
        }
      })
      .catch(() => {})
  } catch {
    // Ignore non-cloneable or unreadable binary responses.
  }
}

if (isSpotifyPlayerLocation(window.location?.href)) {
  try {
    // Delete all IndexedDB databases on the Spotify player origin so cached queries
    // are fetched fresh and observed by our response hooks.
    indexedDB
      .databases()
      .then((databases) => {
        databases.forEach((db) => {
          if (db.name) {
            indexedDB.deleteDatabase(db.name)
          }
        })
      })
      .catch(() => {})
  } catch {
    // IndexedDB cleanup is best-effort.
  }

  ensureRightSidebarNowPlayingView(typeof localStorage !== 'undefined' ? localStorage : undefined)
  disableProtectedMediaPlayback(
    typeof HTMLMediaElement !== 'undefined' ? HTMLMediaElement.prototype : undefined
  )

  let latestTimeSyncSeq = 0

  if (window.fetch.toString().includes('native')) {
    const superFetch = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const rawUrl = extractRequestUrl(args?.[0])
      const parsedUrl = rawUrl ? parseSpotifyHttpsUrl(rawUrl, window.location.href) : null
      const pathname = parsedUrl?.pathname
      if (parsedUrl && pathname) {
        if (isSpotifyAccessTokenUrl(parsedUrl)) {
          const response = await superFetch(...args)
          if (response.ok) {
            const rawDateHeader = response.headers?.get?.('date') ?? null
            const parsedServerDate = rawDateHeader ? Date.parse(rawDateHeader) : NaN
            const serverDateMs =
              Number.isFinite(parsedServerDate) && parsedServerDate > MIN_VALID_SERVER_TIMESTAMP_MS
                ? parsedServerDate
                : null
            tapBoundedResponseJson(response, MAX_AUTH_TOKEN_BYTES, (json) => {
              if (!json || typeof json !== 'object' || Array.isArray(json)) {
                return
              }
              const rec = json as Record<string, unknown>
              if (rec.isAnonymous !== false) {
                return
              }
              const accessToken = rec.accessToken
              const expiresAtMs = rec.accessTokenExpirationTimestampMs
              if (
                typeof accessToken === 'string' &&
                accessToken.length >= 10 &&
                accessToken.length <= 4096 &&
                !/[\s\r\n\0]/.test(accessToken) &&
                typeof expiresAtMs === 'number' &&
                Number.isFinite(expiresAtMs) &&
                expiresAtMs > MIN_VALID_SERVER_TIMESTAMP_MS
              ) {
                ipcRenderer.send('spotify-session-token', {
                  accessToken,
                  expiresAtMs,
                  serverDateMs
                })
              }
            })
          }
          return response
        }

        if (isSpotifyClientTokenUrl(parsedUrl)) {
          const response = await superFetch(...args)
          if (response.ok) {
            const receivedAtMs = Date.now()
            const contentType = response.headers?.get?.('content-type') ?? ''
            tapBoundedResponseBytes(response, MAX_AUTH_TOKEN_BYTES, (bytes) => {
              ipcRenderer.send('spotify-client-token', {
                contentType,
                body: bytes,
                receivedAtMs
              })
            })
          }
          return response
        }

        if (pathname.includes('/pathfinder/v2/query') || pathname.includes('/v1/tracks')) {
          const response = await superFetch(...args)
          tapResponseJson(response, (json) => {
            handleSpotifyJsonByPath(pathname, json, ipcRenderer)
          })
          return response
        }

        if (pathname.includes('/connect-state/v1')) {
          const method = extractRequestMethod(args?.[0], args?.[1])
          let response: Response
          try {
            response = await superFetch(...args)
          } catch (error) {
            if (method !== 'DELETE' && !isAbortError(error)) {
              ipcRenderer.send('spotify-connect-state-error', { status: 0, method })
            }
            throw error
          }
          if (!response.ok) {
            if (method !== 'DELETE') {
              ipcRenderer.send('spotify-connect-state-error', {
                status: response.status,
                method
              })
            }
          } else {
            tapResponseJson(response, (json) => {
              const emitted = handleSpotifyJsonByPath(pathname, json, ipcRenderer)
              if (!emitted && method !== 'DELETE' && response.status !== 204) {
                ipcRenderer.send('spotify-connect-state-unexpected', {
                  status: response.status,
                  method
                })
              }
            })
          }
          return response
        }

        if (pathname.includes('/extended-metadata/v0/extended-metadata')) {
          const response = await superFetch(...args)
          tapResponseBytes(response, MAX_PASSIVE_EXTENDED_METADATA_BYTES, (bytes) => {
            ipcRenderer.send('spotify-extended-metadata', bytes)
          })
          return response
        }

        const lyricsTrackUri = extractLyricsTrackUri(pathname)
        if (lyricsTrackUri) {
          const response = await superFetch(...args)
          if (response.ok) {
            tapBoundedResponseJson(response, MAX_PASSIVE_LYRICS_BYTES, (json) => {
              ipcRenderer.send('spotify-lyrics-data', {
                trackUri: lyricsTrackUri,
                status: response.status,
                payload: json
              })
            })
          } else if (response.status === 404) {
            ipcRenderer.send('spotify-lyrics-data', {
              trackUri: lyricsTrackUri,
              status: 404,
              payload: null
            })
          }
          return response
        }

        if (pathname.includes('/melody/v1/time')) {
          const requestSeq = ++latestTimeSyncSeq
          const startTimestamp = Date.now()
          const hasPerfNow =
            typeof performance !== 'undefined' && typeof performance.now === 'function'
          const startMono = hasPerfNow ? performance.now() : startTimestamp
          const response = await superFetch(...args)
          const endTimestamp = Date.now()
          const endMono = hasPerfNow ? performance.now() : endTimestamp
          const wallDuration = endTimestamp - startTimestamp
          const monotonicDuration = endMono - startMono
          const clockJumpDetected =
            Math.abs(wallDuration - monotonicDuration) > MAX_WALL_CLOCK_JUMP_MS

          if (
            response.ok &&
            !clockJumpDetected &&
            monotonicDuration >= 0 &&
            monotonicDuration <= MAX_TIME_SYNC_RTT_MS
          ) {
            tapResponseJson(response, (json) => {
              if (requestSeq !== latestTimeSyncSeq) {
                return
              }
              handleSpotifyJsonByPath(pathname, json, ipcRenderer, {
                startTimestamp,
                requestDuration: monotonicDuration
              })
            })
          }
          return response
        }
      }

      return await superFetch(...args)
    }
  }

  const isSpotifyDealerWsUrl = createDealerWsHostMatcher(__WEBSOCKET_HOSTNAME_PARTIAL__)
  const activeDealerSockets = new Set<WebSocket>()
  let lastDealerActivitySentAt = 0

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      ipcRenderer.send('spotify-network-online')
    })
  }

  if (window.WebSocket.toString().includes('native')) {
    const NativeWebSocket = window.WebSocket
    window.WebSocket = class extends NativeWebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args)
        const url = args[0]
        if (isSpotifyDealerWsUrl(url)) {
          this.addEventListener(
            'open',
            () => {
              activeDealerSockets.add(this)
              ipcRenderer.send('spotify-logged-in')
              const wsAccessToken = extractDealerWsAccessToken(url)
              if (wsAccessToken) {
                ipcRenderer.send('spotify-dealer-token', wsAccessToken)
              }
              ipcRenderer.send('spotify-dealer-status', {
                event: 'open',
                openCount: activeDealerSockets.size
              })
            },
            { once: true }
          )
          this.addEventListener('message', (event: MessageEvent) => {
            const now = Date.now()
            if (now - lastDealerActivitySentAt >= DEALER_ACTIVITY_THROTTLE_MS) {
              lastDealerActivitySentAt = now
              ipcRenderer.send('spotify-dealer-status', {
                event: 'activity',
                openCount: activeDealerSockets.size
              })
            }
            handleDealerMessageData(event.data, ipcRenderer)
          })
          this.addEventListener(
            'close',
            (event: CloseEvent) => {
              activeDealerSockets.delete(this)
              const payload: {
                event: 'close'
                openCount: number
                code?: number
                wasClean?: boolean
              } = {
                event: 'close',
                openCount: activeDealerSockets.size
              }
              if (typeof event?.code === 'number' && Number.isFinite(event.code)) {
                payload.code = event.code
              }
              if (typeof event?.wasClean === 'boolean') {
                payload.wasClean = event.wasClean
              }
              ipcRenderer.send('spotify-dealer-status', payload)
            },
            { once: true }
          )
        }
      }
    }
  }
}
