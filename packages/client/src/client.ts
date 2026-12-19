import {
  applySpotilocalMessage,
  decodeSpotilocalMeta,
  getPlaybackFrame,
  parseSpotilocalMessage,
  type SpotilocalPlaybackFrame,
  type SpotilocalPlaybackFrameOptions
} from './helpers.js'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalHealthResponse,
  type SpotilocalMetaField,
  type SpotilocalMetaFieldSpec,
  type SpotilocalMetaScope,
  type SpotilocalState
} from './types.js'

export type SpotilocalConnectionStatus = 'disconnected' | 'connecting' | 'connected'

export type SpotilocalClientErrorCode =
  'incompatible_version' | 'invalid_message' | 'socket_error' | 'no_websocket' | 'http_error'

export class SpotilocalClientError extends Error {
  public readonly status?: number

  constructor(
    public readonly code: SpotilocalClientErrorCode,
    message: string,
    public readonly cause?: unknown,
    status?: number
  ) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'SpotilocalClientError'
    if (status !== undefined) {
      this.status = status
    }
  }
}

export interface SpotilocalWebSocketLike {
  readyState: number
  binaryType?: string
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'close', listener: () => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type SpotilocalWebSocketConstructor = new (url: string) => SpotilocalWebSocketLike

export interface SpotilocalStateQueryOptions {
  /** Include Mix/Crossfade transition data (default `true`; set `false` to opt out). */
  transitions?: boolean
  /** Opt in to Spotify Mix `curves` and `effects` polylines on `transition` (default `false`). */
  curves?: boolean
  /** Opt in to upcoming `queue` items: `false`/`0` (default), `true` (`5` items), or `1..20`. */
  queue?: boolean | number
  /** Opt in to recently played `previous` items: `false`/`0` (default), `true` (`5` items), or `1..20`. */
  previous?: boolean | number
  /**
   * Opt in to extended metadata (`state.meta`): `true` (all fields), array of field specs
   * (e.g. `['colors', 'audio', 'waveform:next', 'artist']`), or field-to-scope map.
   */
  meta?:
    | boolean
    | readonly SpotilocalMetaFieldSpec[]
    | Partial<Record<SpotilocalMetaField, boolean | SpotilocalMetaScope>>
  /** Downsample `waveform` and `vocals` to `1..4096` max-pooled bins on the server. */
  waveformBins?: number
}

export interface SpotilocalClientOptions extends SpotilocalStateQueryOptions {
  /** Full WebSocket URL (overrides `host` and `port`). */
  url?: string
  /** Hostname to connect to (default `'127.0.0.1'`). */
  host?: string
  /** Port to connect to (default `24872`). */
  port?: number
  /** Custom WebSocket constructor (e.g. `ws` on Node 20). Defaults to `globalThis.WebSocket`. */
  WebSocket?: SpotilocalWebSocketConstructor
  /** Automatically reconnect on close with exponential backoff (default `true`). */
  reconnect?: boolean
  /** Initial reconnect delay in ms (default `1000`). */
  reconnectMinDelayMs?: number
  /** Maximum reconnect delay in ms (default `15000`). */
  reconnectMaxDelayMs?: number
  /**
   * Maximum time in ms to wait for a socket to open and receive its initial `'state'` snapshot
   * before closing and reconnecting (default `10000`; pass `0` to disable).
   */
  connectTimeoutMs?: number
  /** Optional immediate state listener. */
  onState?: (state: SpotilocalState) => void
  /** Optional immediate connection status listener. */
  onStatusChange?: (status: SpotilocalConnectionStatus) => void
  /** Optional immediate error listener. */
  onError?: (error: SpotilocalClientError) => void
}

export interface SpotilocalSubscribeOptions {
  /**
   * When `true`, immediately invokes the listener with the last cached state even
   * while disconnected. Defaults to `false` (waits for a fresh live snapshot when disconnected;
   * always replays immediately when connected with a live snapshot).
   */
  replayStale?: boolean
}

export interface SpotilocalOnFrameOptions {
  /**
   * Fixed polling interval in ms (e.g. `250` for Node.js scripts or hardware controllers
   * where `requestAnimationFrame` is unavailable). When omitted, uses `requestAnimationFrame`
   * in browsers and emits only on state changes in non-browser runtimes.
   */
  intervalMs?: number
  /**
   * Normalized `[0, 1]` point during an active transition at which `frame.item` and
   * `frame.progress` switch from `from` to `to` (defaults to `0`, matching `state.current` 1:1).
   */
  switchAt?: number
}

export interface SpotilocalClient {
  connect(): void
  disconnect(): void
  /** Latest received `SpotilocalState` snapshot (retains last cached state across disconnects), or `null`. */
  getState(): SpotilocalState | null
  /**
   * Compute a live playback frame (`item`, `progress`, `transition`, etc.) from the active live
   * snapshot, or `null` when disconnected or before the first snapshot arrives.
   */
  getFrame(nowOrOptions?: number | SpotilocalPlaybackFrameOptions): SpotilocalPlaybackFrame | null
  getStatus(): SpotilocalConnectionStatus
  /**
   * Subscribe to discrete `SpotilocalState` updates. Replays immediately when connected with a
   * live snapshot; pass `{ replayStale: true }` to also replay cached state while disconnected.
   */
  subscribe(
    listener: (state: SpotilocalState) => void,
    options?: SpotilocalSubscribeOptions
  ): () => void
  /**
   * Subscribe to live playback frames (`item`, `progress`, `transition`).
   * Runs at 60fps via `requestAnimationFrame` in browsers (or every `options.intervalMs` ms in Node.js),
   * sleeps at 0% CPU when paused or disconnected, and returns an unsubscribe function.
   */
  onFrame(
    listener: (frame: SpotilocalPlaybackFrame, state: SpotilocalState) => void,
    options?: SpotilocalOnFrameOptions
  ): () => void
  onStatusChange(listener: (status: SpotilocalConnectionStatus) => void): () => void
  onError(listener: (error: SpotilocalClientError) => void): () => void
}

interface InternalFrameLoop {
  wake(): void
  stop(): void
}

const createInternalFrameLoop = (
  getState: () => SpotilocalState | null,
  subscribe: (listener: () => void) => () => void,
  onFrame: (frame: SpotilocalPlaybackFrame, state: SpotilocalState) => void,
  options?: SpotilocalOnFrameOptions
): InternalFrameLoop => {
  const intervalMs =
    typeof options?.intervalMs === 'number' &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : null
  const switchAt = options?.switchAt
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const emitOnce = (): SpotilocalState | null => {
    const state = getState()
    if (!state) {
      return null
    }
    const now = Date.now()
    const frame =
      switchAt !== undefined
        ? getPlaybackFrame(state, { switchAt, now })
        : getPlaybackFrame(state, now)
    try {
      onFrame(frame, state)
    } catch {
      // Isolate consumer frame callback exceptions so one faulty frame cannot kill the loop.
    }
    return getState()
  }

  const cancel = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const scheduleNext = (state: SpotilocalState | null) => {
    if (
      stopped ||
      rafId !== null ||
      timerId !== null ||
      !state?.isPlaying ||
      typeof state.lastUpdatedAt !== 'number' ||
      !Number.isFinite(state.lastUpdatedAt)
    ) {
      return
    }
    if (intervalMs !== null) {
      timerId = setTimeout(tick, intervalMs)
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    }
  }

  const tick = () => {
    rafId = null
    timerId = null
    if (stopped) {
      return
    }
    const state = emitOnce()
    scheduleNext(state)
  }

  let hasWoken = false
  const wake = () => {
    if (stopped) {
      return
    }
    hasWoken = true
    cancel()
    const state = emitOnce()
    scheduleNext(state)
  }

  const unsubscribe = subscribe(wake)
  if (!hasWoken) {
    wake()
  }

  return {
    wake,
    stop: () => {
      if (stopped) {
        return
      }
      stopped = true
      cancel()
      unsubscribe()
    }
  }
}

let cachedTextDecoder: TextDecoder | null = null
const getTextDecoder = (): TextDecoder => (cachedTextDecoder ??= new TextDecoder())

const decodeMessageData = (data: unknown): string | unknown => {
  if (typeof data === 'string') {
    return data
  }
  if (data instanceof ArrayBuffer) {
    return getTextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return getTextDecoder().decode(data)
  }
  return String(data)
}

const formatUrlHost = (host: string): string =>
  host.includes(':') && !host.startsWith('[') && !host.endsWith(']') ? `[${host}]` : host

const serializeMetaOption = (meta: SpotilocalStateQueryOptions['meta']): string | null => {
  if (!meta) {
    return null
  }
  if (meta === true) {
    return 'all'
  }
  if (Array.isArray(meta)) {
    const specs = meta.filter(
      (spec): spec is string => typeof spec === 'string' && spec.trim().length > 0
    )
    return specs.length > 0 ? specs.join(',') : null
  }
  if (typeof meta === 'object') {
    const specs: string[] = []
    for (const [field, value] of Object.entries(meta)) {
      if (value === true) {
        specs.push(field)
      } else if (typeof value === 'string' && value.trim().length > 0) {
        specs.push(`${field}:${value.trim()}`)
      }
    }
    return specs.length > 0 ? specs.join(',') : null
  }
  return null
}

const appendStateQueryParams = (baseUrl: string, options: SpotilocalStateQueryOptions): string => {
  const params: Array<[string, string]> = []
  if (options.transitions === false) {
    params.push(['transitions', 'false'])
  } else if (options.curves === true) {
    params.push(['curves', 'true'])
  }
  if (options.queue === true) {
    params.push(['queue', 'true'])
  } else if (typeof options.queue === 'number' && Number.isFinite(options.queue)) {
    const count = Math.min(20, Math.floor(options.queue))
    if (count >= 1) {
      params.push(['queue', String(count)])
    }
  }
  if (options.previous === true) {
    params.push(['previous', 'true'])
  } else if (typeof options.previous === 'number' && Number.isFinite(options.previous)) {
    const count = Math.min(20, Math.floor(options.previous))
    if (count >= 1) {
      params.push(['previous', String(count)])
    }
  }
  const serializedMeta = serializeMetaOption(options.meta)
  if (serializedMeta) {
    params.push(['meta', serializedMeta])
  }
  if (
    typeof options.waveformBins === 'number' &&
    Number.isFinite(options.waveformBins) &&
    options.waveformBins >= 1
  ) {
    params.push(['waveformBins', String(Math.min(4096, Math.floor(options.waveformBins)))])
  }
  if (params.length === 0) {
    return baseUrl
  }
  try {
    const parsed = new URL(baseUrl)
    for (const [k, v] of params) {
      if (!parsed.searchParams.has(k)) {
        parsed.searchParams.set(k, v)
      }
    }
    return parsed.toString()
  } catch {
    const sep = baseUrl.includes('?') ? '&' : '?'
    return `${baseUrl}${sep}${params.map(([k, v]) => `${k}=${v}`).join('&')}`
  }
}

export const createSpotilocalClient = (options: SpotilocalClientOptions = {}): SpotilocalClient => {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? SPOTILOCAL_DEFAULT_PORT
  const baseUrl = options.url ?? `ws://${formatUrlHost(host)}:${port}`
  const url = appendStateQueryParams(baseUrl, options)
  const reconnect = options.reconnect ?? true
  const minDelay =
    typeof options.reconnectMinDelayMs === 'number' &&
    Number.isFinite(options.reconnectMinDelayMs) &&
    options.reconnectMinDelayMs > 0
      ? options.reconnectMinDelayMs
      : 1000
  const maxDelay =
    typeof options.reconnectMaxDelayMs === 'number' &&
    Number.isFinite(options.reconnectMaxDelayMs) &&
    options.reconnectMaxDelayMs >= minDelay
      ? options.reconnectMaxDelayMs
      : Math.max(minDelay, 15000)
  const connectTimeoutMs =
    options.connectTimeoutMs === 0
      ? 0
      : typeof options.connectTimeoutMs === 'number' &&
          Number.isFinite(options.connectTimeoutMs) &&
          options.connectTimeoutMs > 0
        ? options.connectTimeoutMs
        : 10_000

  const stateListeners = new Set<(state: SpotilocalState) => void>()
  const statusListeners = new Set<(status: SpotilocalConnectionStatus) => void>()
  const errorListeners = new Set<(error: SpotilocalClientError) => void>()
  const frameLoops = new Set<InternalFrameLoop>()

  if (options.onState) stateListeners.add(options.onState)
  if (options.onStatusChange) statusListeners.add(options.onStatusChange)
  if (options.onError) errorListeners.add(options.onError)

  let currentState: SpotilocalState | null = null
  let hasLiveSnapshot = false
  let status: SpotilocalConnectionStatus = 'disconnected'
  let socket: SpotilocalWebSocketLike | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let shouldStayConnected = false

  const pauseFrameLoops = () => {
    for (const loop of [...frameLoops]) {
      loop.wake()
    }
  }

  const notifyListeners = <T>(listeners: Set<(value: T) => void>, value: T) => {
    for (const listener of [...listeners]) {
      try {
        listener(value)
      } catch {
        // Isolate consumer callback exceptions so one faulty listener cannot
        // starve other subscribers or break the reconnect lifecycle.
      }
    }
  }

  const setStatus = (next: SpotilocalConnectionStatus) => {
    if (status === next) return
    status = next
    notifyListeners(statusListeners, next)
  }

  const emitError = (error: SpotilocalClientError) => {
    notifyListeners(errorListeners, error)
  }

  const emitState = (next: SpotilocalState) => {
    notifyListeners(stateListeners, next)
  }

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const scheduleReconnect = () => {
    if (!reconnect || !shouldStayConnected || socket !== null) {
      return
    }
    clearReconnectTimer()
    const baseDelay = Math.min(maxDelay, minDelay * Math.pow(2, attempt))
    const delay = Math.max(1, Math.round(baseDelay * (0.5 + 0.5 * Math.random())))
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openSocket()
    }, delay)
  }

  const startConnectTimer = (ws: SpotilocalWebSocketLike) => {
    if (connectTimeoutMs <= 0) {
      return
    }
    clearConnectTimer()
    connectTimer = setTimeout(() => {
      connectTimer = null
      if (socket !== ws || !shouldStayConnected || hasLiveSnapshot) {
        return
      }
      socket = null
      hasLiveSnapshot = false
      pauseFrameLoops()
      try {
        ws.close()
      } catch {
        // Ignore errors from closing an unresponsive socket.
      }
      setStatus('disconnected')
      emitError(
        new SpotilocalClientError(
          'socket_error',
          `WebSocket connection timed out after ${connectTimeoutMs}ms on ${url}`
        )
      )
      scheduleReconnect()
    }, connectTimeoutMs)
  }

  const openSocket = () => {
    if (!shouldStayConnected || socket !== null) {
      return
    }
    const WS =
      options.WebSocket ??
      (globalThis.WebSocket as unknown as SpotilocalWebSocketConstructor | undefined)
    if (!WS) {
      emitError(
        new SpotilocalClientError(
          'no_websocket',
          'No WebSocket implementation found. Pass `WebSocket` (e.g. from `ws`) in options.'
        )
      )
      setStatus('disconnected')
      return
    }

    setStatus('connecting')
    // A synchronous onStatusChange('connecting') listener may have called disconnect() or connect().
    if (!shouldStayConnected || socket !== null) {
      return
    }
    let ws: SpotilocalWebSocketLike
    try {
      ws = new WS(url)
      try {
        ws.binaryType = 'arraybuffer'
      } catch {
        // Ignore read-only or unsupported binaryType on custom WebSocket implementations.
      }
    } catch (cause) {
      setStatus('disconnected')
      emitError(new SpotilocalClientError('socket_error', `Failed to connect to ${url}`, cause))
      if (shouldStayConnected && socket === null) {
        scheduleReconnect()
      }
      return
    }

    socket = ws
    hasLiveSnapshot = false
    startConnectTimer(ws)

    ws.addEventListener('open', () => {
      if (socket !== ws) return
      setStatus('connected')
    })

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return
      const result = parseSpotilocalMessage(decodeMessageData(event.data))
      if (!result.ok) {
        if (result.reason === 'incompatible_version') {
          clearConnectTimer()
        }
        emitError(
          new SpotilocalClientError(
            result.reason === 'incompatible_version' ? 'incompatible_version' : 'invalid_message',
            result.message
          )
        )
        return
      }
      const nextState = applySpotilocalMessage(
        hasLiveSnapshot ? currentState : null,
        result.message
      )
      if (!nextState) {
        emitError(
          new SpotilocalClientError(
            'invalid_message',
            'Received patch message before initial state snapshot'
          )
        )
        return
      }
      if (result.message.command === 'state') {
        clearConnectTimer()
        attempt = 0
      }
      hasLiveSnapshot = true
      currentState = nextState
      emitState(currentState)
    })

    ws.addEventListener('error', (event) => {
      if (socket !== ws) return
      emitError(new SpotilocalClientError('socket_error', `WebSocket error on ${url}`, event))
    })

    ws.addEventListener('close', () => {
      if (socket !== ws) return
      clearConnectTimer()
      socket = null
      hasLiveSnapshot = false
      pauseFrameLoops()
      setStatus('disconnected')
      scheduleReconnect()
    })
  }

  const connect = () => {
    shouldStayConnected = true
    if (socket) {
      return
    }
    clearReconnectTimer()
    openSocket()
  }

  const disconnect = () => {
    shouldStayConnected = false
    hasLiveSnapshot = false
    clearConnectTimer()
    clearReconnectTimer()
    attempt = 0
    pauseFrameLoops()
    const active = socket
    socket = null
    if (active) {
      try {
        active.close()
      } catch {
        // Ignore errors from closing an already-closed socket.
      }
    }
    setStatus('disconnected')
  }

  return {
    connect,
    disconnect,
    getState: () => currentState,
    getFrame: (nowOrOptions) =>
      getPlaybackFrame(hasLiveSnapshot ? currentState : null, nowOrOptions),
    getStatus: () => status,
    subscribe: (listener, subscribeOptions) => {
      stateListeners.add(listener)
      if (currentState && (hasLiveSnapshot || subscribeOptions?.replayStale)) {
        try {
          listener(currentState)
        } catch {
          // Isolate immediate replay errors so unsubscribe is still returned.
        }
      }
      return () => {
        stateListeners.delete(listener)
      }
    },
    onFrame: (listener, frameOptions) => {
      const loop = createInternalFrameLoop(
        () => (hasLiveSnapshot ? currentState : null),
        (stateListener) => {
          stateListeners.add(stateListener)
          return () => {
            stateListeners.delete(stateListener)
          }
        },
        listener,
        frameOptions
      )
      frameLoops.add(loop)
      return () => {
        frameLoops.delete(loop)
        loop.stop()
      }
    },
    onStatusChange: (listener) => {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    },
    onError: (listener) => {
      errorListeners.add(listener)
      return () => {
        errorListeners.delete(listener)
      }
    }
  }
}

