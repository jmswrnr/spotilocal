#!/usr/bin/env node
/**
 * Manual end-to-end verification harness for SpotifyConnectionWatchdog recovery.
 *
 * Intentionally excluded from CI / `pnpm run test`: it attaches over Chrome DevTools Protocol
 * (CDP) to a live, logged-in `pnpm run dev:debug` instance of Spotilocal, injects real network
 * faults against Spotify's Dealer WebSocket and `/connect-state/v1` endpoints, and verifies
 * recovery via `spotilocal.log`, CDP network observations, and `/health` + `/api/state`.
 *
 * Usage:
 *   Terminal 1: pnpm run dev:debug
 *   Terminal 2: pnpm run e2e:watchdog
 *               pnpm run e2e:watchdog -- --list
 *               pnpm run e2e:watchdog -- --scenario zombie-connect
 *               pnpm run e2e:watchdog -- --scenario zombie-connect,connect-401
 *               pnpm run e2e:watchdog -- --all
 */

import { existsSync, openSync, closeSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'

const DEFAULT_DEBUG_PORT = Number(process.env.SPOTILOCAL_DEBUG_PORT) || 9222
const DEFAULT_LOCAL_SERVER_PORT = 24872
const SPOTIFY_PLAYER_ORIGIN = 'https://open.spotify.com'
const DEALER_HOST_RE = /dealer.*\.spotify\.com/i
const RECOVERY_LINE_RE =
  /\[spotify\] Recovering Spotify player via (reload|login) \(reason: ([^)]+)\)/
const LISTENING_PORT_RE = /\[web-widget\] Listening \| .*"port":(\d+)/

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  cyan: '\x1b[36m'
}

const color = (code, text) => (process.stdout.isTTY ? `${code}${text}${ANSI.reset}` : text)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const elapsedSec = (startMs) => `${((Date.now() - startMs) / 1000).toFixed(1)}s`

