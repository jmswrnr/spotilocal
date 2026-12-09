import {
  ApplicationState,
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalHealthResponse,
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
  res.json(lastHealthyState)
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

let isStartingServer = false
let isClosingServer = false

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

const aliveSockets = new WeakMap<WebSocket, boolean>()
const initializedClients = new WeakSet<WebSocket>()
const clientDisablePatches = new WeakMap<WebSocket, boolean>()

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
  let disablePatches = false
  try {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    disablePatches = parsedUrl.searchParams.get('patches') === 'false'
  } catch {
    // Ignore malformed request URLs and keep default patch mode.
  }
  clientDisablePatches.set(ws, disablePatches)

  ws.on('pong', () => {
    aliveSockets.set(ws, true)
  })
  ws.on('error', (error) => {
    logger.warn('web-widget', 'WebSocket client error', error)
  })

  if (ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(
        JSON.stringify({
          command: 'state',
          value: lastHealthyState
        })
      )
      initializedClients.add(ws)
    } catch (error) {
      initializedClients.delete(ws)
      logger.warn('web-widget', 'Failed initial WS state send', error)
    }
  }
})

const broadcastStateUpdate = (nextState: UserExposedState) => {
  const patch = diffUserState(lastHealthyState, nextState)
  if (!patch) {
    return
  }
  lastHealthyState = nextState

  if (wss.clients.size === 0) {
    return
  }

  let fullMessage: string | undefined
  let patchMessage: string | undefined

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
    try {
      if (!initializedClients.has(client) || clientDisablePatches.get(client)) {
        fullMessage ??= JSON.stringify({
          command: 'state',
          value: nextState
        })
        client.send(fullMessage)
        initializedClients.add(client)
      } else {
        patchMessage ??= JSON.stringify({
          command: 'patch',
          value: patch
        })
        client.send(patchMessage)
      }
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

  if (!enableWebWidget || isStartingServer || isClosingServer) {
    return
  }

  if (webWidgetPort <= 0) {
    isStartingServer = true
    try {
      const newPort = await getPort({ port: [SPOTILOCAL_DEFAULT_PORT] })
      isStartingServer = false
      const latest = applicationStore.getState()
      if (latest.userSettings.webWidgetPort <= 0) {
        applicationStore.setState((current) => ({
          userSettings: { ...current.userSettings, webWidgetPort: newPort }
        }))
      } else if (isInitialized) {
        void resolveCurrentState(latest)
      }
    } catch (error) {
      isStartingServer = false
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
  applicationStore.subscribe(
    (state) => ({
      enableWebWidget: state.userSettings.enableWebWidget,
      webWidgetPort: state.userSettings.webWidgetPort,
      webWidgetPortError: state.webWidgetPortError
    }),
    (slice, prevSlice) => {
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