export interface SpotilocalHttpOptions {
  /** Base HTTP URL (overrides `host` and `port`), e.g. `http://127.0.0.1:24872`. */
  baseUrl?: string
  host?: string
  port?: number
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

const resolveBaseUrl = (options: SpotilocalHttpOptions = {}): string => {
  if (options.baseUrl) {
    return options.baseUrl.replace(/\/+$/, '')
  }
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? SPOTILOCAL_DEFAULT_PORT
  return `http://${formatUrlHost(host)}:${port}`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseJsonResponse = async (response: Response, endpoint: string): Promise<unknown> => {
  try {
    return await response.json()
  } catch (cause) {
    throw new SpotilocalClientError(
      'invalid_message',
      `Spotilocal ${endpoint} returned invalid JSON`,
      cause
    )
  }
}

export const fetchSpotilocalHealth = async (
  options: SpotilocalHttpOptions = {}
): Promise<SpotilocalHealthResponse> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const response = await fetchImpl(`${resolveBaseUrl(options)}/health`, {
    signal: options.signal
  })
  if (!response.ok) {
    throw new SpotilocalClientError(
      'http_error',
      `Spotilocal /health returned HTTP ${response.status}`,
      undefined,
      response.status
    )
  }
  const json = await parseJsonResponse(response, '/health')
  if (
    !isRecord(json) ||
    json.ok !== true ||
    typeof json.version !== 'string' ||
    typeof json.schemaVersion !== 'number' ||
    typeof json.isPlaying !== 'boolean' ||
    (json.isLoggedIn !== null && typeof json.isLoggedIn !== 'boolean') ||
    !isRecord(json.capabilities) ||
    typeof json.capabilities.extraMetadata !== 'boolean' ||
    typeof json.capabilities.passiveLyrics !== 'boolean'
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /health returned an invalid health payload'
    )
  }
  return json as unknown as SpotilocalHealthResponse
}