const parseArgs = (argv) => {
  const opts = {
    debugPort: DEFAULT_DEBUG_PORT,
    localPort: null,
    logPath: null,
    scenarios: [],
    all: false,
    list: false,
    help: false,
    heal: true,
    timeoutOverrideMs: null
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--list' || arg === '-l') {
      opts.list = true
    } else if (arg === '--all') {
      opts.all = true
    } else if (arg === '--no-heal') {
      opts.heal = false
    } else if (arg === '--scenario' || arg === '-s') {
      const next = argv[++i]
      if (next) {
        opts.scenarios.push(
          ...next
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        )
      }
    } else if (arg.startsWith('--scenario=')) {
      opts.scenarios.push(
        ...arg
          .slice('--scenario='.length)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      )
    } else if (arg === '--debug-port') {
      opts.debugPort = Number(argv[++i])
    } else if (arg.startsWith('--debug-port=')) {
      opts.debugPort = Number(arg.slice('--debug-port='.length))
    } else if (arg === '--port') {
      opts.localPort = Number(argv[++i])
    } else if (arg.startsWith('--port=')) {
      opts.localPort = Number(arg.slice('--port='.length))
    } else if (arg === '--log-path') {
      opts.logPath = argv[++i] || null
    } else if (arg.startsWith('--log-path=')) {
      opts.logPath = arg.slice('--log-path='.length) || null
    } else if (arg === '--timeout-ms') {
      opts.timeoutOverrideMs = Number(argv[++i])
    } else if (arg.startsWith('--timeout-ms=')) {
      opts.timeoutOverrideMs = Number(arg.slice('--timeout-ms='.length))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (!Number.isInteger(opts.debugPort) || opts.debugPort <= 0 || opts.debugPort > 65535) {
    throw new Error(`Invalid --debug-port value: ${opts.debugPort}`)
  }
  if (
    opts.localPort !== null &&
    (!Number.isInteger(opts.localPort) || opts.localPort <= 0 || opts.localPort > 65535)
  ) {
    throw new Error(`Invalid --port value: ${opts.localPort}`)
  }
  if (
    opts.timeoutOverrideMs !== null &&
    (!Number.isFinite(opts.timeoutOverrideMs) || opts.timeoutOverrideMs < 1000)
  ) {
    throw new Error(`Invalid --timeout-ms value: ${opts.timeoutOverrideMs}`)
  }

  return opts
}

const getCandidateLogPaths = () => {
  const home = homedir()
  const appNames = ['spotilocal', 'Spotilocal']
  const candidates = []

  if (process.platform === 'darwin') {
    for (const name of appNames) {
      candidates.push(join(home, 'Library', 'Application Support', name, 'logs', 'spotilocal.log'))
    }
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
    for (const name of appNames) {
      candidates.push(join(appData, name, 'logs', 'spotilocal.log'))
    }
  } else {
    const configHome = process.env.XDG_CONFIG_HOME || join(home, '.config')
    for (const name of appNames) {
      candidates.push(join(configHome, name, 'logs', 'spotilocal.log'))
    }
  }

  return candidates
}

const resolveLogPath = (explicitPath) => {
  if (explicitPath) {
    if (!existsSync(explicitPath)) {
      throw new Error(`Log file not found at --log-path: ${explicitPath}`)
    }
    return explicitPath
  }

  const existing = getCandidateLogPaths()
    .filter((p) => existsSync(p))
    .map((p) => ({ path: p, mtimeMs: statSync(p).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)

  if (existing.length === 0) {
    throw new Error(
      `Could not find spotilocal.log in default locations:\n  - ${getCandidateLogPaths().join('\n  - ')}\nPass --log-path=/path/to/spotilocal.log`
    )
  }

  return existing[0].path
}

const detectPortFromLog = (logPath) => {
  try {
    const content = readFileSync(logPath, 'utf8')
    const lines = content.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const match = LISTENING_PORT_RE.exec(lines[i])
      if (match) {
        const port = Number(match[1])
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          return port
        }
      }
    }
  } catch {
    // Fall back to default port.
  }
  return DEFAULT_LOCAL_SERVER_PORT
}

class LogTailer {
  constructor(logPath) {
    this.logPath = logPath
    this.offset = 0
    this.remainder = ''
    this.lines = []
    this.listeners = new Set()
    this.timer = null
  }

  startFromEnd() {
    try {
      this.offset = statSync(this.logPath).size
    } catch {
      this.offset = 0
    }
    this.remainder = ''
    this.lines = []
    if (this.timer !== null) {
      clearInterval(this.timer)
    }
    this.timer = setInterval(() => this.poll(), 250)
  }

  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.listeners.clear()
  }

  poll() {
    let size
    try {
      size = statSync(this.logPath).size
    } catch {
      return
    }
    if (size < this.offset) {
      // Log rotated or truncated.
      this.offset = 0
      this.remainder = ''
    }
    if (size === this.offset) {
      return
    }

    const bytesToRead = size - this.offset
    const buf = Buffer.allocUnsafe(bytesToRead)
    let fd
    try {
      fd = openSync(this.logPath, 'r')
      const bytesRead = readSync(fd, buf, 0, bytesToRead, this.offset)
      this.offset += bytesRead
      const chunk = this.remainder + buf.subarray(0, bytesRead).toString('utf8')
      const parts = chunk.split(/\r?\n/)
      this.remainder = parts.pop() ?? ''
      for (const line of parts) {
        if (!line.trim()) continue
        this.lines.push(line)
        console.log(color(ANSI.dim, `    [log] ${line}`))
        for (const listener of [...this.listeners]) {
          listener(line)
        }
      }
    } catch {
      // Best-effort log poll.
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close errors.
        }
      }
    }
  }

  mark() {
    this.poll()
    return this.lines.length
  }

  waitForLine(predicate, timeoutMs, description, fromIndex = 0) {
    this.poll()
    for (let i = fromIndex; i < this.lines.length; i++) {
      if (predicate(this.lines[i])) {
        return Promise.resolve(this.lines[i])
      }
    }
    return new Promise((resolve, reject) => {
      const onLine = (line) => {
        if (predicate(line)) {
          cleanup()
          resolve(line)
        }
      }
      const timer = setTimeout(() => {
        cleanup()
        reject(
          new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${description}`)
        )
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.listeners.delete(onLine)
      }
      this.listeners.add(onLine)
    })
  }
}

const parseRecoveryLine = (line) => {
  const match = RECOVERY_LINE_RE.exec(line)
  if (!match) return null
  return { mode: match[1], reason: match[2], raw: line }
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.eventListeners = new Map()
    this.closed = false
  }

  async connect(timeoutMs = 10_000) {
    if (typeof WebSocket !== 'function') {
      throw new Error('Global WebSocket is unavailable; Node 22+ is required.')
    }
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl)
      this.ws = ws
      const timer = setTimeout(() => {
        try {
          ws.close()
        } catch {
          // Ignore.
        }
        reject(new Error(`Timed out connecting to CDP WebSocket: ${this.wsUrl}`))
      }, timeoutMs)

      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      })
      ws.addEventListener('error', (err) => {
        clearTimeout(timer)
        reject(
          new Error(`CDP WebSocket error on ${this.wsUrl}: ${err?.message || 'connection failed'}`)
        )
      })
      ws.addEventListener('message', (event) => {
        this.handleMessage(event.data)
      })
      ws.addEventListener('close', () => {
        this.closed = true
        for (const [, entry] of this.pending) {
          clearTimeout(entry.timer)
          entry.reject(new Error('CDP WebSocket closed while command was pending'))
        }
        this.pending.clear()
      })
    })
  }

  handleMessage(raw) {
    let msg
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw))
    } catch {
      return
    }
    if (typeof msg.id === 'number') {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) {
        entry.reject(
          new Error(`CDP ${entry.method} failed: ${msg.error.message || JSON.stringify(msg.error)}`)
        )
      } else {
        entry.resolve(msg.result)
      }
      return
    }
    if (typeof msg.method === 'string') {
      const listeners = this.eventListeners.get(msg.method)
      if (!listeners) return
      for (const listener of [...listeners]) {
        try {
          listener(msg.params ?? {})
        } catch (err) {
          console.error(color(ANSI.red, `    [cdp-handler-error] ${msg.method}: ${err.message}`))
        }
      }
    }
  }

  send(method, params = {}, timeoutMs = 15_000) {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Cannot send CDP ${method}: socket is not open`))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { method, resolve, reject, timer })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method, listener) {
    let set = this.eventListeners.get(method)
    if (!set) {
      set = new Set()
      this.eventListeners.set(method, set)
    }
    set.add(listener)
    return () => {
      set.delete(listener)
    }
  }

  close() {
    this.closed = true
    this.eventListeners.clear()
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error('CDP client closed'))
    }
    this.pending.clear()
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // Ignore.
      }
      this.ws = null
    }
  }
}

const listCdpTargets = async (debugPort) => {
  const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
    signal: AbortSignal.timeout(5_000)
  })
  if (!res.ok) {
    throw new Error(`CDP /json/list returned HTTP ${res.status}`)
  }
  return await res.json()
}

