import {
  ApplicationState,
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalHealthResponse,
  SpotilocalHistoryItem,
  SpotilocalQueueItem,
  SpotilocalTransition,
  UserExposedState
} from '@shared/types/state'
import { applicationStore, userStateSlice } from './state'
import express from 'express'
import http from 'node:http'
import getPort from 'get-port'
import { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { is } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { shallow } from 'zustand/shallow'
import { logger } from './logger'

const BIND_HOST = '127.0.0.1'
const WS_PING_INTERVAL_MS = 30_000
const WS_MAX_PAYLOAD_BYTES = 4_096
const WS_MAX_CLIENTS = 64
const WS_MAX_BUFFERED_BYTES = 1_048_576 // 1 MiB slow-consumer cap
const DEFAULT_OPT_IN_LIST_LIMIT = 5
const MAX_OPT_IN_LIST_LIMIT = 20

const EMPTY_QUEUE: SpotilocalQueueItem[] = []
const EMPTY_PREVIOUS: SpotilocalHistoryItem[] = []
const strippedQueueItemCache = new WeakMap<SpotilocalQueueItem, SpotilocalQueueItem>()

const stripQueueTransition = (item: SpotilocalQueueItem): SpotilocalQueueItem => {
  if (item.transitionIn === null) {
    return item
  }
  let cached = strippedQueueItemCache.get(item)
  if (!cached) {
    cached = { ...item, transitionIn: null }
    strippedQueueItemCache.set(item, cached)
  }
  return cached
}

export type StateProjectionOptions = {
  transitions: boolean
  curves: boolean
  queue: number
  previous: number
}

const parseListLimit = (raw: string | null): number => {
  if (!raw) {
    return 0
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '' || normalized === 'false' || normalized === '0') {
    return 0
  }
  if (normalized === 'true') {
    return DEFAULT_OPT_IN_LIST_LIMIT
  }
  const parsed = Number(normalized)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0
  }
  return Math.min(MAX_OPT_IN_LIST_LIMIT, Math.floor(parsed))
}

export const parseStateQueryOptions = (searchParams: URLSearchParams): StateProjectionOptions => {
  const transitions = searchParams.get('transitions')?.trim().toLowerCase() !== 'false'
  const curves = transitions && searchParams.get('curves')?.trim().toLowerCase() === 'true'
  const queue = parseListLimit(searchParams.get('queue'))
  const previous = parseListLimit(searchParams.get('previous') ?? searchParams.get('history'))
  return { transitions, curves, queue, previous }
}

