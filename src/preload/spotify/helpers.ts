export const MAX_TIME_SYNC_RTT_MS = 5_000
export const MAX_WALL_CLOCK_JUMP_MS = 100
export const MIN_VALID_SERVER_TIMESTAMP_MS = 1_577_836_800_000 // 2020-01-01T00:00:00Z
export const DEALER_ACTIVITY_THROTTLE_MS = 10_000

export type DealerStatusEvent = 'open' | 'activity' | 'close'

export type DealerStatusPayload = {
  event: DealerStatusEvent
  openCount: number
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
): void => {
  if (!isRecord(json)) {
    return
  }

  if (pathname.includes('/pathfinder/v2/query')) {
    const data = json.data
    if (isRecord(data)) {
      if ('tracks' in data && Array.isArray(data.tracks)) {
        ipc.send('spotify-track-data-v2', data.tracks)
      }
      const trackUnion = data.trackUnion
      if (isRecord(trackUnion) && trackUnion.canvas && trackUnion.uri) {
        ipc.send('spotify-canvas-data', trackUnion)
      }
    }
    return
  }

  if (pathname.includes('/v1/tracks')) {
    if (json.tracks) {
      ipc.send('spotify-track-data', json.tracks)
    }
    return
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
    } else if (cluster) {
      ipc.send('spotify-cluster-data', cluster, 'http')
    }
    return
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
      }
    }
  }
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

const decompressBase64GzipJson = async (base64Payload: string): Promise<unknown> => {
  if (typeof DecompressionStream !== 'function' || typeof atob !== 'function') {
    return null
  }
  const binary = atob(base64Payload)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  const text = await new Response(stream).text()
  return JSON.parse(text)
}

let dealerDispatchChain: Promise<void> = Promise.resolve()
let inFlightGzipPayloads = 0

const enqueueDealerDispatch = (task: () => Promise<void> | void) => {
  dealerDispatchChain = dealerDispatchChain.then(task).catch(() => {
    // Never poison the dispatch queue if a single payload fails decompression or parsing.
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
        if (inFlightGzipPayloads > 0) {
          enqueueDealerDispatch(() => dispatchDealerClusterPayload(payload, ipc))
        } else {
          dispatchDealerClusterPayload(payload, ipc)
        }
      } else if (typeof payload === 'string') {
        if (isGzip) {
          inFlightGzipPayloads += 1
          // Start decompression immediately while serializing IPC emission in strict arrival order.
          const decodedPromise = decompressBase64GzipJson(payload)
          enqueueDealerDispatch(async () => {
            try {
              const decoded = await decodedPromise
              dispatchDealerClusterPayload(decoded, ipc)
            } finally {
              inFlightGzipPayloads = Math.max(0, inFlightGzipPayloads - 1)
            }
          })
        } else {
          let parsed: unknown
          try {
            parsed = JSON.parse(payload)
          } catch {
            // Ignore non-JSON string payloads.
            continue
          }
          if (inFlightGzipPayloads > 0) {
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