const findSpotifyTarget = async (debugPort, { allowAuthOrigin = false } = {}) => {
  const targets = await listCdpTargets(debugPort)
  const playerTarget = targets.find(
    (t) =>
      t.type === 'page' &&
      typeof t.url === 'string' &&
      t.url.startsWith(`${SPOTIFY_PLAYER_ORIGIN}/`) &&
      typeof t.webSocketDebuggerUrl === 'string'
  )
  if (playerTarget) {
    return playerTarget
  }
  if (allowAuthOrigin) {
    return (
      targets.find(
        (t) =>
          t.type === 'page' &&
          typeof t.url === 'string' &&
          (t.url.startsWith('https://accounts.spotify.com/') ||
            t.url.startsWith('https://login.spotify.com/')) &&
          typeof t.webSocketDebuggerUrl === 'string'
      ) ?? null
    )
  }
  return null
}

const waitForSpotifyClient = async (debugPort, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const target = await findSpotifyTarget(debugPort)
      if (target) {
        const client = new CdpClient(target.webSocketDebuggerUrl)
        await client.connect(5_000)
        await client.send('Network.enable')
        await client.send('Page.enable')
        await client.send('Runtime.enable')
        return { client, target }
      }
    } catch (err) {
      lastError = err
    }
    await sleep(400)
  }
  throw new Error(
    `Timed out waiting for https://open.spotify.com/ CDP target on port ${debugPort}${lastError ? ` (${lastError.message})` : ''}`
  )
}

const fetchLocalJson = async (port, pathname) => {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      signal: AbortSignal.timeout(3_000)
    })
    if (!res.ok) return null
    return await res.json()
  } catch {
    return null
  }
}

const getHeaderIgnoreCase = (headers, targetName) => {
  if (!headers || typeof headers !== 'object') return undefined
  const lower = targetName.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return v
    }
  }
  return undefined
}

const buildCorsJsonHeaders = (requestHeaders) => {
  const origin = getHeaderIgnoreCase(requestHeaders, 'origin') || SPOTIFY_PLAYER_ORIGIN
  return [
    { name: 'Access-Control-Allow-Origin', value: origin },
    { name: 'Access-Control-Allow-Credentials', value: 'true' },
    { name: 'Content-Type', value: 'application/json' }
  ]
}

const safeCleanupCdp = async (client) => {
  if (!client || client.closed) return
  try {
    await client.send('Fetch.disable').catch(() => {})
    await client.send('Network.setBlockedURLs', { urls: [] }).catch(() => {})
    await client
      .send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1
      })
      .catch(() => {})
  } catch {
    // Ignore cleanup errors on already-closed targets.
  }
}

const attachConnectStateInterceptor = async (client, { statusCode, bodyObj = {} }) => {
  const stats = {
    interceptedCount: 0,
    methods: [],
    urls: [],
    active: true
  }
  const encodedBody = Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64')

  const unsub = client.on('Fetch.requestPaused', async (params) => {
    const requestId = params.requestId
    const method = (params.request?.method || 'GET').toUpperCase()
    const url = params.request?.url || ''

    if (!stats.active || method === 'OPTIONS' || method === 'DELETE') {
      await client.send('Fetch.continueRequest', { requestId }).catch(() => {})
      return
    }

    stats.interceptedCount += 1
    stats.methods.push(method)
    stats.urls.push(url)
    console.log(
      color(
        ANSI.yellow,
        `    [fault] Intercepted ${method} ${url.replace(/\?.*$/, '')} -> HTTP ${statusCode}`
      )
    )
    await client
      .send('Fetch.fulfillRequest', {
        requestId,
        responseCode: statusCode,
        responseHeaders: buildCorsJsonHeaders(params.request?.headers),
        body: encodedBody
      })
      .catch(() => {})
  })

  await client.send('Fetch.enable', {
    patterns: [{ urlPattern: '*connect-state/v1*', requestStage: 'Request' }]
  })

  return {
    stats,
    disable: async () => {
      if (!stats.active) return
      stats.active = false
      unsub()
      await client.send('Fetch.disable').catch(() => {})
    }
  }
}

const attachDealerObserver = (client) => {
  const state = {
    createdSockets: 0,
    closedSockets: 0,
    framesReceived: 0,
    dealerRequestIds: new Set()
  }
  const unsubCreated = client.on('Network.webSocketCreated', (params) => {
    if (typeof params.url === 'string' && DEALER_HOST_RE.test(params.url)) {
      state.createdSockets += 1
      state.dealerRequestIds.add(params.requestId)
      console.log(color(ANSI.cyan, `    [cdp] Dealer WS opened (#${state.createdSockets})`))
    }
  })
  const unsubClosed = client.on('Network.webSocketClosed', (params) => {
    state.closedSockets += 1
    if (state.dealerRequestIds.has(params.requestId)) {
      console.log(color(ANSI.cyan, `    [cdp] Dealer WS closed (#${state.closedSockets})`))
    }
  })
  const unsubFrame = client.on('Network.webSocketFrameReceived', (params) => {
    if (state.dealerRequestIds.has(params.requestId)) {
      state.framesReceived += 1
    }
  })
  return {
    state,
    stop: () => {
      unsubCreated()
      unsubClosed()
      unsubFrame()
    }
  }
}

/**
 * Register a one-shot new-document script that aborts Spotify Dealer WebSocket handshakes
 * BEFORE `open` can fire, regardless of whether preload runs before or after CDP's script,
 * and BEFORE Spotify's JS bundle caches `window.WebSocket`.
 *
 * Preload still observes the `close` event with `openCount: 0` while `open` never fires.
 */