const parseUrlSearchParams = (rawUrl: string | undefined): URLSearchParams => {
  try {
    return new URL(rawUrl || '/', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

const arrayShallowEqual = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((item, idx) => Object.is(item, b[idx]))

const transitionCoreEqual = (
  a: SpotilocalTransition | null,
  b: SpotilocalTransition | null
): boolean => {
  if (a === b) return true
  if (!a || !b || a.status !== b.status) return false
  if (
    a.kind !== b.kind ||
    a.durationMs !== b.durationMs ||
    a.handoffMs !== b.handoffMs ||
    !Object.is(a.from, b.from) ||
    !Object.is(a.to, b.to) ||
    !Object.is(a.curves, b.curves) ||
    !Object.is(a.effects, b.effects)
  ) {
    return false
  }
  if (a.status === 'upcoming' && b.status === 'upcoming') {
    return a.startsAtMs === b.startsAtMs
  }
  if (a.status === 'active' && b.status === 'active') {
    return (
      a.elapsedMs === b.elapsedMs &&
      a.fromTiming.positionMs === b.fromTiming.positionMs &&
      a.fromTiming.durationMs === b.fromTiming.durationMs &&
      a.fromTiming.playbackSpeed === b.fromTiming.playbackSpeed &&
      a.toTiming.positionMs === b.toTiming.positionMs &&
      a.toTiming.durationMs === b.toTiming.durationMs &&
      a.toTiming.playbackSpeed === b.toTiming.playbackSpeed
    )
  }
  return false
}

export const projectUserState = (
  state: UserExposedState,
  options: StateProjectionOptions,
  prevProjected?: UserExposedState
): UserExposedState => {
  let transition: SpotilocalTransition | null
  if (!options.transitions || !state.transition) {
    transition = null
  } else if (options.curves) {
    transition = state.transition
  } else if (state.transition.curves === null && state.transition.effects === null) {
    transition = state.transition
  } else {
    const stripped: SpotilocalTransition = { ...state.transition, curves: null, effects: null }
    transition =
      prevProjected && transitionCoreEqual(prevProjected.transition, stripped)
        ? prevProjected.transition
        : stripped
  }

  let queue: SpotilocalQueueItem[]
  if (options.queue <= 0 || state.queue.length === 0) {
    queue = EMPTY_QUEUE
  } else {
    const sliced = state.queue.slice(0, options.queue)
    const mapped = options.transitions ? sliced : sliced.map(stripQueueTransition)
    queue =
      prevProjected && arrayShallowEqual(prevProjected.queue, mapped) ? prevProjected.queue : mapped
  }

  let previous: SpotilocalHistoryItem[]
  if (options.previous <= 0 || state.previous.length === 0) {
    previous = EMPTY_PREVIOUS
  } else {
    const sliced = state.previous.slice(0, options.previous)
    previous =
      prevProjected && arrayShallowEqual(prevProjected.previous, sliced)
        ? prevProjected.previous
        : sliced
  }

  if (transition === state.transition && queue === state.queue && previous === state.previous) {
    return state
  }

  return {
    ...state,
    transition,
    queue,
    previous
  }
}

const LOCAL_HOST_HEADER_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const LOCAL_WS_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const ALLOWED_WIDGET_ASSET_RE = /^\/assets\/web-widget-[A-Za-z0-9_-]+\.(js|css)$/
const DEV_WIDGET_PATH_RE = /^\/(@vite|@react-refresh|src\/renderer\/web-widget|node_modules)\//

export const isAllowedLocalHostHeader = (hostHeader: string | undefined): boolean => {
  if (!hostHeader) {
    return false
  }
  return LOCAL_HOST_HEADER_RE.test(hostHeader.trim())
}

export const isAllowedWebSocketOrigin = (originHeader: string | undefined): boolean => {
  // Native/Node clients omit Origin; local file:// OBS browser sources send "null".
  if (!originHeader || originHeader === 'null') {
    return true
  }
  const trimmed = originHeader.trim()
  if (LOCAL_WS_ORIGIN_RE.test(trimmed)) {
    return true
  }
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    try {
      return new URL(trimmed).origin === new URL(process.env['ELECTRON_RENDERER_URL']).origin
    } catch {
      return false
    }
  }
  return false
}

export const isAllowedWidgetStaticPath = (pathname: string): boolean =>
  pathname === '/web-widget' ||
  pathname === '/web-widget/' ||
  pathname === '/web-widget/index.html' ||
  ALLOWED_WIDGET_ASSET_RE.test(pathname) ||
  (is.dev && DEV_WIDGET_PATH_RE.test(pathname))

export const buildWidgetCsp = (port: string | number): string =>
  `connect-src ws://localhost:${port} ws://127.0.0.1:${port} ws://[::1]:${port}; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.scdn.co https://*.spotifycdn.com`

const USER_STATE_KEYS: ReadonlyArray<keyof UserExposedState> = [
  'schemaVersion',
  'isPlaying',
  'isShuffling',
  'repeatMode',
  'positionMs',
  'durationMs',
  'playbackSpeed',
  'lastUpdatedAt',
  'context',
  'device',
  'current',
  'transition',
  'queue',
  'previous'
]

export const diffUserState = (
  prev: UserExposedState,
  next: UserExposedState
): Partial<UserExposedState> | null => {
  const patch: Partial<UserExposedState> = {}
  let changed = false
  for (const key of USER_STATE_KEYS) {
    if (!Object.is(prev[key], next[key])) {
      ;(patch as Record<string, unknown>)[key] = next[key]
      changed = true
    }
  }
  return changed ? patch : null
}

let lastHealthyState: UserExposedState = userStateSlice(applicationStore.getState())
let isInitialized = false

const app = express()
app.disable('x-powered-by')

// Reject non-loopback Host headers to defend against DNS rebinding.
app.use((req, res, next) => {
  if (!isAllowedLocalHostHeader(req.headers.host)) {
    res.sendStatus(403)
    return
  }
  next()
})

const server = http.createServer(app)
const wss = new WebSocketServer({
  server,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
  verifyClient: ({ req }, callback) => {
    if (!isAllowedLocalHostHeader(req.headers.host)) {
      callback(false, 403, 'Forbidden host')
      return
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin)) {
      callback(false, 403, 'Forbidden origin')
      return
    }
    if (wss.clients.size >= WS_MAX_CLIENTS) {
      callback(false, 503, 'Too many WebSocket connections')
      return
    }
    callback(true)
  }
})

const applyLocalCorsHeaders = (req: express.Request, res: express.Response) => {
  res.setHeader('Vary', 'Origin')
  const origin = req.headers.origin
  if (origin && isAllowedWebSocketOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
}

app.get('/health', (req, res) => {
  applyLocalCorsHeaders(req, res)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  const state = applicationStore.getState()
  const payload: SpotilocalHealthResponse = {
    ok: true,
    version: __VERSION__,
    schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
    isLoggedIn: state.isLoggedIn,
    isPlaying: state.isPlaying
  }
  res.json(payload)
})

app.get('/api/state', (req, res) => {
  applyLocalCorsHeaders(req, res)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  const options = parseStateQueryOptions(parseUrlSearchParams(req.url))
  res.json(projectUserState(lastHealthyState, options))
})

app.use((req, res, next) => {
  // Check req.path (never req.url) so query strings like `?web-widget` cannot bypass the allowlist.
  if (!isAllowedWidgetStaticPath(req.path)) {
    res.sendStatus(404)
    return
  }
  const boundPort = (server.address() as AddressInfo | null)?.port
  const port = String(boundPort || applicationStore.getState().userSettings.webWidgetPort)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', buildWidgetCsp(port))
  next()
})

if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
  app.use((req, res) => {
    const newQuery = {
      ...req.query,
      __wsport: String(applicationStore.getState().userSettings.webWidgetPort)
    }
    res.redirect(
      307,
      process.env['ELECTRON_RENDERER_URL'] +
        req.path +
        '?' +
        new URLSearchParams(newQuery).toString()
    )
  })
} else {
  app.use(express.static(join(__dirname, '../renderer')))
}

let isAllocatingPort = false
let isStartingServer = false
let isClosingServer = false
let unsubscribeWidgetSettings: (() => void) | null = null

server.on('error', (err: NodeJS.ErrnoException) => {
  isStartingServer = false
  if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
    applicationStore.setState({ webWidgetPortError: true })
  }
  logger.error('web-widget', 'HTTP/WS server error', err)
})

