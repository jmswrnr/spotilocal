import { applySpotilocalPatch, parseSpotilocalMessage } from './helpers.js'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalHealthResponse,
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
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'close', listener: () => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type SpotilocalWebSocketConstructor = new (url: string) => SpotilocalWebSocketLike

export interface SpotilocalClientOptions {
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
  /** Optional immediate state listener. */
  onState?: (state: SpotilocalState) => void
  /** Optional immediate connection status listener. */
  onStatusChange?: (status: SpotilocalConnectionStatus) => void
  /** Optional immediate error listener. */
  onError?: (error: SpotilocalClientError) => void
}

export interface SpotilocalClient {
  connect(): void
  disconnect(): void
  getState(): SpotilocalState | null
  getStatus(): SpotilocalConnectionStatus
  subscribe(listener: (state: SpotilocalState) => void): () => void
  onStatusChange(listener: (status: SpotilocalConnectionStatus) => void): () => void
  onError(listener: (error: SpotilocalClientError) => void): () => void
}

const decodeMessageData = (data: unknown): string | unknown => {
  if (typeof data === 'string') {
    return data
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(data)
  }
  return String(data)
}

const formatUrlHost = (host: string): string =>
  host.includes(':') && !host.startsWith('[') && !host.endsWith(']') ? `[${host}]` : host

export const createSpotilocalClient = (options: SpotilocalClientOptions = {}): SpotilocalClient => {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? SPOTILOCAL_DEFAULT_PORT
  const url = options.url ?? `ws://${formatUrlHost(host)}:${port}`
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

  const stateListeners = new Set<(state: SpotilocalState) => void>()
  const statusListeners = new Set<(status: SpotilocalConnectionStatus) => void>()
  const errorListeners = new Set<(error: SpotilocalClientError) => void>()

  if (options.onState) stateListeners.add(options.onState)
  if (options.onStatusChange) statusListeners.add(options.onStatusChange)
  if (options.onError) errorListeners.add(options.onError)

  let currentState: SpotilocalState | null = null
  let status: SpotilocalConnectionStatus = 'disconnected'
  let socket: SpotilocalWebSocketLike | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let shouldStayConnected = false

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

  const scheduleReconnect = () => {
    if (!reconnect || !shouldStayConnected || socket !== null) {
      return
    }
    clearReconnectTimer()
    const delay = Math.min(maxDelay, minDelay * Math.pow(2, attempt))
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openSocket()
    }, delay)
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
    } catch (cause) {
      emitError(new SpotilocalClientError('socket_error', `Failed to connect to ${url}`, cause))
      setStatus('disconnected')
      scheduleReconnect()
      return
    }

    socket = ws
    let receivedSnapshot = false

    ws.addEventListener('open', () => {
      if (socket !== ws) return
      attempt = 0
      setStatus('connected')
    })

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return
      const result = parseSpotilocalMessage(decodeMessageData(event.data))
      if (!result.ok) {
        emitError(
          new SpotilocalClientError(
            result.reason === 'incompatible_version' ? 'incompatible_version' : 'invalid_message',
            result.message
          )
        )
        return
      }
      if (result.message.command === 'state') {
        receivedSnapshot = true
        currentState = result.message.value
        emitState(currentState)
      } else if (result.message.command === 'patch') {
        if (!receivedSnapshot || !currentState) {
          emitError(
            new SpotilocalClientError(
              'invalid_message',
              'Received patch message before initial state snapshot'
            )
          )
          return
        }
        currentState = applySpotilocalPatch(currentState, result.message.value)
        emitState(currentState)
      }
    })

    ws.addEventListener('error', (event) => {
      if (socket !== ws) return
      emitError(new SpotilocalClientError('socket_error', `WebSocket error on ${url}`, event))
    })

    ws.addEventListener('close', () => {
      if (socket !== ws) return
      socket = null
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
    clearReconnectTimer()
    attempt = 0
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
    getStatus: () => status,
    subscribe: (listener) => {
      stateListeners.add(listener)
      if (currentState) {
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
  return (await response.json()) as SpotilocalHealthResponse
}

export const fetchSpotilocalState = async (
  options: SpotilocalHttpOptions = {}
): Promise<SpotilocalState> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const response = await fetchImpl(`${resolveBaseUrl(options)}/api/state`, {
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
  const json = (await response.json()) as Record<string, unknown>
  if (json?.schemaVersion !== SPOTILOCAL_SCHEMA_VERSION) {
    throw new SpotilocalClientError(
      'incompatible_version',
      `Spotilocal returned incompatible schemaVersion (expected ${SPOTILOCAL_SCHEMA_VERSION})`
    )
  }
  return json as unknown as SpotilocalState
}