const addNewDocumentDealerBlocker = async (client) => {
  const { identifier } = await client.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const wrap = (PrevWS) =>
        class extends PrevWS {
          constructor(...args) {
            super(...args)
            if (/dealer.*\\.spotify\\.com/i.test(String(args[0] ?? ''))) {
              try {
                this.close()
              } catch {}
            }
          }
        }
      if (!window.WebSocket.toString().includes('native')) {
        window.WebSocket = wrap(window.WebSocket)
      } else {
        let current = window.WebSocket
        Object.defineProperty(window, 'WebSocket', {
          configurable: true,
          enumerable: true,
          get: () => current,
          set: (next) => {
            current = typeof next === 'function' ? wrap(next) : next
          }
        })
      }
    })()`
  })
  return {
    remove: async () => {
      if (!client || client.closed) return
      await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }).catch(() => {})
    }
  }
}

/**
 * Verify that `open.spotify.com` is healthy after recovery (or baseline heal):
 * reconnects CDP if a cross-origin `accounts.spotify.com` navigation occurred,
 * and confirms a `200 OK` `/connect-state/v1` response (live event or PerformanceResourceTiming).
 */
const verifySpotifyHealthy = async (
  debugPort,
  localPort,
  { timeoutMs = 40_000, afterMs = 0 } = {}
) => {
  const deadline = Date.now() + timeoutMs
  let client = null
  let sawConnect200 = false
  let sawDealerWs = false

  const checkPerformanceEntries = async (cdp) => {
    try {
      const res = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const entries = performance.getEntriesByType('resource')
            .filter(e => typeof e.name === 'string' && e.name.includes('/connect-state/v1'))
          const navStart = performance.timeOrigin || 0
          return {
            navStart,
            count: entries.length,
            okCount: entries.filter(e => (e.responseStatus === 200) || (e.responseStatus === undefined && e.transferSize > 0)).length
          }
        })()`,
        returnByValue: true
      })
      const val = res?.result?.value
      if (val && val.okCount > 0 && (afterMs === 0 || val.navStart >= afterMs - 2_000)) {
        return true
      }
    } catch {
      // Ignore while navigating.
    }
    return false
  }

  try {
    while (Date.now() < deadline) {
      if (!client || client.closed) {
        try {
          const attached = await waitForSpotifyClient(
            debugPort,
            Math.max(2_000, Math.min(10_000, deadline - Date.now()))
          )
          client = attached.client
          client.on('Network.responseReceived', (params) => {
            const url = params.response?.url || ''
            const status = params.response?.status
            if (url.includes('/connect-state/v1') && status >= 200 && status < 300) {
              sawConnect200 = true
            }
          })
          client.on('Network.webSocketCreated', (params) => {
            if (typeof params.url === 'string' && DEALER_HOST_RE.test(params.url)) {
              sawDealerWs = true
            }
          })
        } catch {
          await sleep(500)
          continue
        }
      }

      if (!sawConnect200) {
        sawConnect200 = await checkPerformanceEntries(client)
      }

      if (sawConnect200) {
        const health = localPort ? await fetchLocalJson(localPort, '/health') : null
        if (!health || (health.ok === true && health.isLoggedIn === true)) {
          return { ok: true, sawConnect200, sawDealerWs, health }
        }
      }

      await sleep(500)
    }

    return { ok: false, sawConnect200, sawDealerWs }
  } finally {
    client?.close()
  }
}

const healToBaseline = async (debugPort, localPort) => {
  console.log(color(ANSI.dim, '    [heal] Reloading Spotify window to restore clean baseline...'))
  const now = Date.now()
  let client = null
  try {
    const attached = await waitForSpotifyClient(debugPort, 15_000)
    client = attached.client
    await safeCleanupCdp(client)
    await client.send('Page.reload', { ignoreCache: true })
  } finally {
    client?.close()
  }
  const check = await verifySpotifyHealthy(debugPort, localPort, {
    timeoutMs: 35_000,
    afterMs: now
  })
  if (!check.ok) {
    console.log(
      color(
        ANSI.yellow,
        '    [heal] Baseline reload did not confirm /connect-state/v1 200 OK within 35s'
      )
    )
  } else {
    console.log(color(ANSI.dim, '    [heal] Baseline restored (/connect-state/v1 200 OK).'))
  }
}