wss.on('error', (err) => {
  // WebSocketServer forwards http.Server errors onto `wss` before subsequent `server` listeners;
  // handling it here prevents an uncaught exception from aborting `server.on('error')`.
  logger.error('web-widget', 'WebSocket server error', err)
})

const terminateAllClientsAndClose = () => {
  for (const client of wss.clients) {
    initializedClients.delete(client)
    client.terminate()
  }
  server.close()
  server.closeAllConnections()
}

server.on('listening', () => {
  isStartingServer = false
  logger.info('web-widget', 'Listening', server.address())
  applicationStore.setState({ webWidgetPortError: false })
  if (!isInitialized) {
    if (!isClosingServer) {
      isClosingServer = true
      terminateAllClientsAndClose()
    }
    return
  }
  // Reconcile if Local Server was disabled or port changed while listen() was in flight.
  void resolveCurrentState(applicationStore.getState())
})

server.on('close', () => {
  isStartingServer = false
  isClosingServer = false
  logger.info('web-widget', 'Closed')
  if (isInitialized) {
    void resolveCurrentState(applicationStore.getState())
  }
})

type ClientSubscription = {
  disablePatches: boolean
  options: StateProjectionOptions
  lastProjected?: UserExposedState
}

const aliveSockets = new WeakMap<WebSocket, boolean>()
const initializedClients = new WeakSet<WebSocket>()
const clientSubscriptions = new WeakMap<WebSocket, ClientSubscription>()

