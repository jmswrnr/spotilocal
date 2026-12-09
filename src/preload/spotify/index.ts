import { ipcRenderer } from 'electron'
import {
  createDealerWsHostMatcher,
  DEALER_ACTIVITY_THROTTLE_MS,
  extractRequestUrl,
  handleDealerMessageData,
  handleSpotifyJsonByPath,
  isSpotifyPlayerLocation,
  MAX_TIME_SYNC_RTT_MS,
  MAX_WALL_CLOCK_JUMP_MS,
  parseSpotifyHttpsUrl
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

  let latestTimeSyncSeq = 0

  if (window.fetch.toString().includes('native')) {
    const superFetch = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const rawUrl = extractRequestUrl(args?.[0])
      const parsedUrl = rawUrl ? parseSpotifyHttpsUrl(rawUrl, window.location.href) : null
      const pathname = parsedUrl?.pathname
      if (pathname) {
        if (
          pathname.includes('/pathfinder/v2/query') ||
          pathname.includes('/v1/tracks') ||
          pathname.includes('/connect-state/v1')
        ) {
          const response = await superFetch(...args)
          tapResponseJson(response, (json) => {
            handleSpotifyJsonByPath(pathname, json, ipcRenderer)
          })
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
            () => {
              activeDealerSockets.delete(this)
              ipcRenderer.send('spotify-dealer-status', {
                event: 'close',
                openCount: activeDealerSockets.size
              })
            },
            { once: true }
          )
        }
      }
    }
  }
}