const waitUntil = async (predicate, timeoutMs, description) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(250)
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${description}`)
}

/**
 * Scenario catalog.
 * `core: true` scenarios run by default with `pnpm run e2e:watchdog`.
 */
const SCENARIOS = [
  {
    name: 'dealer-disconnected',
    core: true,
    expectedOnBeta3: 'PASS (baseline sanity check)',
    expectedAfterFix: 'PASS (~20-24s)',
    description:
      'Reloads with Dealer WS handshakes aborted before open; verifies watchdog reloads within ~25s and heals.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 70_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const dealerObs = attachDealerObserver(client)
      const blocker = await addNewDocumentDealerBlocker(client)
      try {
        console.log(
          color(
            ANSI.yellow,
            '    [fault] Reloading with Dealer WS handshakes aborted pre-open (then removing hook for watchdog reload)'
          )
        )
        await client.send('Page.reload')
        await waitUntil(
          () => dealerObs.state.createdSockets > 0 && dealerObs.state.closedSockets > 0,
          25_000,
          'reloaded page to attempt and abort a Dealer WS handshake'
        )
        // Remove the new-document hook immediately so the watchdog's recovery reload is 100% clean.
        await blocker.remove()
        console.log(
          color(
            ANSI.cyan,
            `    [state] Dealer WS handshakes aborting (${dealerObs.state.closedSockets} closed); waiting for dealer-disconnected (~20s)`
          )
        )

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => parseRecoveryLine(line)?.reason === 'dealer-disconnected',
          timeoutMs,
          'dealer-disconnected watchdog recovery'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        dealerObs.stop()
        await safeCleanupCdp(client)
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 35_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            'Watchdog reloaded, but /connect-state/v1 200 OK did not return within 35s'
          )
        }
        return {
          detail: `Recovered via ${parsed.mode} (${parsed.reason}) and verified /connect-state/v1 200 OK`
        }
      } finally {
        dealerObs.stop()
        await blocker.remove()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'zombie-connect',
    core: true,
    expectedOnBeta3: 'FAIL (silent up to 60m while Dealer pongs)',
    expectedAfterFix: 'PASS (~9-12s via connect-state-error)',
    description:
      'Reloads open.spotify.com while /connect-state/v1 returns HTTP 503 and Dealer WS stays open & ponging.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 90_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const dealerObs = attachDealerObserver(client)
      const interceptor = await attachConnectStateInterceptor(client, {
        statusCode: 503,
        bodyObj: { error: { status: 503, message: 'Simulated connect-state outage' } }
      })
      try {
        console.log(
          color(
            ANSI.cyan,
            '    [step] Reloading open.spotify.com under HTTP 503 /connect-state/v1 fault'
          )
        )
        await client.send('Page.reload')

        await waitUntil(
          () => dealerObs.state.createdSockets > 0 && interceptor.stats.interceptedCount > 0,
          25_000,
          'reloaded page to open Dealer WS and attempt /connect-state/v1'
        )
        console.log(
          color(
            ANSI.cyan,
            `    [state] Broken state confirmed: Dealer WS open (${dealerObs.state.createdSockets}), /connect-state/v1 failed (${interceptor.stats.interceptedCount}x HTTP 503)`
          )
        )

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => Boolean(parseRecoveryLine(line)),
          timeoutMs,
          'watchdog recovery while Dealer WS is open/ponging with failing /connect-state/v1'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        await interceptor.disable()
        dealerObs.stop()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 40_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            `Watchdog triggered ${parsed.mode} (${parsed.reason}), but /connect-state/v1 200 OK did not return within 40s`
          )
        }
        return {
          detail: `Watchdog detected zombie Connect via ${parsed.mode} (${parsed.reason}) and healed`
        }
      } finally {
        dealerObs.stop()
        await interceptor.disable()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'inpage-reconnect',
    core: true,
    expectedOnBeta3: 'FAIL (silent up to 60m after short offline blip)',
    expectedAfterFix: 'PASS (~14-18s via 0->1 Dealer arming / connect-state-error)',
    description:
      'Pulses renderer offline 5s (<20s grace) so Spotify reconnects Dealer WS in-page while /connect-state/v1 returns HTTP 503.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 90_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const dealerObs = attachDealerObserver(client)
      const interceptor = await attachConnectStateInterceptor(client, {
        statusCode: 503,
        bodyObj: {
          error: { status: 503, message: 'Simulated post-reconnect connect-state outage' }
        }
      })
      try {
        console.log(
          color(
            ANSI.yellow,
            '    [fault] Pulsing renderer offline for 5s (<20s grace) with /connect-state/v1 returning HTTP 503'
          )
        )
        await client.send('Network.emulateNetworkConditions', {
          offline: true,
          latency: 0,
          downloadThroughput: 0,
          uploadThroughput: 0
        })
        await sleep(5_000)
        await client.send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1
        })

        await waitUntil(
          () => dealerObs.state.createdSockets > 0,
          30_000,
          'Spotify JS to open a fresh in-page Dealer WS after 5s offline pulse'
        )
        console.log(
          color(
            ANSI.cyan,
            `    [state] In-page Dealer WS reconnected (#${dealerObs.state.createdSockets}); waiting for watchdog recovery`
          )
        )

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => Boolean(parseRecoveryLine(line)),
          timeoutMs,
          'watchdog recovery after in-page Dealer reconnect with failing /connect-state/v1'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        await interceptor.disable()
        dealerObs.stop()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 40_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            `Watchdog triggered ${parsed.mode} (${parsed.reason}), but /connect-state/v1 200 OK did not return within 40s`
          )
        }
        return {
          detail: `Recovered after in-page reconnect via ${parsed.mode} (${parsed.reason}) (intercepted ${interceptor.stats.interceptedCount}x)`
        }
      } finally {
        dealerObs.stop()
        await interceptor.disable()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'connect-401',
    core: true,
    expectedOnBeta3: 'FAIL (no recovery / no login escalation)',
    expectedAfterFix: 'PASS (~9-12s; escalates directly to via login after 8s grace)',
    description:
      'Reloads open.spotify.com while /connect-state/v1 returns HTTP 401; verifies direct escalation to via login.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 90_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const dealerObs = attachDealerObserver(client)
      const interceptor = await attachConnectStateInterceptor(client, {
        statusCode: 401,
        bodyObj: { error: { status: 401, message: 'Simulated expired access token' } }
      })
      try {
        console.log(
          color(
            ANSI.cyan,
            '    [step] Reloading open.spotify.com under HTTP 401 /connect-state/v1 fault'
          )
        )
        await client.send('Page.reload')

        await waitUntil(
          () => interceptor.stats.interceptedCount > 0,
          25_000,
          'reloaded page to hit /connect-state/v1 and receive HTTP 401'
        )

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => {
            const parsed = parseRecoveryLine(line)
            return Boolean(parsed && parsed.mode === 'login')
          },
          timeoutMs,
          'watchdog escalation via login on /connect-state/v1 HTTP 401'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        await interceptor.disable()
        dealerObs.stop()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 45_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            `Watchdog escalated via ${parsed.mode} (${parsed.reason}), but /connect-state/v1 200 OK did not return within 45s`
          )
        }
        return {
          detail: `Escalated directly via ${parsed.mode} (${parsed.reason}) and re-synced cleanly`
        }
      } finally {
        dealerObs.stop()
        await interceptor.disable()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'bootstrap-timeout',
    core: true,
    expectedOnBeta3: 'FAIL (silent up to 60m; HTTP 200 {} triggers no error)',
    expectedAfterFix: 'PASS (~21-24s via connect-bootstrap-timeout)',
    description:
      'Reloads open.spotify.com while /connect-state/v1 returns HTTP 200 {} (no cluster fields) and Dealer WS pongs.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 100_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const dealerObs = attachDealerObserver(client)
      const interceptor = await attachConnectStateInterceptor(client, {
        statusCode: 200,
        bodyObj: {}
      })
      try {
        console.log(
          color(
            ANSI.cyan,
            '    [step] Reloading open.spotify.com with /connect-state/v1 returning empty HTTP 200 {}'
          )
        )
        await client.send('Page.reload')

        await waitUntil(
          () => dealerObs.state.createdSockets > 0 && interceptor.stats.interceptedCount > 0,
          25_000,
          'reloaded page to open Dealer WS and receive empty HTTP 200 {} on /connect-state/v1'
        )
        console.log(
          color(
            ANSI.cyan,
            '    [state] Dealer WS open and /connect-state/v1 returned empty 200 {}; waiting for bootstrap timeout (~20s)'
          )
        )

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => Boolean(parseRecoveryLine(line)),
          timeoutMs,
          'connect-bootstrap-timeout watchdog recovery'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        await interceptor.disable()
        dealerObs.stop()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 40_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            `Watchdog triggered ${parsed.mode} (${parsed.reason}), but /connect-state/v1 200 OK did not return within 40s`
          )
        }
        return {
          detail: `Triggered ${parsed.mode} (${parsed.reason}) on empty 200 {} and recovered`
        }
      } finally {
        dealerObs.stop()
        await interceptor.disable()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'dealer-escalation',
    core: false,
    expectedOnBeta3: 'PASS (~105-120s: reload -> login escalation)',
    expectedAfterFix: 'PASS',
    description:
      'Keeps Dealer WS handshakes aborted across Attempt 1 (reload) and verifies Attempt 2 escalates to via login.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 135_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const blocker = await addNewDocumentDealerBlocker(client)
      try {
        console.log(
          color(
            ANSI.yellow,
            '    [fault] Keeping Dealer WS handshakes aborted across Attempt 1 reload -> Attempt 2 login'
          )
        )
        await client.send('Page.reload')

        const firstLine = await ctx.logTailer.waitForLine(
          (line) => parseRecoveryLine(line)?.mode === 'reload',
          70_000,
          'Attempt 1 reload recovery'
        )
        const afterFirstIdx = ctx.logTailer.mark()
        console.log(
          color(
            ANSI.cyan,
            `    [state] Attempt 1 fired (${parseRecoveryLine(firstLine).reason}); keeping Dealer blocker active for Attempt 2 login escalation`
          )
        )

        const secondLine = await ctx.logTailer.waitForLine(
          (line) => parseRecoveryLine(line)?.mode === 'login',
          timeoutMs,
          'Attempt 2 escalation via login',
          afterFirstIdx
        )
        const parsed = parseRecoveryLine(secondLine)
        const recoveryAt = Date.now()
        await blocker.remove()
        await safeCleanupCdp(client)
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 45_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            'Escalated via login, but /connect-state/v1 200 OK did not return within 45s'
          )
        }
        return { detail: `Escalated cleanly reload -> login (${parsed.reason}) and healed` }
      } finally {
        await blocker.remove()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'dealer-silent',
    core: false,
    expectedOnBeta3: 'PASS (~45-140s: dealer-disconnected or dealer-silent)',
    expectedAfterFix: 'PASS',
    description:
      'Drops outgoing Dealer WS "ping" frames in-page; verifies watchdog detects silent/closed socket and reloads.',
    run: async (ctx) => {
      const timeoutMs = ctx.timeoutOverrideMs ?? 165_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      try {
        console.log(
          color(
            ANSI.yellow,
            '    [fault] Patching WebSocket.prototype.send to drop outgoing Dealer "ping" frames (~45-140s)'
          )
        )
        await client.send('Runtime.evaluate', {
          expression: `(() => {
            const origSend = WebSocket.prototype.send
            WebSocket.prototype.send = function (data) {
              if (typeof data === 'string' && data.includes('"ping"')) return
              return origSend.apply(this, arguments)
            }
            return true
          })()`,
          returnByValue: true
        })

        const recoveryLine = await ctx.logTailer.waitForLine(
          (line) => {
            const p = parseRecoveryLine(line)
            return Boolean(
              p && (p.reason === 'dealer-silent' || p.reason === 'dealer-disconnected')
            )
          },
          timeoutMs,
          'dealer-silent or dealer-disconnected recovery'
        )
        const parsed = parseRecoveryLine(recoveryLine)
        const recoveryAt = Date.now()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 40_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error(
            'Recovered from silent socket, but /connect-state/v1 200 OK did not return'
          )
        }
        return {
          detail: `Recovered via ${parsed.mode} (${parsed.reason}) and cleared patched WS prototype`
        }
      } finally {
        await safeCleanupCdp(client)
        client.close()
      }
    }
  },
  {
    name: 'playing-overrun',
    core: false,
    expectedOnBeta3: 'FAIL (permanent deadlock once overrunRecoveredAnchorAt latches)',
    expectedAfterFix: 'PASS (unlatched until post-recovery connect-state arrives)',
    description:
      'Requires a track playing with <=45s left; blocks /connect-state/v1 across overrun reload, then unblocks and verifies no permanent deadlock.',
    run: async (ctx) => {
      if (!ctx.localPort) {
        return {
          skipped: true,
          detail: 'Local Server unavailable; enable Local Server to run playing-overrun'
        }
      }
      const state = await fetchLocalJson(ctx.localPort, '/api/state')
      if (!state || !state.isPlaying || !state.durationMs || !state.lastUpdatedAt) {
        return {
          skipped: true,
          detail:
            'Start playing a track and seek within ~15s of the end, then re-run --scenario playing-overrun'
        }
      }
      const elapsed = Math.max(0, Date.now() - state.lastUpdatedAt)
      const estPos = state.positionMs + elapsed * (state.playbackSpeed || 1)
      const remainingMs = state.durationMs - estPos
      if (remainingMs > 45_000) {
        return {
          skipped: true,
          detail: `Track has ${Math.round(remainingMs / 1000)}s left (>45s); seek within ~15s of the end and re-run`
        }
      }

      const initialAnchor = state.lastUpdatedAt
      const timeoutMs = ctx.timeoutOverrideMs ?? 100_000
      const { client } = await waitForSpotifyClient(ctx.debugPort)
      const interceptor = await attachConnectStateInterceptor(client, {
        statusCode: 503,
        bodyObj: { error: { status: 503, message: 'Simulated overrun connect-state outage' } }
      })
      try {
        console.log(
          color(
            ANSI.cyan,
            `    [step] Track has ~${Math.max(0, Math.round(remainingMs / 1000))}s left; reloading with /connect-state/v1 failing`
          )
        )
        await client.send('Page.reload')

        const firstOverrun = await ctx.logTailer.waitForLine(
          (line) => parseRecoveryLine(line)?.reason === 'playing-overrun',
          Math.max(75_000, remainingMs + 55_000),
          'first playing-overrun recovery'
        )
        const afterFirstIdx = ctx.logTailer.mark()
        console.log(
          color(
            ANSI.cyan,
            `    [state] First playing-overrun fired (${parseRecoveryLine(firstOverrun).mode}); letting reload fail /connect-state/v1 for 12s, then unblocking`
          )
        )
        await sleep(12_000)
        await interceptor.disable()
        console.log(
          color(
            ANSI.cyan,
            '    [step] Fault cleared! Waiting to verify Spotilocal does NOT stay permanently deadlocked at isPlaying: true'
          )
        )

        const secondRecovery = await ctx.logTailer.waitForLine(
          (line) => Boolean(parseRecoveryLine(line)),
          timeoutMs,
          'follow-up recovery escaping playing-overrun deadlock',
          afterFirstIdx
        )
        const parsed = parseRecoveryLine(secondRecovery)
        const recoveryAt = Date.now()
        client.close()

        const health = await verifySpotifyHealthy(ctx.debugPort, ctx.localPort, {
          timeoutMs: 40_000,
          afterMs: recoveryAt
        })
        if (!health.ok) {
          throw new Error('Follow-up recovery fired, but /connect-state/v1 200 OK did not return')
        }
        const postState = await fetchLocalJson(ctx.localPort, '/api/state')
        const anchorMoved = Boolean(
          postState && (!postState.isPlaying || postState.lastUpdatedAt !== initialAnchor)
        )
        return {
          detail: `Escaped playing-overrun deadlock via ${parsed.mode} (${parsed.reason})${anchorMoved ? ' and state advanced' : ''}`
        }
      } finally {
        await interceptor.disable()
        await safeCleanupCdp(client)
        client.close()
      }
    }
  }
]