export interface SpotilocalFetchStateOptions
  extends SpotilocalHttpOptions, SpotilocalStateQueryOptions {}

export const fetchSpotilocalState = async (
  options: SpotilocalFetchStateOptions = {}
): Promise<SpotilocalState> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const url = appendStateQueryParams(`${resolveBaseUrl(options)}/api/state`, options)
  const response = await fetchImpl(url, {
    signal: options.signal
  })
  if (!response.ok) {
    throw new SpotilocalClientError(
      'http_error',
      `Spotilocal /api/state returned HTTP ${response.status}`,
      undefined,
      response.status
    )
  }
  const json = await parseJsonResponse(response, '/api/state')
  if (!isRecord(json)) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/state returned a non-object payload'
    )
  }
  if (json.schemaVersion !== SPOTILOCAL_SCHEMA_VERSION) {
    throw new SpotilocalClientError(
      'incompatible_version',
      `Spotilocal returned incompatible schemaVersion (expected ${SPOTILOCAL_SCHEMA_VERSION})`
    )
  }
  if (
    typeof json.isPlaying !== 'boolean' ||
    !Array.isArray(json.queue) ||
    !Array.isArray(json.previous)
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/state returned an incomplete state payload'
    )
  }
  const decoded =
    'meta' in json && json.meta !== undefined
      ? { ...json, meta: decodeSpotilocalMeta(json.meta) }
      : json
  return decoded as unknown as SpotilocalState
}