const heartbeatInterval = setInterval(() => {
  for (const client of wss.clients) {
    if (aliveSockets.get(client) === false) {
      client.terminate()
      continue
    }
    aliveSockets.set(client, false)
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.ping()
      } catch {
        // Socket may already be closing; heartbeat terminates dead clients next tick.
      }
    }
  }
}, WS_PING_INTERVAL_MS)
heartbeatInterval.unref?.()

wss.on('connection', (ws, req) => {
  aliveSockets.set(ws, true)
  const searchParams = parseUrlSearchParams(req.url)
  const disablePatches = searchParams.get('patches') === 'false'
  const options = parseStateQueryOptions(searchParams)
  const subscription: ClientSubscription = { disablePatches, options }
  clientSubscriptions.set(ws, subscription)

  ws.on('pong', () => {
    aliveSockets.set(ws, true)
  })
  ws.on('error', (error) => {
    logger.warn('web-widget', 'WebSocket client error', error)
  })

  if (ws.readyState === WebSocket.OPEN) {
    try {
      const projected = projectUserState(lastHealthyState, options)
      ws.send(
        JSON.stringify({
          command: 'state',
          value: projected
        })
      )
      subscription.lastProjected = projected
      initializedClients.add(ws)
    } catch (error) {
      initializedClients.delete(ws)
      logger.warn('web-widget', 'Failed initial WS state send', error)
    }
  }
})

const DEFAULT_SUBSCRIPTION_OPTIONS: StateProjectionOptions = {
  transitions: true,
  curves: false,
  queue: 0,
  previous: 0
}

const broadcastStateUpdate = (nextState: UserExposedState) => {
  const fullDiff = diffUserState(lastHealthyState, nextState)
  if (!fullDiff) {
    return
  }
  lastHealthyState = nextState

  if (wss.clients.size === 0) {
    return
  }

  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) {
      continue
    }
    if (client.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
      logger.warn('web-widget', 'Terminating slow WebSocket consumer exceeding backpressure limit')
      initializedClients.delete(client)
      client.terminate()
      continue
    }
    const subscription = clientSubscriptions.get(client) ?? {
      disablePatches: false,
      options: DEFAULT_SUBSCRIPTION_OPTIONS
    }
    const nextProjected = projectUserState(
      nextState,
      subscription.options,
      subscription.lastProjected
    )
    const isInitializedClient =
      initializedClients.has(client) && Boolean(subscription.lastProjected)
    const clientPatch = isInitializedClient
      ? diffUserState(subscription.lastProjected!, nextProjected)
      : null
    if (isInitializedClient && !clientPatch) {
      continue
    }
    try {
      if (!isInitializedClient || subscription.disablePatches) {
        client.send(
          JSON.stringify({
            command: 'state',
            value: nextProjected
          })
        )
        initializedClients.add(client)
      } else {
        client.send(
          JSON.stringify({
            command: 'patch',
            value: clientPatch
          })
        )
      }
      subscription.lastProjected = nextProjected
    } catch (error) {
      initializedClients.delete(client)
      logger.warn('web-widget', 'Failed WS broadcast', error)
    }
  }
}

applicationStore.subscribe((state) => {
  if (!state.isStateHealthy) {
    // If history was cleared while unhealthy (e.g. startup or logged out), scrub previous[] immediately.
    if (state.previous.length === 0 && lastHealthyState.previous.length > 0) {
      broadcastStateUpdate({ ...lastHealthyState, previous: [] })
    }
    return
  }
  broadcastStateUpdate(userStateSlice(state))
})

const isValidPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535