const printHelp = () => {
  console.log(`
${color(ANSI.bold, 'Spotilocal Manual Watchdog E2E Harness')}

Prerequisites:
  1. Run ${color(ANSI.cyan, 'pnpm run dev:debug')} in another terminal (logged into Spotify).
  2. Optionally enable Local Server in Preferences for /health & /api/state checks.

Usage:
  pnpm run e2e:watchdog [options]

Options:
  --list, -l                 List all scenarios with expected beta.3 vs fixed results
  --scenario, -s <names>     Run specific scenario(s), comma-separated or repeatable
  --all                      Run all scenarios (including slower/playback-dependent ones)
  --debug-port <port>        CDP port (default: ${DEFAULT_DEBUG_PORT})
  --port <port>              Local Server port (default: auto-detected from log or ${DEFAULT_LOCAL_SERVER_PORT})
  --log-path <path>          Explicit path to spotilocal.log
  --timeout-ms <ms>          Override watchdog wait timeout per scenario
  --no-heal                  Leave Spotify window untouched after a failure (for manual inspection)
  --help, -h                 Show this help
`)
}

const printScenarioList = () => {
  console.log(`\n${color(ANSI.bold, 'Available E2E Scenarios:')}\n`)
  for (const s of SCENARIOS) {
    const tag = s.core ? color(ANSI.cyan, '[default]') : color(ANSI.dim, '[opt-in] ')
    console.log(`  ${tag} ${color(ANSI.bold, s.name)}`)
    console.log(`            ${s.description}`)
    console.log(`            beta.3: ${color(ANSI.yellow, s.expectedOnBeta3)}`)
    console.log(`            fixed:  ${color(ANSI.green, s.expectedAfterFix)}\n`)
  }
}