const resolveCurrentState = async (
  state: Pick<ApplicationState, 'userSettings' | 'webWidgetPortError'>,
  previousPort?: number,
  previousEnabled?: boolean
) => {
  const { enableWebWidget, webWidgetPort } = state.userSettings

  // Clear port error whenever the user changes the port OR toggles Local Server off/on
  // so an occupied port can be retried cleanly once freed.
  if (
    state.webWidgetPortError &&
    ((previousPort !== undefined && previousPort !== webWidgetPort) ||
      (previousEnabled !== undefined && previousEnabled !== enableWebWidget))
  ) {
    applicationStore.setState({ webWidgetPortError: false })
    return
  }

  if (server.listening) {
    const boundPort = (server.address() as AddressInfo | null)?.port ?? null
    if (!enableWebWidget || (boundPort !== null && webWidgetPort !== boundPort)) {
      if (isClosingServer) {
        return
      }
      isClosingServer = true
      terminateAllClientsAndClose()
    }
    return
  }

  if (
    !isInitialized ||
    !enableWebWidget ||
    isAllocatingPort ||
    isStartingServer ||
    isClosingServer
  ) {
    return
  }

  if (webWidgetPort <= 0) {
    isAllocatingPort = true
    try {
      const newPort = await getPort({ port: [SPOTILOCAL_DEFAULT_PORT] })
      isAllocatingPort = false
      if (!isInitialized) {
        return
      }
      const latest = applicationStore.getState()
      if (latest.userSettings.webWidgetPort <= 0) {
        applicationStore.setState((current) => ({
          userSettings: { ...current.userSettings, webWidgetPort: newPort }
        }))
      } else {
        void resolveCurrentState(latest)
      }
    } catch (error) {
      isAllocatingPort = false
      if (!isInitialized) {
        return
      }
      logger.error('web-widget', 'Failed to allocate web widget port', error)
      applicationStore.setState({ webWidgetPortError: true })
    }
    return
  }

  if (!isValidPort(webWidgetPort)) {
    applicationStore.setState({ webWidgetPortError: true })
    return
  }

  if (!applicationStore.getState().webWidgetPortError) {
    isStartingServer = true
    try {
      server.listen(webWidgetPort, BIND_HOST)
    } catch (error) {
      isStartingServer = false
      logger.error('web-widget', `Failed to listen on port ${webWidgetPort}`, error)
      applicationStore.setState({ webWidgetPortError: true })
    }
  }
}

export const initWebWidget = () => {
  if (isInitialized) {
    return
  }
  isInitialized = true
  unsubscribeWidgetSettings = applicationStore.subscribe(
    (state) => ({
      enableWebWidget: state.userSettings.enableWebWidget,
      webWidgetPort: state.userSettings.webWidgetPort,
      webWidgetPortError: state.webWidgetPortError
    }),
    (slice, prevSlice) => {
      if (!isInitialized) {
        return
      }
      void resolveCurrentState(
        {
          userSettings: {
            ...applicationStore.getState().userSettings,
            enableWebWidget: slice.enableWebWidget,
            webWidgetPort: slice.webWidgetPort
          },
          webWidgetPortError: slice.webWidgetPortError
        },
        prevSlice.webWidgetPort,
        prevSlice.enableWebWidget
      )
    },
    { equalityFn: shallow }
  )
  void resolveCurrentState(applicationStore.getState())
}

export const closeWebWidget = (): Promise<void> => {
  isInitialized = false
  if (unsubscribeWidgetSettings) {
    unsubscribeWidgetSettings()
    unsubscribeWidgetSettings = null
  }
  clearInterval(heartbeatInterval)
  if (!server.listening) {
    if (isStartingServer) {
      return new Promise((resolve) => {
        const done = () => resolve()
        server.once('close', done)
        server.once('error', done)
      })
    }
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    isClosingServer = true
    server.once('close', () => resolve())
    terminateAllClientsAndClose()
  })
}

export const getWebWidgetServer = () => server
export const getWebWidgetApp = () => app
export const getWebWidgetWss = () => wss