const main = async () => {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }
  if (opts.list) {
    printScenarioList()
    return
  }

  let selected
  if (opts.scenarios.length > 0) {
    const byName = new Map(SCENARIOS.map((s) => [s.name, s]))
    selected = opts.scenarios.map((name) => {
      const found = byName.get(name)
      if (!found) {
        throw new Error(
          `Unknown scenario "${name}". Available: ${SCENARIOS.map((s) => s.name).join(', ')}`
        )
      }
      return found
    })
  } else if (opts.all) {
    selected = [...SCENARIOS]
  } else {
    selected = SCENARIOS.filter((s) => s.core)
  }

  // 1. Verify CDP endpoint & open.spotify.com target exist.
  let target
  try {
    target = await findSpotifyTarget(opts.debugPort)
  } catch (err) {
    throw new Error(
      `Could not reach Electron CDP at http://127.0.0.1:${opts.debugPort}/json/list.\n` +
        `Start Spotilocal with: pnpm run dev:debug\n(${err.message})`
    )
  }
  if (!target) {
    throw new Error(
      `Connected to CDP on port ${opts.debugPort}, but no https://open.spotify.com/ target was found.\n` +
        'Make sure Spotilocal dev:debug is running and logged into Spotify.'
    )
  }

  // 2. Locate spotilocal.log and auto-detect Local Server port.
  const logPath = resolveLogPath(opts.logPath)
  const candidatePort = opts.localPort ?? detectPortFromLog(logPath)
  const initialHealth = await fetchLocalJson(candidatePort, '/health')
  const localPort = initialHealth?.ok === true ? candidatePort : null

  const logAgeSec = Math.max(0, Math.round((Date.now() - statSync(logPath).mtimeMs) / 1000))
  console.log(color(ANSI.bold, '\nSpotilocal Watchdog E2E'))
  console.log(`  CDP target:   ${target.url} (port ${opts.debugPort})`)
  console.log(`  Log file:     ${logPath} (modified ${logAgeSec}s ago)`)
  if (localPort) {
    console.log(
      `  Local Server: http://127.0.0.1:${localPort} (v${initialHealth.version}, isLoggedIn=${initialHealth.isLoggedIn}, isPlaying=${initialHealth.isPlaying})`
    )
    if (initialHealth.isLoggedIn !== true) {
      throw new Error('Spotilocal reports isLoggedIn !== true. Log into Spotify first.')
    }
  } else {
    console.log(
      color(
        ANSI.yellow,
        `  Local Server: not reachable on port ${candidatePort} (continuing with log + CDP checks only)`
      )
    )
  }
  console.log(`  Scenarios:    ${selected.map((s) => s.name).join(', ')}\n`)

  const logTailer = new LogTailer(logPath)
  let interrupted = false
  const onSignal = async (sig) => {
    if (interrupted) process.exit(130)
    interrupted = true
    console.log(color(ANSI.yellow, `\nReceived ${sig}; cleaning up CDP faults...`))
    logTailer.stop()
    try {
      const t = await findSpotifyTarget(opts.debugPort)
      if (t) {
        const c = new CdpClient(t.webSocketDebuggerUrl)
        await c.connect(3_000)
        await safeCleanupCdp(c)
        c.close()
      }
    } catch {
      // Ignore cleanup errors on interrupt.
    }
    process.exit(130)
  }
  process.on('SIGINT', () => void onSignal('SIGINT'))
  process.on('SIGTERM', () => void onSignal('SIGTERM'))

  const results = []
  for (let idx = 0; idx < selected.length; idx++) {
    const scenario = selected[idx]
    const startedAt = Date.now()
    console.log(
      color(ANSI.bold, `[${idx + 1}/${selected.length}] ${scenario.name}`) +
        color(ANSI.dim, ` — ${scenario.description}`)
    )
    logTailer.startFromEnd()
    let outcome
    try {
      const res = await scenario.run({
        debugPort: opts.debugPort,
        localPort,
        logTailer,
        timeoutOverrideMs: opts.timeoutOverrideMs
      })
      if (res?.skipped) {
        outcome = {
          name: scenario.name,
          status: 'SKIP',
          duration: elapsedSec(startedAt),
          detail: res.detail
        }
        console.log(color(ANSI.yellow, `  SKIP (${outcome.duration}): ${res.detail}\n`))
      } else {
        outcome = {
          name: scenario.name,
          status: 'PASS',
          duration: elapsedSec(startedAt),
          detail: res?.detail || 'ok'
        }
        console.log(color(ANSI.green, `  PASS (${outcome.duration}): ${outcome.detail}\n`))
      }
    } catch (err) {
      outcome = {
        name: scenario.name,
        status: 'FAIL',
        duration: elapsedSec(startedAt),
        detail: err?.message || String(err)
      }
      console.log(color(ANSI.red, `  FAIL (${outcome.duration}): ${outcome.detail}\n`))
      if (opts.heal) {
        await healToBaseline(opts.debugPort, localPort)
      }
    } finally {
      logTailer.stop()
    }
    results.push(outcome)

    // Brief settle pause between scenarios so recovery debounce/state settle cleanly.
    if (idx < selected.length - 1 && outcome.status !== 'SKIP') {
      await sleep(3_000)
    }
  }

  console.log(color(ANSI.bold, 'Summary:'))
  for (const r of results) {
    const badge =
      r.status === 'PASS'
        ? color(ANSI.green, 'PASS')
        : r.status === 'SKIP'
          ? color(ANSI.yellow, 'SKIP')
          : color(ANSI.red, 'FAIL')
    console.log(`  ${badge}  ${r.name.padEnd(20)} (${r.duration.padStart(5)})  ${r.detail}`)
  }
  console.log('')

  const failed = results.filter((r) => r.status === 'FAIL')
  if (failed.length > 0) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(color(ANSI.red, `\nError: ${err?.message || err}\n`))
  process.exit(1)
})
