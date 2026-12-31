import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { Duplex, Readable } from 'node:stream'
import { WebSocket } from 'ws'

const mockNetFetch = vi.fn()

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  },
  net: {
    fetch: (...args: unknown[]) => mockNetFetch(...args)
  }
}))

vi.mock('./disk-storage', () => ({
  settingsDiskStore: { store: {} }
}))

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(() => {
      throw new Error('ENOENT')
    }),
    existsSync: vi.fn().mockReturnValue(false)
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

const invokeExpress = (
  app: ReturnType<typeof import('./web-widget').getWebWidgetApp>,
  reqPath: string,
  headers: Record<string, string> = { host: '127.0.0.1:24872' },
  method = 'GET',
  body?: string
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> =>
  new Promise((resolve) => {
    const normalizedHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v
    }
    if (!normalizedHeaders.host) {
      normalizedHeaders.host = '127.0.0.1:24872'
    }
    const bodyBuffer = body !== undefined ? Buffer.from(body, 'utf8') : undefined
    if (bodyBuffer !== undefined && normalizedHeaders['content-length'] === undefined) {
      normalizedHeaders['content-length'] = String(bodyBuffer.byteLength)
    }

    const baseReq = bodyBuffer !== undefined ? Readable.from([bodyBuffer]) : new EventEmitter()
    const req = Object.assign(baseReq, {
      method,
      url: reqPath,
      headers: normalizedHeaders,
      complete: bodyBuffer === undefined,
      connection: {},
      socket: { remoteAddress: '127.0.0.1' }
    }) as unknown as http.IncomingMessage
    if (bodyBuffer !== undefined) {
      req.on('end', () => {
        ;(req as { complete: boolean }).complete = true
      })
    }

    const resHeaders: Record<string, string | string[] | undefined> = {}
    let statusCode = 200
    let resBody = ''

    let headersSent = false
    let writableEnded = false
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      destroyed: false,
      get headersSent() {
        return headersSent
      },
      get writableEnded() {
        return writableEnded
      },
      setHeader(name: string, value: string | string[]) {
        resHeaders[name.toLowerCase()] = value
      },
      getHeader(name: string) {
        return resHeaders[name.toLowerCase()]
      },
      removeHeader(name: string) {
        delete resHeaders[name.toLowerCase()]
      },
      writeHead(code: number, hdrs?: Record<string, string>) {
        statusCode = code
        if (hdrs) {
          for (const [k, v] of Object.entries(hdrs)) {
            resHeaders[k.toLowerCase()] = v
          }
        }
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk) {
          resBody += chunk.toString()
        }
        statusCode = res.statusCode || statusCode
        headersSent = true
        writableEnded = true
        resolve({ status: statusCode, headers: resHeaders, body: resBody })
      }
    }) as unknown as http.ServerResponse

    ;(app as unknown as (r: http.IncomingMessage, s: http.ServerResponse) => void)(req, res)
  })

class FakeClientSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  sent: string[] = []
  terminated = false
  send = vi.fn((data: string) => {
    this.sent.push(data)
  })
  ping = vi.fn()
  close = vi.fn(() => {
    this.readyState = WebSocket.CLOSED
  })
  terminate = vi.fn(() => {
    this.terminated = true
    this.readyState = WebSocket.CLOSED
  })
}

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = http.createServer()
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port
      probe.close(() => resolve(port))
    })
    probe.on('error', reject)
  })

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

afterEach(async () => {
  try {
    const { closeWebWidget } = await import('./web-widget')
    await closeWebWidget()
  } catch {
    // Ignore if module was not loaded.
  }
})

describe('web-widget HTTP & WebSocket server', () => {
  it('validates Host headers and widget static paths strictly (blocks query-string bypass)', async () => {
    const { isAllowedLocalHostHeader, isAllowedWidgetStaticPath } = await import('./web-widget')

    expect(isAllowedLocalHostHeader('127.0.0.1:24872')).toBe(true)
    expect(isAllowedLocalHostHeader('localhost:24872')).toBe(true)
    expect(isAllowedLocalHostHeader('localhost')).toBe(true)
    expect(isAllowedLocalHostHeader('rebind.evil:24872')).toBe(false)
    expect(isAllowedLocalHostHeader(undefined)).toBe(false)

    expect(isAllowedWidgetStaticPath('/web-widget/')).toBe(true)
    expect(isAllowedWidgetStaticPath('/web-widget/index.html')).toBe(true)
    expect(isAllowedWidgetStaticPath('/assets/web-widget-Ab12_c.js')).toBe(true)
    expect(isAllowedWidgetStaticPath('/assets/web-widget-Ab12_c.css')).toBe(true)
    expect(isAllowedWidgetStaticPath('/debug')).toBe(true)
    expect(isAllowedWidgetStaticPath('/debug/')).toBe(true)
    expect(isAllowedWidgetStaticPath('/debug/index.html')).toBe(true)
    expect(isAllowedWidgetStaticPath('/assets/debug-Xy90_z.js')).toBe(true)
    expect(isAllowedWidgetStaticPath('/assets/debug-Xy90_z.css')).toBe(true)
    expect(isAllowedWidgetStaticPath('/preferences/index.html')).toBe(false)
    expect(isAllowedWidgetStaticPath('/assets/preferences-C0iX0Up6.js')).toBe(false)
  })

  it('serves /health & /api/state with hardening headers, blocks DNS rebinding & ?web-widget bypass, and broadcasts patches vs ?patches=false', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    // /health returns schemaVersion 3, serverTime, capabilities, and security headers (no X-Powered-By)
    const beforeHealth = Date.now()
    const health = await invokeExpress(app, '/health')
    const afterHealth = Date.now()
    expect(health.status).toBe(200)
    expect(health.headers['x-powered-by']).toBeUndefined()
    expect(health.headers['x-content-type-options']).toBe('nosniff')
    expect(health.headers['cache-control']).toBe('no-store')
    const healthJson = JSON.parse(health.body)
    expect(healthJson).toMatchObject({
      ok: true,
      schemaVersion: 3,
      capabilities: { extraMetadata: false, passiveLyrics: true }
    })
    expect(typeof healthJson.serverTime).toBe('number')
    expect(healthJson.serverTime).toBeGreaterThanOrEqual(beforeHealth)
    expect(healthJson.serverTime).toBeLessThanOrEqual(afterHealth)

    // DNS rebinding Host header is rejected with 403
    const rebind = await invokeExpress(app, '/api/state', { host: 'attacker.example:24872' })
    expect(rebind.status).toBe(403)

    // Query-string allowlist bypass for preferences bundle is rejected with 404
    const bypass = await invokeExpress(app, '/preferences/index.html?web-widget')
    expect(bypass.status).toBe(404)

    // Simulate two WS clients: default (patches) and ?patches=false (full state) + slow consumer
    const wsPatch = new FakeClientSocket()
    const wsFull = new FakeClientSocket()
    const wsSlow = new FakeClientSocket()
    wsSlow.bufferedAmount = 2_000_000

    wss.clients.add(wsPatch as unknown as WebSocket)
    wss.clients.add(wsFull as unknown as WebSocket)
    wss.clients.add(wsSlow as unknown as WebSocket)
    wss.emit('connection', wsPatch as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    wss.emit(
      'connection',
      wsFull as unknown as WebSocket,
      { url: '/?patches=false' } as http.IncomingMessage
    )
    wss.emit('connection', wsSlow as unknown as WebSocket, { url: '/' } as http.IncomingMessage)

    expect(JSON.parse(wsPatch.sent[0]).command).toBe('state')
    expect(JSON.parse(wsFull.sent[0]).command).toBe('state')

    // Unhealthy update must NOT broadcast
    applicationStore.setState({ isStateHealthy: false, isPlaying: true, positionMs: 500 })
    expect(wsPatch.sent).toHaveLength(1)

    // Healthy update broadcasts minimal patch to wsPatch, full state to wsFull, and terminates wsSlow
    applicationStore.setState({ isStateHealthy: true, isPlaying: true, positionMs: 1234 })
    expect(JSON.parse(wsPatch.sent[1])).toEqual({
      command: 'patch',
      value: { isPlaying: true, positionMs: 1234 }
    })
    expect(JSON.parse(wsFull.sent[1]).command).toBe('state')
    expect(JSON.parse(wsFull.sent[1]).value.positionMs).toBe(1234)
    expect(wsSlow.terminated).toBe(true)

    // /api/state reflects lastHealthyState
    const apiState = await invokeExpress(app, '/api/state')
    expect(apiState.status).toBe(200)
    expect(JSON.parse(apiState.body).positionMs).toBe(1234)

    wss.clients.clear()
  })

  it('sets webWidgetPortError cleanly on EADDRINUSE (without uncaught wss error) and retries the same port after toggling Local Server off and on', async () => {
    const port = await getFreePort()
    const blocker = http.createServer()
    await new Promise<void>((resolve) => blocker.listen(port, '127.0.0.1', () => resolve()))

    const { applicationStore } = await import('./state')
    const { initWebWidget, getWebWidgetServer } = await import('./web-widget')

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: port }
    }))
    initWebWidget()

    await vi.waitFor(() => {
      expect(applicationStore.getState().webWidgetPortError).toBe(true)
    })

    // Free the conflicting port and toggle Local Server OFF -> ON
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: false }
    }))
    expect(applicationStore.getState().webWidgetPortError).toBe(false)

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true }
    }))
    await vi.waitFor(() => {
      expect(getWebWidgetServer().listening).toBe(true)
      expect(applicationStore.getState().webWidgetPortError).toBe(false)
    })
  })

  it('rejects cross-site WebSocket origins (CSWSH) and scrubs cleared previous[] even while isStateHealthy is false', async () => {
    const { buildWidgetCsp, isAllowedWebSocketOrigin, getWebWidgetApp, getWebWidgetWss } =
      await import('./web-widget')
    const { applicationStore } = await import('./state')

    // Allowed WS origins: omitted (native/Node), 'null' (file://), 'http://absolute' (OBS Local file), loopback hosts
    expect(isAllowedWebSocketOrigin(undefined)).toBe(true)
    expect(isAllowedWebSocketOrigin('null')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://absolute')).toBe(true)
    expect(isAllowedWebSocketOrigin('HTTP://ABSOLUTE')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://localhost:24872')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://127.0.0.1:24872')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://[::1]:24872')).toBe(true)

    // Blocked external origins (including lookalikes of http://absolute)
    expect(isAllowedWebSocketOrigin('https://evil.com')).toBe(false)
    expect(isAllowedWebSocketOrigin('http://localhost.evil.com')).toBe(false)
    expect(isAllowedWebSocketOrigin('https://127.0.0.1.attacker.test')).toBe(false)
    expect(isAllowedWebSocketOrigin('http://absolute.evil.com')).toBe(false)
    expect(isAllowedWebSocketOrigin('http://absolute:8080')).toBe(false)
    expect(isAllowedWebSocketOrigin('https://absolute')).toBe(false)

    // Verify wss verifyClient rejects external Origin with 403 and accepts loopback Origin
    const wss = getWebWidgetWss()
    const verifyClient = wss.options.verifyClient as (
      info: { origin: string; secure: boolean; req: http.IncomingMessage },
      cb: (res: boolean, code?: number, name?: string) => void
    ) => void
    const verifyOrigin = (origin?: string) =>
      new Promise<{ ok: boolean; code?: number }>((resolve) => {
        verifyClient(
          {
            origin: origin ?? '',
            secure: false,
            req: {
              headers: {
                host: '127.0.0.1:24872',
                ...(origin !== undefined ? { origin } : {})
              }
            } as http.IncomingMessage
          },
          (ok, code) => resolve({ ok, code })
        )
      })
    expect(await verifyOrigin('https://evil.com')).toEqual({ ok: false, code: 403 })
    expect(await verifyOrigin('http://absolute')).toEqual({ ok: true, code: undefined })
    expect(await verifyOrigin('http://127.0.0.1:24872')).toEqual({ ok: true, code: undefined })
    expect(await verifyOrigin(undefined)).toEqual({ ok: true, code: undefined })

    // CSP header includes localhost, 127.0.0.1, and IPv6 [::1] HTTP/WS connect-src plus Spotify artwork CDNs
    const csp = buildWidgetCsp(24872)
    expect(csp).toContain('http://localhost:24872')
    expect(csp).toContain('http://127.0.0.1:24872')
    expect(csp).toContain('http://[::1]:24872')
    expect(csp).toContain('ws://localhost:24872')
    expect(csp).toContain('ws://127.0.0.1:24872')
    expect(csp).toContain('ws://[::1]:24872')
    expect(csp).toContain('https://*.scdn.co')
    expect(csp).toContain('https://*.spotifycdn.com')

    // Seed healthy state with a previous track, then go unhealthy and clear previous[]
    const app = getWebWidgetApp()
    const wsClient = new FakeClientSocket()
    wss.clients.add(wsClient as unknown as WebSocket)
    wss.emit(
      'connection',
      wsClient as unknown as WebSocket,
      { url: '/?previous=5' } as http.IncomingMessage
    )

    applicationStore.setState({
      isStateHealthy: true,
      previous: [
        {
          type: 'track',
          uri: 'spotify:track:old',
          name: 'Old Track',
          durationMs: 180_000,
          isLocal: false,
          isExplicit: null,
          canvas: null,
          images: null,
          album: { uri: null, name: '', images: null },
          artists: [],
          uid: null,
          source: 'context',
          playbackId: 'pb-old',
          playedAt: 1000
        }
      ]
    })
    applicationStore.setState({ isStateHealthy: false })
    applicationStore.setState({ previous: [] })

    const apiAfterClear = await invokeExpress(app, '/api/state?previous=5')
    expect(JSON.parse(apiAfterClear.body).previous).toEqual([])
    const lastWsPayload = JSON.parse(wsClient.sent[wsClient.sent.length - 1])
    expect(lastWsPayload).toEqual({ command: 'patch', value: { previous: [] } })

    wss.clients.clear()
  })

  it('supports opt-in WS and HTTP query params (queue, previous/history, transitions, curves) with silent defaults', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    const makeQueueItem = (i: number) => ({
      type: 'track' as const,
      uri: `spotify:track:q${i}`,
      name: `Queue ${i}`,
      durationMs: 180_000,
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: { uri: null, name: '', images: null },
      artists: [],
      uid: `u-q${i}`,
      source: 'context' as const,
      transitionIn: {
        kind: 'mix' as const,
        startsAtMs: 180_000,
        durationMs: 15_000,
        handoffMs: 7_500
      }
    })
    const makeHistoryItem = (i: number) => ({
      type: 'track' as const,
      uri: `spotify:track:p${i}`,
      name: `Prev ${i}`,
      durationMs: 180_000,
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: { uri: null, name: '', images: null },
      artists: [],
      uid: `u-p${i}`,
      source: 'context' as const,
      playbackId: `pb-p${i}`,
      playedAt: 1000 + i
    })
    const trackA = {
      type: 'track' as const,
      uri: 'spotify:track:a',
      name: 'Track A',
      durationMs: 195_000,
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: { uri: null, name: 'Album A', images: null },
      artists: [],
      uid: 'u-a',
      source: 'context' as const,
      playbackId: 'pb-a'
    }
    const trackB = {
      ...trackA,
      uri: 'spotify:track:b',
      name: 'Track B',
      uid: 'u-b',
      playbackId: 'pb-b'
    }
    const transitionWithCurves = {
      status: 'active' as const,
      kind: 'mix' as const,
      elapsedMs: 1000,
      durationMs: 15_000,
      handoffMs: 7_500,
      from: trackA,
      to: trackB,
      fromTiming: { positionMs: 180_000, durationMs: 195_000, playbackSpeed: 1 },
      toTiming: { positionMs: 1000, durationMs: 200_000, playbackSpeed: 1 },
      curves: {
        volume: {
          from: [
            { x: 0, y: 1 },
            { x: 1, y: 0 }
          ],
          to: [
            { x: 0, y: 0 },
            { x: 1, y: 1 }
          ]
        }
      },
      effects: {
        roll: {
          timeMs: {
            from: [
              { x: 0, y: 5517 },
              { x: 1, y: 5517 }
            ],
            to: null
          }
        }
      }
    }

    applicationStore.setState({
      isStateHealthy: true,
      isPlaying: true,
      current: trackB,
      transition: transitionWithCurves,
      queue: Array.from({ length: 8 }, (_, i) => makeQueueItem(i)),
      previous: Array.from({ length: 7 }, (_, i) => makeHistoryItem(i))
    })

    // 1. Default HTTP /api/state: queue=[], previous=[], transitions ON without curves/effects
    const defaultHttp = JSON.parse((await invokeExpress(app, '/api/state')).body)
    expect(defaultHttp.queue).toEqual([])
    expect(defaultHttp.previous).toEqual([])
    expect(defaultHttp.transition.kind).toBe('mix')
    expect(defaultHttp.transition.curves).toBeNull()
    expect(defaultHttp.transition.effects).toBeNull()

    // 2. Boolean opt-ins default to 5 items; numeric limits slice accurately; ?history aliases ?previous
    const boolHttp = JSON.parse(
      (await invokeExpress(app, '/api/state?queue=true&previous=true&curves=true')).body
    )
    expect(boolHttp.queue).toHaveLength(5)
    expect(boolHttp.previous).toHaveLength(5)
    expect(boolHttp.transition.curves.volume.from).toHaveLength(2)
    expect(boolHttp.transition.effects.roll.timeMs.from[0].y).toBe(5517)

    const customHttp = JSON.parse(
      (await invokeExpress(app, '/api/state?queue=2&history=3&transitions=false&curves=true')).body
    )
    expect(customHttp.queue).toHaveLength(2)
    expect(customHttp.queue[0].transitionIn).toBeNull()
    expect(customHttp.previous).toHaveLength(3)
    expect(customHttp.transition).toBeNull()

    // 3. Per-client WebSocket filtering sends ZERO spurious patches when opted-out fields change
    const wsDefault = new FakeClientSocket()
    const wsCurves = new FakeClientSocket()
    const wsNoTransitions = new FakeClientSocket()
    wss.clients.add(wsDefault as unknown as WebSocket)
    wss.clients.add(wsCurves as unknown as WebSocket)
    wss.clients.add(wsNoTransitions as unknown as WebSocket)
    wss.emit('connection', wsDefault as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    wss.emit(
      'connection',
      wsCurves as unknown as WebSocket,
      { url: '/?curves=true&queue=2' } as http.IncomingMessage
    )
    wss.emit(
      'connection',
      wsNoTransitions as unknown as WebSocket,
      { url: '/?transitions=false' } as http.IncomingMessage
    )

    // Update ONLY queue & previous -> wsDefault and wsNoTransitions must stay silent; wsCurves gets queue patch
    applicationStore.setState({
      queue: [makeQueueItem(99), makeQueueItem(100)],
      previous: [makeHistoryItem(99)]
    })
    expect(wsDefault.sent).toHaveLength(1)
    expect(wsNoTransitions.sent).toHaveLength(1)
    expect(wsCurves.sent).toHaveLength(2)
    expect(JSON.parse(wsCurves.sent[1])).toEqual({
      command: 'patch',
      value: { queue: [makeQueueItem(99), makeQueueItem(100)] }
    })

    // Update ONLY curves/effects on transition -> wsDefault & wsNoTransitions stay silent; wsCurves gets patch
    applicationStore.setState({
      transition: {
        ...transitionWithCurves,
        curves: {
          ...transitionWithCurves.curves,
          noise: {
            from: [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.83 }
            ],
            to: null
          }
        }
      }
    })
    expect(wsDefault.sent).toHaveLength(1)
    expect(wsNoTransitions.sent).toHaveLength(1)
    expect(wsCurves.sent).toHaveLength(3)
    expect(JSON.parse(wsCurves.sent[2]).value.transition.curves.noise.from[1].y).toBe(0.83)

    wss.clients.clear()
  })

  it('restricts /health and /api/state CORS headers to allowed local and file:// origins', async () => {
    const { getWebWidgetApp } = await import('./web-widget')
    const app = getWebWidgetApp()

    for (const endpoint of ['/health', '/api/state']) {
      // External website origin must NOT receive Access-Control-Allow-Origin
      const evil = await invokeExpress(app, endpoint, {
        host: '127.0.0.1:24872',
        origin: 'https://evil.example'
      })
      expect(evil.status).toBe(200)
      expect(evil.headers['vary']).toBe('Origin')
      expect(evil.headers['access-control-allow-origin']).toBeUndefined()

      // Loopback origin is reflected
      const local = await invokeExpress(app, endpoint, {
        host: '127.0.0.1:24872',
        origin: 'http://localhost:3000'
      })
      expect(local.status).toBe(200)
      expect(local.headers['vary']).toBe('Origin')
      expect(local.headers['access-control-allow-origin']).toBe('http://localhost:3000')

      // file:// OBS browser source sends Origin: null
      const fileOrigin = await invokeExpress(app, endpoint, {
        host: '127.0.0.1:24872',
        origin: 'null'
      })
      expect(fileOrigin.status).toBe(200)
      expect(fileOrigin.headers['vary']).toBe('Origin')
      expect(fileOrigin.headers['access-control-allow-origin']).toBe('null')

      // Non-browser client without Origin header gets no wildcard ACAO
      const noOrigin = await invokeExpress(app, endpoint, {
        host: '127.0.0.1:24872'
      })
      expect(noOrigin.status).toBe(200)
      expect(noOrigin.headers['vary']).toBe('Origin')
      expect(noOrigin.headers['access-control-allow-origin']).toBeUndefined()
    }
  })

  it('resolves closeWebWidget immediately during in-flight port allocation without mutating settings or listening', async () => {
    let resolvePort!: (port: number) => void
    vi.doMock('get-port', () => ({
      default: vi.fn(
        () =>
          new Promise<number>((resolve) => {
            resolvePort = resolve
          })
      )
    }))
    try {
      const { applicationStore } = await import('./state')
      const { initWebWidget, closeWebWidget, getWebWidgetServer } = await import('./web-widget')
      const listenSpy = vi.spyOn(getWebWidgetServer(), 'listen')

      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: 0 }
      }))

      initWebWidget()
      // closeWebWidget() while getPort() is still pending must resolve immediately (not hang)
      await closeWebWidget()

      // Resolving getPort() after shutdown must NOT persist webWidgetPort or start listening
      resolvePort(24999)
      await new Promise((r) => setTimeout(r, 10))
      expect(applicationStore.getState().userSettings.webWidgetPort).toBe(0)
      expect(listenSpy).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('get-port')
    }
  })

  it('holds WS broadcast on cold relinked track start and emits a single Release B patch when V2 playingUri arrives', async () => {
    await import('./spotify/resolver')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetWss } = await import('./web-widget')
    const wss = getWebWidgetWss()

    const requestedUri = 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
    const playingUri = 'spotify:track:76nVSbl4LfZVALNIJ2sm3q'

    handleSpotifyTrackDataV2([
      {
        uri: requestedUri,
        name: 'Krack',
        albumOfTrack: {
          uri: 'spotify:album:5d36tohU6hNW0AK5sdmbZI',
          name: 'Nite Versions',
          coverArt: {
            sources: [
              {
                width: 640,
                height: 640,
                url: 'https://i.scdn.co/image/ab67616d0000b273dc21408c9baeb4180f50c4e7'
              }
            ]
          }
        },
        artists: {
          items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
        }
      }
    ])

    const wsClient = new FakeClientSocket()
    wss.clients.add(wsClient as unknown as WebSocket)
    wss.emit('connection', wsClient as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    // Connection sends initial idle snapshot; clear before track start.
    wsClient.sent.length = 0

    // Cold playingUri -> held (`isStateHealthy: false`), ZERO premature Release A patch!
    handleSpotifyPlayerState({
      timestamp: '1796997219912',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '326387',
      playback_speed: 1,
      playback_id: 'pb-ws-relink',
      track: {
        uri: playingUri,
        metadata: { requested_uri: requestedUri }
      }
    })
    expect(wsClient.sent).toHaveLength(0)

    // +120ms later: V2 returns playingUri (Release B) -> ONE clean WS patch with Release B artwork & album
    handleSpotifyTrackDataV2([
      {
        uri: playingUri,
        name: 'Krack',
        albumOfTrack: {
          uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
          name: 'Nite Versions',
          coverArt: {
            sources: [
              {
                width: 640,
                height: 640,
                url: 'https://i.scdn.co/image/ab67616d0000b273bb8bca02f672c64945486ab1'
              }
            ]
          }
        },
        artists: {
          items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
        }
      }
    ])

    expect(wsClient.sent).toHaveLength(1)
    const firstMsg = JSON.parse(wsClient.sent[0])
    expect(firstMsg.command).toBe('patch')
    expect(firstMsg.value.current.uri).toBe(playingUri)
    expect(firstMsg.value.current.album.images.large).toBe(
      'https://i.scdn.co/image/ab67616d0000b273bb8bca02f672c64945486ab1'
    )
  })

  it('sends zero 2nd WS patch when meta.is_explicit matches, and a metadata-only patch when isExplicit upgrades null -> true', async () => {
    await import('./spotify/resolver')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetWss } = await import('./web-widget')
    const wss = getWebWidgetWss()

    const req1 = 'spotify:track:ws-req-meta-exp'
    const play1 = 'spotify:track:ws-play-meta-exp'
    const req2 = 'spotify:track:ws-req-late-exp'
    const play2 = 'spotify:track:ws-play-late-exp'

    // Both playingUris are already warm (e.g. pre-resolved from queue without contentRating)
    handleSpotifyTrackDataV2([
      {
        uri: play1,
        name: 'Song 1',
        albumOfTrack: {
          uri: 'spotify:album:ws-p1',
          name: 'P1',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/p1' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:ar1', profile: { name: 'Ar1' } }] }
      },
      {
        uri: play2,
        name: 'Song 2',
        albumOfTrack: {
          uri: 'spotify:album:ws-p2',
          name: 'P2',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/p2' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:ar2', profile: { name: 'Ar2' } }] }
      }
    ])

    const wsClient = new FakeClientSocket()
    wss.clients.add(wsClient as unknown as WebSocket)
    wss.emit('connection', wsClient as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    wsClient.sent.length = 0

    // Case 1: meta.is_explicit is already 'false' -> late V2 contentRating NONE produces ZERO 2nd patch
    handleSpotifyPlayerState({
      timestamp: '1000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '200000',
      playback_id: 'pb-ws-1',
      track: { uri: play1, metadata: { requested_uri: req1, is_explicit: 'false' } }
    })
    expect(wsClient.sent).toHaveLength(1)

    handleSpotifyTrackDataV2([
      {
        uri: play1,
        name: 'Song 1',
        contentRating: { label: 'NONE' },
        albumOfTrack: {
          uri: 'spotify:album:ws-p1',
          name: 'P1',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/p1' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:ar1', profile: { name: 'Ar1' } }] }
      }
    ])
    expect(wsClient.sent).toHaveLength(1)

    // Case 2: both meta.is_explicit and play2 contentRating omitted -> late EXPLICIT sends metadata-only patch
    wsClient.sent.length = 0
    handleSpotifyPlayerState({
      timestamp: '2000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '200000',
      playback_id: 'pb-ws-2',
      track: { uri: play2, metadata: { requested_uri: req2 } }
    })
    expect(wsClient.sent).toHaveLength(1)
    expect(JSON.parse(wsClient.sent[0]).value.current).toMatchObject({
      uri: play2,
      isExplicit: null
    })

    handleSpotifyTrackDataV2([
      {
        uri: play2,
        name: 'Song 2',
        contentRating: { label: 'EXPLICIT' },
        albumOfTrack: {
          uri: 'spotify:album:ws-p2',
          name: 'P2',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/p2' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:ar2', profile: { name: 'Ar2' } }] }
      }
    ])
    expect(wsClient.sent).toHaveLength(2)
    expect(JSON.parse(wsClient.sent[1]).value.current).toMatchObject({
      uri: play2,
      isExplicit: true,
      album: { uri: 'spotify:album:ws-p2' }
    })
  })

  it('projects ?meta= & ?waveformBins=, emits lossless metaPatch with remove on live allowExtraMetadata OFF, caps ?patches=false timelines and unbinned tracks, and applies 4 MiB slow-consumer cap for timeline sockets', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataCache, EXT_AUDIO_ATTRIBUTES_V2, EXT_VISUAL_IDENTITY_TRAIT } =
      await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    const makeTrack = (i: number) => ({
      type: 'track' as const,
      uri: `spotify:track:m${i}`,
      name: `Track ${i}`,
      durationMs: 180_000,
      uid: `uid-${i}`,
      source: 'context' as const,
      playbackId: `pb-${i}`,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: `spotify:album:a${i}`, name: `Album ${i}`, images: null },
      artists: [{ uri: `spotify:artist:ar${i}`, name: `Artist ${i}` }]
    })

    const makeWaveform = (val: number) => ({
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 100,
      durationMs: 2000,
      peaks: new Uint8Array(100).fill(val),
      lows: new Uint8Array(100).fill(val),
      mids: new Uint8Array(100).fill(val),
      highs: new Uint8Array(100).fill(val)
    })

    // Seed passive colors + passive lyrics on m0 (must work even with allowExtraMetadata OFF!)
    // Seed active audio + active waveform on m0..m6 (7 tracks total to test <=5 unbinned cap!)
    const passiveColors = {
      accent: '#1db954',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    extendedMetadataCache.setLightKind(
      'spotify:track:m0',
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: passiveColors,
        colors: passiveColors,
        images: null
      },
      { etag: 'p', cacheTtlInSeconds: 600, source: 'passive' }
    )
    extendedMetadataCache.setPassiveLyrics('spotify:track:m0', {
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [{ startTimeMs: 1000, words: 'Line 1' }]
    })
    for (let i = 0; i <= 6; i++) {
      extendedMetadataCache.setLightKind(
        `spotify:track:m${i}`,
        EXT_AUDIO_ATTRIBUTES_V2,
        {
          bpm: 120 + i,
          key: 'C',
          mode: 'major',
          keyLabel: 'C Major',
          camelot: '8B',
          camelotColor: null
        },
        { etag: `a${i}`, cacheTtlInSeconds: 600, source: 'active' }
      )
      extendedMetadataCache.setWaveform(`spotify:track:m${i}`, makeWaveform(100 + i), {
        etag: `w${i}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
    }

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      current: makeTrack(0),
      queue: [1, 2, 3, 4, 5, 6].map((i) => ({ ...makeTrack(i), transitionIn: null })),
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    // /health reflects capabilities.extraMetadata dynamically
    expect(JSON.parse((await invokeExpress(app, '/health')).body).capabilities).toEqual({
      extraMetadata: true,
      passiveLyrics: true,
      playbackControl: false,
      search: false,
      lookup: true
    })

    // 1. Default HTTP /api/state omits `meta` completely
    const plainHttp = JSON.parse((await invokeExpress(app, '/api/state')).body)
    expect('meta' in plainHttp).toBe(false)

    // 2. HTTP /api/state with ?meta=colors,audio,waveform,lyrics&waveformBins=10 bins waveform to 10 bins
    const binnedHttp = JSON.parse(
      (await invokeExpress(app, '/api/state?meta=colors,audio,waveform,lyrics&waveformBins=10'))
        .body
    )
    expect(binnedHttp.meta.tracks['spotify:track:m0'].colors.accent).toBe('#1db954')
    expect(binnedHttp.meta.tracks['spotify:track:m0'].audio.bpm).toBe(120)
    expect(binnedHttp.meta.tracks['spotify:track:m0'].lyrics.lines[0].words).toBe('Line 1')
    expect(binnedHttp.meta.tracks['spotify:track:m0'].waveform.sampleCount).toBe(10)

    // 3. WS clients:
    //    - wsMeta: ?meta=colors,audio,waveform:queue,lyrics&queue=6 (unbinned full-res waveform capped to <=5 tracks!)
    //    - wsFullPatchesFalse: ?patches=false&meta=waveform:queue&queue=6 (capped to 'next' -> only m0 & m1!)
    //    - wsTimelineSlow: bufferedAmount=2_000_000 (allowed because timeline cap is 4 MiB!)
    //    - wsDefaultSlow: bufferedAmount=2_000_000 (terminated because default cap is 1 MiB!)
    const wsMeta = new FakeClientSocket()
    const wsFullPatchesFalse = new FakeClientSocket()
    const wsTimelineSlow = new FakeClientSocket()
    const wsDefaultSlow = new FakeClientSocket()
    wsTimelineSlow.bufferedAmount = 2_000_000
    wsDefaultSlow.bufferedAmount = 2_000_000

    wss.clients.add(wsMeta as unknown as WebSocket)
    wss.clients.add(wsFullPatchesFalse as unknown as WebSocket)
    wss.clients.add(wsTimelineSlow as unknown as WebSocket)
    wss.clients.add(wsDefaultSlow as unknown as WebSocket)

    wss.emit(
      'connection',
      wsMeta as unknown as WebSocket,
      {
        url: '/?meta=colors,audio,waveform:queue,lyrics&queue=6'
      } as http.IncomingMessage
    )
    wss.emit(
      'connection',
      wsFullPatchesFalse as unknown as WebSocket,
      {
        url: '/?patches=false&meta=waveform:queue&queue=6'
      } as http.IncomingMessage
    )
    wss.emit(
      'connection',
      wsTimelineSlow as unknown as WebSocket,
      {
        url: '/?meta=waveform'
      } as http.IncomingMessage
    )
    wss.emit(
      'connection',
      wsDefaultSlow as unknown as WebSocket,
      {
        url: '/'
      } as http.IncomingMessage
    )

    // Unbinned full-res waveform capped to <= 5 tracks (m0, m1, m2, m3, m4; m5 & m6 excluded!)
    const initialMeta = JSON.parse(wsMeta.sent[0]).value.meta
    const waveformUris = Object.keys(initialMeta.tracks).filter(
      (u) => initialMeta.tracks[u].waveform !== undefined
    )
    expect(waveformUris).toEqual([
      'spotify:track:m0',
      'spotify:track:m1',
      'spotify:track:m2',
      'spotify:track:m3',
      'spotify:track:m4'
    ])

    // ?patches=false caps waveform:queue -> waveform:next (only current m0 + next m1)
    const patchesFalseMeta = JSON.parse(wsFullPatchesFalse.sent[0]).value.meta
    expect(Object.keys(patchesFalseMeta.tracks).sort()).toEqual([
      'spotify:track:m0',
      'spotify:track:m1'
    ])

    // State update tests slow-consumer backpressure caps (4 MiB timeline vs 1 MiB default)
    applicationStore.setState({ positionMs: 5_000 })
    expect(wsTimelineSlow.terminated).toBe(false)
    expect(wsDefaultSlow.terminated).toBe(true)

    // 4. Toggling allowExtraMetadata OFF live removes active fields via lossless metaPatch.remove,
    //    while KEEPING passive colors & passive lyrics intact!
    wsMeta.sent.length = 0
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowExtraMetadata: false }
    }))
    // Allow microtask-coalesced meta broadcast to flush
    await Promise.resolve()
    await Promise.resolve()

    expect(wsMeta.sent).toHaveLength(1)
    const removalMsg = JSON.parse(wsMeta.sent[0])
    expect(removalMsg.command).toBe('patch')
    expect(removalMsg.value.metaPatch.remove.tracks['spotify:track:m0']).toEqual(
      expect.arrayContaining(['audio', 'waveform'])
    )
    expect(removalMsg.value.metaPatch.remove.tracks['spotify:track:m0']).not.toContain('colors')
    expect(removalMsg.value.metaPatch.remove.tracks['spotify:track:m0']).not.toContain('lyrics')
    expect(removalMsg.value.metaPatch.remove.tracks['spotify:track:m1']).toBe(true)

    // /health immediately reports extraMetadata: false while passiveLyrics remains true
    expect(JSON.parse((await invokeExpress(app, '/health')).body).capabilities).toEqual({
      extraMetadata: false,
      passiveLyrics: true,
      playbackControl: false,
      search: false,
      lookup: false
    })

    // Closing sockets emits close cleanly without throwing
    wsMeta.emit('close')
    wss.clients.clear()
  })

  it('caps unbinned waveform/vocals demand in recomputeMetaDemand and wakes fetcher when isLoggedIn flips null -> true', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataFetcher } = await import('./spotify/extended-metadata')

    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    const onAuthReadySpy = vi.spyOn(extendedMetadataFetcher, 'onAuthReady')
    const wss = getWebWidgetWss()

    const makeTrack = (i: number) => ({
      type: 'track' as const,
      uri: `spotify:track:d${i}`,
      name: `Track ${i}`,
      durationMs: 180_000,
      uid: `uid-${i}`,
      source: 'context' as const,
      playbackId: `pb-${i}`,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: `spotify:album:da${i}`, name: `Album ${i}`, images: null },
      artists: [{ uri: `spotify:artist:dar${i}`, name: `Artist ${i}` }]
    })

    applicationStore.setState((s) => ({
      isLoggedIn: null,
      isStateHealthy: true,
      isPlaying: true,
      current: makeTrack(0),
      queue: Array.from({ length: 10 }, (_, idx) => ({
        ...makeTrack(idx + 1),
        transitionIn: null
      })),
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    // Connect an unbinned client asking for waveform:queue + colors:queue across 10 queued tracks.
    // Colors may demand 10+buffer tracks, while unbinned waveform MUST be capped to
    // 5 projected + 2 lookahead tracks (never demanding d7..d10)!
    const wsUnbinned = new FakeClientSocket()
    wss.clients.add(wsUnbinned as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsUnbinned as unknown as WebSocket,
      { url: '/?queue=10&meta=colors:queue,waveform:queue' } as http.IncomingMessage
    )

    const unbinnedDemand = setDemandSpy.mock.calls.at(-1)?.[0]
    expect(unbinnedDemand).toBeDefined()
    const waveformTargets = unbinnedDemand!.tracks.filter((t) => t.fields.has('waveform'))
    expect(waveformTargets.map((t) => t.exposedUri)).toEqual([
      'spotify:track:d0',
      'spotify:track:d1',
      'spotify:track:d2',
      'spotify:track:d3',
      'spotify:track:d4',
      'spotify:track:d5',
      'spotify:track:d6'
    ])
    expect(waveformTargets.slice(0, 2).every((t) => t.priority === 'high')).toBe(true)
    expect(waveformTargets.slice(2).every((t) => t.priority === 'low')).toBe(true)
    const colorDemandCount = unbinnedDemand!.tracks.filter((t) => t.fields.has('colors')).length
    expect(colorDemandCount).toBe(11)

    // Boot auth transition: isLoggedIn null -> true wakes fetcher immediately!
    onAuthReadySpy.mockClear()
    applicationStore.setState({ isLoggedIn: true })
    expect(onAuthReadySpy).toHaveBeenCalledTimes(1)

    wsUnbinned.emit('close')
    wss.clients.clear()
  })

  it('pre-warms incoming tracks across live WS scopes without leaking into WS projection or one-shot HTTP /api/state', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataCache, extendedMetadataFetcher } =
      await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    const fetchOneShotSpy = vi
      .spyOn(extendedMetadataFetcher, 'fetchOneShotDemand')
      .mockResolvedValue()

    const makeTrack = (id: string) => ({
      type: 'track' as const,
      uri: `spotify:track:${id}`,
      name: `Track ${id}`,
      durationMs: 180_000,
      uid: `uid-${id}`,
      source: 'context' as const,
      playbackId: `pb-${id}`,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: `spotify:album:alb-${id}`, name: `Album ${id}`, images: null },
      artists: [{ uri: `spotify:artist:art-${id}`, name: `Artist ${id}` }]
    })

    const makeWaveform = (val: number) => ({
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 16,
      durationMs: 320,
      peaks: new Uint8Array(16).fill(val),
      lows: new Uint8Array(16).fill(val),
      mids: new Uint8Array(16).fill(val),
      highs: new Uint8Array(16).fill(val)
    })

    const t0 = makeTrack('p0')
    const q = [1, 2, 3, 4, 5, 6].map((i) => ({ ...makeTrack(`q${i}`), transitionIn: null }))
    const upcomingTo = makeTrack('up99')
    const prev = [1, 2, 3, 4, 5].map((i) => ({ ...makeTrack(`prev${i}`), playedAt: 1000 + i }))

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      current: t0,
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 165_000,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: t0,
        to: upcomingTo,
        curves: null,
        effects: null
      },
      queue: q,
      previous: prev,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    // 1. `current` scope: high-priority current + low-priority lookahead queue[0] & distinct upcoming.to
    const wsCurrent = new FakeClientSocket()
    wss.clients.add(wsCurrent as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsCurrent as unknown as WebSocket,
      { url: '/?meta=waveform,album,artist' } as http.IncomingMessage
    )

    const currentDemand = setDemandSpy.mock.calls.at(-1)![0]
    expect(currentDemand.tracks.map((t) => ({ uri: t.exposedUri, priority: t.priority }))).toEqual([
      { uri: 'spotify:track:p0', priority: 'high' },
      { uri: 'spotify:track:q1', priority: 'low' },
      { uri: 'spotify:track:up99', priority: 'low' }
    ])
    expect(currentDemand.albums).toEqual([
      { uri: 'spotify:album:alb-p0', priority: 'high' },
      { uri: 'spotify:album:alb-q1', priority: 'low' },
      { uri: 'spotify:album:alb-up99', priority: 'low' }
    ])
    expect(currentDemand.artists).toEqual([
      { uri: 'spotify:artist:art-p0', priority: 'high' },
      { uri: 'spotify:artist:art-q1', priority: 'low' },
      { uri: 'spotify:artist:art-up99', priority: 'low' }
    ])

    // Landing pre-warmed q1 & up99 waveforms in server cache emits ZERO WS traffic to `current`-scope client
    wsCurrent.sent.length = 0
    extendedMetadataCache.setWaveform('spotify:track:q1', makeWaveform(111), {
      etag: 'wq1',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    extendedMetadataCache.setWaveform('spotify:track:up99', makeWaveform(199), {
      etag: 'wup',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(wsCurrent.sent).toHaveLength(0)

    // When track switches to q1, the track-change patch immediately includes the pre-warmed waveform!
    applicationStore.setState({
      current: makeTrack('q1'),
      transition: null,
      queue: q.slice(1)
    })
    expect(wsCurrent.sent).toHaveLength(1)
    const switchMsg = JSON.parse(wsCurrent.sent[0])
    expect(switchMsg.command).toBe('patch')
    expect(switchMsg.value.current.uri).toBe('spotify:track:q1')
    expect(switchMsg.value.metaPatch.tracks['spotify:track:q1'].waveform.sampleCount).toBe(16)

    // Restore state with upcoming transition for remaining scope assertions
    wss.clients.delete(wsCurrent as unknown as WebSocket)
    wsCurrent.emit('close')
    applicationStore.setState({
      current: t0,
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 165_000,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: t0,
        to: upcomingTo,
        curves: null,
        effects: null
      },
      queue: q,
      previous: prev
    })

    // 2. `current` scope with transitions=false must NOT pre-warm upcoming.to
    const wsCurrentNoTrans = new FakeClientSocket()
    wss.clients.add(wsCurrentNoTrans as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsCurrentNoTrans as unknown as WebSocket,
      { url: '/?transitions=false&meta=waveform' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:p0', priority: 'high' },
      { uri: 'spotify:track:q1', priority: 'low' }
    ])
    wss.clients.delete(wsCurrentNoTrans as unknown as WebSocket)
    wsCurrentNoTrans.emit('close')

    // 3. `next` scope: high-priority current + queue[0] + distinct upcoming.to, low-priority queue[1],
    //    and WS projection includes upcoming.to alongside queue[0] (without leaking queue[1])
    extendedMetadataCache.setWaveform('spotify:track:p0', makeWaveform(100), {
      etag: 'wp0',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    extendedMetadataCache.setWaveform('spotify:track:q2', makeWaveform(122), {
      etag: 'wq2',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    const wsNext = new FakeClientSocket()
    wss.clients.add(wsNext as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsNext as unknown as WebSocket,
      { url: '/?meta=waveform:next' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:p0', priority: 'high' },
      { uri: 'spotify:track:q1', priority: 'high' },
      { uri: 'spotify:track:up99', priority: 'high' },
      { uri: 'spotify:track:q2', priority: 'low' }
    ])
    const nextProjectedUris = Object.keys(JSON.parse(wsNext.sent[0]).value.meta.tracks).sort()
    expect(nextProjectedUris).toEqual([
      'spotify:track:p0',
      'spotify:track:q1',
      'spotify:track:up99'
    ])
    wss.clients.delete(wsNext as unknown as WebSocket)
    wsNext.emit('close')

    // 4. `queue` scope (queue=3, unbinned, no upcoming transition): WS projection sends 4 tracks (p0..q3),
    //    server demand adds +2 low-priority lookahead (q4, q5) and excludes q6!
    applicationStore.setState({ transition: null })
    for (const id of ['q3', 'q4', 'q5', 'q6']) {
      extendedMetadataCache.setWaveform(`spotify:track:${id}`, makeWaveform(130), {
        etag: `w${id}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
    }
    const wsQueue3 = new FakeClientSocket()
    wss.clients.add(wsQueue3 as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsQueue3 as unknown as WebSocket,
      { url: '/?queue=3&meta=waveform:queue' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:p0', priority: 'high' },
      { uri: 'spotify:track:q1', priority: 'high' },
      { uri: 'spotify:track:q2', priority: 'low' },
      { uri: 'spotify:track:q3', priority: 'low' },
      { uri: 'spotify:track:q4', priority: 'low' },
      { uri: 'spotify:track:q5', priority: 'low' }
    ])
    expect(Object.keys(JSON.parse(wsQueue3.sent[0]).value.meta.tracks)).toEqual([
      'spotify:track:p0',
      'spotify:track:q1',
      'spotify:track:q2',
      'spotify:track:q3'
    ])
    wss.clients.delete(wsQueue3 as unknown as WebSocket)
    wsQueue3.emit('close')

    // 5. `all` scope with queue=0 & previous=5 (unbinned): WS projection caps at 5 tracks
    //    (p0, q1, prev1, prev2, prev3), while server demand also pre-warms q2 and excludes prev4/prev5
    for (const id of ['prev1', 'prev2', 'prev3', 'prev4', 'prev5']) {
      extendedMetadataCache.setWaveform(`spotify:track:${id}`, makeWaveform(140), {
        etag: `w${id}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
    }
    const wsAllPrev = new FakeClientSocket()
    wss.clients.add(wsAllPrev as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsAllPrev as unknown as WebSocket,
      { url: '/?previous=5&meta=waveform:all' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:p0', priority: 'high' },
      { uri: 'spotify:track:q1', priority: 'high' },
      { uri: 'spotify:track:q2', priority: 'low' },
      { uri: 'spotify:track:prev1', priority: 'low' },
      { uri: 'spotify:track:prev2', priority: 'low' },
      { uri: 'spotify:track:prev3', priority: 'low' }
    ])
    expect(Object.keys(JSON.parse(wsAllPrev.sent[0]).value.meta.tracks)).toEqual([
      'spotify:track:p0',
      'spotify:track:q1',
      'spotify:track:prev1',
      'spotify:track:prev2',
      'spotify:track:prev3'
    ])
    wss.clients.delete(wsAllPrev as unknown as WebSocket)
    wsAllPrev.emit('close')

    // 6. One-shot HTTP /api/state stays strictly scoped with zero lookahead
    applicationStore.setState({
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 165_000,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: t0,
        to: upcomingTo,
        curves: null,
        effects: null
      }
    })
    extendedMetadataCache.clearAll()
    extendedMetadataFetcher.setAccessToken('tok-http-scope')
    fetchOneShotSpy.mockClear()
    await invokeExpress(app, '/api/state?meta=waveform')
    expect(fetchOneShotSpy).toHaveBeenCalledTimes(1)
    expect(fetchOneShotSpy.mock.calls[0][0].tracks.map((t) => t.exposedUri)).toEqual([
      'spotify:track:p0'
    ])

    fetchOneShotSpy.mockClear()
    await invokeExpress(app, '/api/state?meta=waveform:next')
    expect(fetchOneShotSpy).toHaveBeenCalledTimes(1)
    expect(fetchOneShotSpy.mock.calls[0][0].tracks.map((t) => t.exposedUri)).toEqual([
      'spotify:track:p0',
      'spotify:track:q1',
      'spotify:track:up99'
    ])

    fetchOneShotSpy.mockRestore()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
    wss.clients.clear()
  })

  it('handles mixed unbinned timeline scopes, non-track/duplicate queue items, active transitions, and ?patches=false lookahead cleanly', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataCache, extendedMetadataFetcher } =
      await import('./spotify/extended-metadata')

    const wss = getWebWidgetWss()
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')

    const makeTrack = (id: string, isLocal = false) => ({
      type: 'track' as const,
      uri: isLocal ? `spotify:local:Art:Alb:${id}:120` : `spotify:track:${id}`,
      name: `Track ${id}`,
      durationMs: 180_000,
      uid: `uid-${id}`,
      source: 'context' as const,
      playbackId: `pb-${id}`,
      isLocal,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: `spotify:album:alb-${id}`, name: `Album ${id}`, images: null },
      artists: [{ uri: `spotify:artist:art-${id}`, name: `Artist ${id}` }]
    })

    const makeEpisode = (id: string) => ({
      type: 'episode' as const,
      uri: `spotify:episode:${id}`,
      name: `Episode ${id}`,
      durationMs: 600_000,
      uid: `uid-ep-${id}`,
      source: 'context' as const,
      isExplicit: false,
      images: null,
      show: { uri: `spotify:show:sh-${id}`, name: `Show ${id}`, publisher: 'Pub', images: null },
      transitionIn: null
    })

    const makeWaveform = (val: number) => ({
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 8,
      durationMs: 160,
      peaks: new Uint8Array(8).fill(val),
      lows: new Uint8Array(8).fill(val),
      mids: new Uint8Array(8).fill(val),
      highs: new Uint8Array(8).fill(val)
    })

    const makeVocals = (val: number) => ({
      sampleRate: 22050,
      sampleWindowSizeMs: 20,
      sampleCount: 8,
      durationMs: 160,
      peak: val,
      activity: new Uint8Array(8).fill(val)
    })

    const t0 = makeTrack('m0')
    const q = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({ ...makeTrack(`mq${i}`), transitionIn: null }))
    const prev = [1, 2, 3, 4, 5].map((i) => ({ ...makeTrack(`mp${i}`), playedAt: 2000 + i }))

    extendedMetadataCache.clearAll()
    for (const item of [t0, ...q, ...prev]) {
      extendedMetadataCache.setWaveform(item.uri, makeWaveform(150), {
        etag: `w-${item.uri}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
      extendedMetadataCache.setVocals(item.uri, makeVocals(80), {
        etag: `v-${item.uri}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
    }

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      current: t0,
      transition: null,
      queue: q,
      previous: prev,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    // 1. Mixed unbinned scopes: `waveform:current,vocals:queue` with `queue=10`
    const wsMixedQueue = new FakeClientSocket()
    wss.clients.add(wsMixedQueue as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsMixedQueue as unknown as WebSocket,
      { url: '/?queue=10&meta=waveform:current,vocals:queue' } as http.IncomingMessage
    )
    const mixedQueueDemand = setDemandSpy.mock.calls.at(-1)![0]
    expect(
      mixedQueueDemand.tracks.filter((t) => t.fields.has('waveform')).map((t) => t.exposedUri)
    ).toEqual(['spotify:track:m0', 'spotify:track:mq1'])
    expect(
      mixedQueueDemand.tracks.filter((t) => t.fields.has('vocals')).map((t) => t.exposedUri)
    ).toEqual([
      'spotify:track:m0',
      'spotify:track:mq1',
      'spotify:track:mq2',
      'spotify:track:mq3',
      'spotify:track:mq4',
      'spotify:track:mq5',
      'spotify:track:mq6'
    ])
    const mixedQueueProj = JSON.parse(wsMixedQueue.sent[0]).value.meta.tracks as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(mixedQueueProj).filter((u) => 'waveform' in mixedQueueProj[u])).toEqual([
      'spotify:track:m0'
    ])
    expect(Object.keys(mixedQueueProj).filter((u) => 'vocals' in mixedQueueProj[u])).toEqual([
      'spotify:track:m0',
      'spotify:track:mq1',
      'spotify:track:mq2',
      'spotify:track:mq3',
      'spotify:track:mq4'
    ])
    wss.clients.delete(wsMixedQueue as unknown as WebSocket)
    wsMixedQueue.emit('close')

    // 2. Mixed unbinned scopes: `waveform:current,vocals:all` with `queue=0&previous=5`
    const wsMixedAll = new FakeClientSocket()
    wss.clients.add(wsMixedAll as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsMixedAll as unknown as WebSocket,
      { url: '/?previous=5&meta=waveform:current,vocals:all' } as http.IncomingMessage
    )
    const mixedAllDemand = setDemandSpy.mock.calls.at(-1)![0]
    expect(
      mixedAllDemand.tracks.filter((t) => t.fields.has('waveform')).map((t) => t.exposedUri)
    ).toEqual(['spotify:track:m0', 'spotify:track:mq1'])
    expect(
      mixedAllDemand.tracks.filter((t) => t.fields.has('vocals')).map((t) => t.exposedUri)
    ).toEqual([
      'spotify:track:m0',
      'spotify:track:mq1',
      'spotify:track:mq2',
      'spotify:track:mp1',
      'spotify:track:mp2',
      'spotify:track:mp3'
    ])
    const mixedAllProj = JSON.parse(wsMixedAll.sent[0]).value.meta.tracks as Record<
      string,
      Record<string, unknown>
    >
    expect(Object.keys(mixedAllProj).filter((u) => 'waveform' in mixedAllProj[u])).toEqual([
      'spotify:track:m0'
    ])
    expect(Object.keys(mixedAllProj).filter((u) => 'vocals' in mixedAllProj[u])).toEqual([
      'spotify:track:m0',
      'spotify:track:mq1',
      'spotify:track:mp1',
      'spotify:track:mp2',
      'spotify:track:mp3'
    ])
    wss.clients.delete(wsMixedAll as unknown as WebSocket)
    wsMixedAll.emit('close')

    // 3. Non-track queue items (local file + podcast episode) & duplicate URIs in queue
    const localQueueItem = { ...makeTrack('loc1', true), transitionIn: null }
    const episodeQueueItem = makeEpisode('ep1')
    applicationStore.setState({
      queue: [
        episodeQueueItem,
        localQueueItem,
        { ...makeTrack('m0'), transitionIn: null }, // duplicate of current
        { ...makeTrack('mq1'), transitionIn: null },
        { ...makeTrack('mq1'), transitionIn: null }, // duplicate queue track
        { ...makeTrack('mq2'), transitionIn: null },
        { ...makeTrack('mq3'), transitionIn: null },
        { ...makeTrack('mq4'), transitionIn: null }
      ]
    })
    const wsMixedItems = new FakeClientSocket()
    wss.clients.add(wsMixedItems as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsMixedItems as unknown as WebSocket,
      { url: '/?queue=6&meta=colors:current,waveform:queue' } as http.IncomingMessage
    )
    const mixedItemsDemand = setDemandSpy.mock.calls.at(-1)![0]
    // colors:current pre-warms episode at queue[0] (episodes support colors)
    expect(
      mixedItemsDemand.tracks
        .filter((t) => t.fields.has('colors'))
        .map((t) => ({
          uri: t.exposedUri,
          priority: t.priority
        }))
    ).toEqual([
      { uri: 'spotify:track:m0', priority: 'high' },
      { uri: 'spotify:episode:ep1', priority: 'low' }
    ])
    // waveform:queue skips episode, local file, and duplicate URIs while pre-warming +2 tracks
    expect(
      mixedItemsDemand.tracks.filter((t) => t.fields.has('waveform')).map((t) => t.exposedUri)
    ).toEqual([
      'spotify:track:m0',
      'spotify:track:mq1',
      'spotify:track:mq2',
      'spotify:track:mq3',
      'spotify:track:mq4'
    ])
    wss.clients.delete(wsMixedItems as unknown as WebSocket)
    wsMixedItems.emit('close')

    // 4. Active transition: transitions=true demands both active decks high + queue[0] low;
    //    transitions=false demands only current high + queue[0] low
    const fromDeck = makeTrack('deckA')
    applicationStore.setState({
      current: t0,
      queue: q,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 2_000,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: fromDeck,
        to: t0,
        fromTiming: { positionMs: 165_000, durationMs: 180_000, playbackSpeed: 1 },
        toTiming: { positionMs: 2_000, durationMs: 180_000, playbackSpeed: 1 },
        curves: null,
        effects: null
      }
    })
    const wsActiveOn = new FakeClientSocket()
    wss.clients.add(wsActiveOn as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsActiveOn as unknown as WebSocket,
      { url: '/?meta=waveform' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:m0', priority: 'high' },
      { uri: 'spotify:track:deckA', priority: 'high' },
      { uri: 'spotify:track:mq1', priority: 'low' }
    ])
    wss.clients.delete(wsActiveOn as unknown as WebSocket)
    wsActiveOn.emit('close')

    const wsActiveOff = new FakeClientSocket()
    wss.clients.add(wsActiveOff as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsActiveOff as unknown as WebSocket,
      { url: '/?transitions=false&meta=waveform' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:m0', priority: 'high' },
      { uri: 'spotify:track:mq1', priority: 'low' }
    ])
    wss.clients.delete(wsActiveOff as unknown as WebSocket)
    wsActiveOff.emit('close')

    // 5. `?patches=false` live WS caps waveform:queue -> waveform:next, pre-warms queue[1] at low
    //    priority, and emits ZERO extra WS frames when pre-warmed queue[1] lands in cache — even
    //    when sharing `metaProjectionKey` with another patched client that initialized separately
    applicationStore.setState({ transition: null })
    extendedMetadataCache.clearAll()
    extendedMetadataCache.setWaveform('spotify:track:m0', makeWaveform(160), {
      etag: 'w-m0-np',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    const wsPatchedPeer = new FakeClientSocket()
    wss.clients.add(wsPatchedPeer as unknown as WebSocket)
    wss.emit(
      'connection',
      wsPatchedPeer as unknown as WebSocket,
      { url: '/?meta=waveform:next' } as http.IncomingMessage
    )
    const wsNoPatches = new FakeClientSocket()
    wss.clients.add(wsNoPatches as unknown as WebSocket)
    setDemandSpy.mockClear()
    wss.emit(
      'connection',
      wsNoPatches as unknown as WebSocket,
      { url: '/?patches=false&queue=10&meta=waveform:queue' } as http.IncomingMessage
    )
    expect(
      setDemandSpy.mock.calls.at(-1)![0].tracks.map((t) => ({
        uri: t.exposedUri,
        priority: t.priority
      }))
    ).toEqual([
      { uri: 'spotify:track:m0', priority: 'high' },
      { uri: 'spotify:track:mq1', priority: 'high' },
      { uri: 'spotify:track:mq2', priority: 'low' }
    ])
    wsPatchedPeer.sent.length = 0
    wsNoPatches.sent.length = 0
    extendedMetadataCache.setWaveform('spotify:track:mq2', makeWaveform(170), {
      etag: 'w-mq2-np',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(wsPatchedPeer.sent).toHaveLength(0)
    expect(wsNoPatches.sent).toHaveLength(0)

    wss.clients.delete(wsPatchedPeer as unknown as WebSocket)
    wsPatchedPeer.emit('close')
    wss.clients.delete(wsNoPatches as unknown as WebSocket)
    wsNoPatches.emit('close')
    setDemandSpy.mockRestore()
    wss.clients.clear()
  })

  it('completes an end-to-end HTTP + WebSocket wire round-trip between web-widget and @spotilocal/client including TypedArray auto-decoding and live metaPatch updates/removals', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataCache, EXT_AUDIO_ATTRIBUTES_V2, EXT_VISUAL_IDENTITY_TRAIT } =
      await import('./spotify/extended-metadata')
    const {
      createSpotilocalClient,
      fetchSpotilocalHealth,
      fetchSpotilocalState,
      getBeatStateAt,
      sampleVocalsAt,
      sampleWaveformAt
    } = await import('@spotilocal/client')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    const track = {
      type: 'track' as const,
      uri: 'spotify:track:loop1',
      name: 'Loopback Song',
      durationMs: 200_000,
      uid: 'uid-loop-1',
      source: 'context' as const,
      playbackId: 'pb-loop-1',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:loopAlb', name: 'Loop Album', images: null },
      artists: [{ uri: 'spotify:artist:loopArt', name: 'Loop Artist' }]
    }

    const passiveColors = {
      accent: '#1db954',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    extendedMetadataCache.setLightKind(
      track.uri,
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: passiveColors,
        colors: passiveColors,
        images: null
      },
      { etag: 'p-loop', cacheTtlInSeconds: 600, source: 'passive' }
    )
    extendedMetadataCache.setWaveform(
      track.uri,
      {
        sampleRate: 44100,
        sampleWindowSizeMs: 20,
        sampleCount: 16,
        durationMs: 320,
        peaks: new Uint8Array(16).fill(255),
        lows: new Uint8Array(16).fill(255),
        mids: new Uint8Array(16).fill(128),
        highs: new Uint8Array(16).fill(64)
      },
      { etag: 'w-loop', cacheTtlInSeconds: 600, source: 'active' }
    )
    extendedMetadataCache.setBeats(
      track.uri,
      {
        beatsPerBar: 4,
        count: 2,
        timesMs: new Float32Array([0, 500]),
        beatInBar: new Uint8Array([1, 2]),
        barIndices: new Uint16Array([0, 0])
      },
      { etag: 'b-loop', cacheTtlInSeconds: 600, source: 'active' }
    )
    extendedMetadataCache.setVocals(
      track.uri,
      {
        sampleRate: 22050,
        sampleWindowSizeMs: 20,
        sampleCount: 16,
        durationMs: 320,
        peak: 80,
        activity: new Uint8Array(16).fill(80)
      },
      { etag: 'v-loop', cacheTtlInSeconds: 600, source: 'active' }
    )

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      positionMs: 100,
      durationMs: 200_000,
      playbackSpeed: 1,
      lastUpdatedAt: Date.now(),
      current: track,
      queue: [],
      previous: [],
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowExtraMetadata: true
      }
    }))

    // Bridge @spotilocal/client HTTP fetch directly to the real Express app.
    const bridgeFetch = (async (input: string | URL | Request) => {
      const parsed = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      )
      const res = await invokeExpress(app, `${parsed.pathname}${parsed.search}`, {
        host: parsed.host
      })
      return new Response(res.body, {
        status: res.status,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof globalThis.fetch

    // Bridge @spotilocal/client WebSocket directly to the real WebSocketServer connection handler.
    const serverSockets: FakeClientSocket[] = []
    class BridgeWebSocket {
      readyState: number = WebSocket.OPEN
      private readonly listeners = new Map<string, Set<(event?: unknown) => void>>()
      private readonly serverSide = new FakeClientSocket()

      constructor(url: string) {
        serverSockets.push(this.serverSide)
        const parsed = new URL(url)
        this.serverSide.send.mockImplementation((data: string) => {
          this.serverSide.sent.push(data)
          queueMicrotask(() => {
            if (this.readyState === WebSocket.OPEN) {
              this.dispatch('message', { data })
            }
          })
        })
        queueMicrotask(() => {
          if (this.readyState !== WebSocket.OPEN) return
          this.dispatch('open')
          wss.clients.add(this.serverSide as unknown as WebSocket)
          wss.emit(
            'connection',
            this.serverSide as unknown as WebSocket,
            { url: `${parsed.pathname}${parsed.search}` } as http.IncomingMessage
          )
        })
      }

      addEventListener(type: string, listener: (event?: unknown) => void) {
        let set = this.listeners.get(type)
        if (!set) {
          set = new Set()
          this.listeners.set(type, set)
        }
        set.add(listener)
      }

      private dispatch(type: string, event?: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(event)
        }
      }

      close() {
        this.readyState = WebSocket.CLOSED
        this.serverSide.readyState = WebSocket.CLOSED
        wss.clients.delete(this.serverSide as unknown as WebSocket)
        this.serverSide.emit('close')
        this.dispatch('close')
      }
    }

    const client = createSpotilocalClient({
      WebSocket: BridgeWebSocket as unknown as typeof globalThis.WebSocket,
      reconnect: false,
      meta: ['colors', 'audio', 'waveform', 'beats', 'vocals'],
      waveformBins: 8
    })

    try {
      // 1. Real Express /health + /api/state through @spotilocal/client
      const health = await fetchSpotilocalHealth({ fetch: bridgeFetch })
      expect(health.schemaVersion).toBe(3)
      expect(health.capabilities).toEqual({
        extraMetadata: true,
        passiveLyrics: true,
        playbackControl: false,
        search: false,
        lookup: true
      })

      const httpState = await fetchSpotilocalState({
        fetch: bridgeFetch,
        meta: ['colors', 'waveform', 'beats', 'vocals'],
        waveformBins: 8
      })
      const httpTrackMeta = httpState.meta?.tracks[track.uri]
      expect(httpTrackMeta?.waveform?.peaks).toBeInstanceOf(Uint8Array)
      expect(httpTrackMeta?.waveform?.sampleCount).toBe(8)
      expect(httpTrackMeta?.beats?.timesMs).toBeInstanceOf(Float32Array)
      expect(httpTrackMeta?.beats?.barIndices).toBeInstanceOf(Uint16Array)
      expect(httpTrackMeta?.vocals?.activity).toBeInstanceOf(Uint8Array)
      expect(httpTrackMeta?.vocals?.sampleCount).toBe(8)

      // 2. Real WS connect -> initial `state` with decoded TypedArrays
      client.connect()
      await vi.waitFor(() => {
        expect(client.getState()?.current?.uri).toBe(track.uri)
      })
      const initialMeta = client.getState()!.meta!.tracks[track.uri]
      expect(initialMeta.colors?.accent).toBe('#1db954')
      expect(sampleWaveformAt(initialMeta.waveform, 100)?.peak).toBeCloseTo(1)
      expect(getBeatStateAt(initialMeta.beats, 100)?.isDownbeat).toBe(true)
      expect(sampleVocalsAt(initialMeta.vocals, 100)).toBeCloseTo(0.8)

      // 3. Live cache arrival -> lossless `metaPatch` adds `audio` over WS
      extendedMetadataCache.setLightKind(
        track.uri,
        EXT_AUDIO_ATTRIBUTES_V2,
        {
          bpm: 128.5,
          key: 'F#',
          mode: 'minor',
          keyLabel: 'F# Minor',
          camelot: '11A',
          camelotColor: '#abcdef'
        },
        { etag: 'a-loop', cacheTtlInSeconds: 600, source: 'active' }
      )
      await vi.waitFor(() => {
        expect(client.getState()?.meta?.tracks[track.uri]?.audio?.bpm).toBe(128.5)
      })

      // 4. Live allowExtraMetadata -> false sends lossless `metaPatch.remove`, keeping passive `colors`!
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, allowExtraMetadata: false }
      }))
      await vi.waitFor(() => {
        const tm = client.getState()?.meta?.tracks[track.uri]
        expect(tm?.audio).toBeUndefined()
        expect(tm?.waveform).toBeUndefined()
        expect(tm?.beats).toBeUndefined()
        expect(tm?.vocals).toBeUndefined()
        expect(tm?.colors?.accent).toBe('#1db954')
      })
    } finally {
      client.disconnect()
      for (const s of serverSockets) {
        wss.clients.delete(s as unknown as WebSocket)
      }
    }
  })

  it('supports cold GET /api/state?meta=... one-shot fetch, sync fast paths, bounded <=1500ms wait, req close cleanup, and null -> false token wipe', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp } = await import('./web-widget')
    const { extendedMetadataCache, extendedMetadataFetcher, EXT_AUDIO_ATTRIBUTES_V2 } =
      await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()

    const encodeVarint = (v: number): number[] => {
      const out: number[] = []
      let n = v >>> 0
      while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80)
        n >>>= 7
      }
      out.push(n)
      return out
    }
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const total = arrs.reduce((sum, a) => sum + a.byteLength, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const a of arrs) {
        out.set(a, off)
        off += a.byteLength
      }
      return out
    }
    const pbBytesField = (field: number, data: Uint8Array): Uint8Array =>
      concat(
        new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(data.length)]),
        data
      )
    const pbVarintField = (field: number, value: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field << 3), ...encodeVarint(value)])
    const pbFloat64Field = (field: number, value: number): Uint8Array => {
      const buf = new ArrayBuffer(8)
      new DataView(buf).setFloat64(0, value, true)
      return concat(new Uint8Array(encodeVarint((field << 3) | 1)), new Uint8Array(buf))
    }
    const makeAudioProtoResponse = (entityUri: string, bpm: number): Response => {
      const audioPayload = pbFloat64Field(1, bpm)
      const header = concat(pbVarintField(1, 200), pbVarintField(4, 600))
      const anyMsg = pbBytesField(2, audioPayload)
      const entityData = concat(
        pbBytesField(1, header),
        pbBytesField(2, new TextEncoder().encode(entityUri)),
        pbBytesField(3, anyMsg)
      )
      const arrayMsg = concat(
        pbVarintField(2, EXT_AUDIO_ATTRIBUTES_V2),
        pbBytesField(3, entityData)
      )
      const root = pbBytesField(2, arrayMsg)
      return new Response(Buffer.from(root), { status: 200 })
    }

    const track = {
      type: 'track' as const,
      uri: 'spotify:track:coldHttp1',
      name: 'Cold Track',
      durationMs: 180_000,
      uid: 'uid-cold-1',
      source: 'context' as const,
      playbackId: 'pb-cold-1',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:coldAlb1', name: 'Cold Album', images: null },
      artists: [{ uri: 'spotify:artist:coldArt1', name: 'Cold Artist' }]
    }

    // 1. Boot null -> false login transition wipes any token captured during boot (isLoggedIn === null)
    applicationStore.setState((s) => ({
      isLoggedIn: null,
      isStateHealthy: true,
      isPlaying: true,
      current: track,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    extendedMetadataFetcher.setAccessToken('boot-token-to-wipe')
    expect(extendedMetadataFetcher.hasAccessToken()).toBe(true)

    applicationStore.setState({ isLoggedIn: false })
    expect(extendedMetadataFetcher.hasAccessToken()).toBe(false)

    // 2. Sync fast paths (0 network calls): logged out / allowExtraMetadata false / no token / passive-only lyrics
    mockNetFetch.mockReset()
    const loggedOutRes = JSON.parse((await invokeExpress(app, '/api/state?meta=audio')).body)
    expect(loggedOutRes.meta.tracks).toEqual({})
    expect(mockNetFetch).not.toHaveBeenCalled()

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, allowExtraMetadata: false }
    }))
    extendedMetadataFetcher.setAccessToken('live-http-token')
    const disabledRes = JSON.parse((await invokeExpress(app, '/api/state?meta=audio')).body)
    expect(disabledRes.meta.tracks).toEqual({})
    expect(mockNetFetch).not.toHaveBeenCalled()

    // Re-enable allowExtraMetadata; passive-only `?meta=lyrics` must NOT trigger active fetch
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const lyricsOnlyRes = JSON.parse((await invokeExpress(app, '/api/state?meta=lyrics')).body)
    expect(lyricsOnlyRes.meta.tracks).toEqual({})
    expect(mockNetFetch).not.toHaveBeenCalled()

    // 3. Cold GET /api/state?meta=audio with NO active WS triggers immediate one-shot fetch and resolves early with data!
    mockNetFetch.mockResolvedValueOnce(makeAudioProtoResponse(track.uri, 128))
    const coldRes = JSON.parse((await invokeExpress(app, '/api/state?meta=audio')).body)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    expect(coldRes.meta.tracks[track.uri].audio.bpm).toBeCloseTo(128)

    // 4. Warm second call hits sync fast path (0 additional network calls)
    const warmRes = JSON.parse((await invokeExpress(app, '/api/state?meta=audio')).body)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    expect(warmRes.meta.tracks[track.uri].audio.bpm).toBeCloseTo(128)

    // 5. Concurrent cold GET /api/state?meta=audio calls deduplicate into ONE Spotify POST and both resolve early
    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    let resolveConcurrent!: (res: Response) => void
    mockNetFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveConcurrent = resolve
        })
    )
    const concA = invokeExpress(app, '/api/state?meta=audio')
    const concB = invokeExpress(app, '/api/state?meta=audio')
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    resolveConcurrent(makeAudioProtoResponse(track.uri, 135))
    const [resA, resB] = await Promise.all([concA, concB])
    expect(JSON.parse(resA.body).meta.tracks[track.uri].audio.bpm).toBeCloseTo(135)
    expect(JSON.parse(resB.body).meta.tracks[track.uri].audio.bpm).toBeCloseTo(135)

    // 6. Cold wait is bounded <= 1500 ms when Spotify is slow, and leaves no permanent demand behind
    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    vi.useFakeTimers()
    try {
      let resolveSlowFetch!: (res: Response) => void
      mockNetFetch.mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveSlowFetch = resolve
          })
      )

      const slowPromise = invokeExpress(app, '/api/state?meta=audio')
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_500)
      const timedOutRes = JSON.parse((await slowPromise).body)
      expect(timedOutRes.meta.tracks).toEqual({})

      // Resolve slow fetch in background and drain until cached, then clear cache & advance timers:
      // ZERO additional fetches may occur (no permanent demand left behind!)
      resolveSlowFetch(makeAudioProtoResponse(track.uri, 122))
      await vi.waitFor(() => {
        expect(extendedMetadataCache.getTrackAudio(track.uri)?.bpm).toBeCloseTo(122)
      })
      extendedMetadataCache.clearAll()
      mockNetFetch.mockReset()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mockNetFetch).not.toHaveBeenCalled()

      // 7. Client disconnect (`req.emit('close')`) cancels cold wait cleanly without writing to `res`
      mockNetFetch.mockImplementationOnce(() => new Promise<Response>(() => {}))

      const req = Object.assign(new EventEmitter(), {
        method: 'GET',
        url: '/api/state?meta=audio',
        headers: { host: '127.0.0.1:24872' },
        connection: {},
        socket: { remoteAddress: '127.0.0.1' }
      }) as unknown as http.IncomingMessage
      let resEnded = false
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        headersSent: false,
        setHeader: vi.fn(),
        getHeader: vi.fn(),
        removeHeader: vi.fn(),
        writeHead: vi.fn(),
        end: vi.fn(() => {
          resEnded = true
        })
      }) as unknown as http.ServerResponse

      ;(app as unknown as (r: http.IncomingMessage, s: http.ServerResponse) => void)(req, res)
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
      req.emit('close')
      await vi.advanceTimersByTimeAsync(2_000)
      expect(resEnded).toBe(false)

      // Clean up pending controller from hanging fetch
      extendedMetadataFetcher.resetSession({ wipeToken: true })

      // 8. Mid-wait allowExtraMetadata -> false settles immediately even if slow fetch does not reject on abort
      applicationStore.setState((s) => ({
        isLoggedIn: true,
        userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
      }))
      extendedMetadataFetcher.setAccessToken('live-http-token-2')
      extendedMetadataCache.clearAll()
      mockNetFetch.mockReset()
      mockNetFetch.mockImplementationOnce(() => new Promise<Response>(() => {}))

      const toggleOffPromise = invokeExpress(app, '/api/state?meta=audio')
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, allowExtraMetadata: false }
      }))
      // Resolves immediately WITHOUT advancing the 1500ms timeout timer!
      const afterToggleOff = JSON.parse((await toggleOffPromise).body)
      expect(afterToggleOff.meta.tracks).toEqual({})

      // Clean up pending session before real http.Server Duplex test
      extendedMetadataFetcher.resetSession({ wipeToken: true })
    } finally {
      vi.useRealTimers()
    }

    // 9. Real Node.js http.Server + Express over an in-memory Duplex socket:
    //    verifies real IncomingMessage/ServerResponse for cold wait AND mid-wait client socket abort.
    const { getWebWidgetServer } = await import('./web-widget')
    const httpServer = getWebWidgetServer()
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    extendedMetadataFetcher.setAccessToken('duplex-token')
    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()

    let resolveDuplexFetch!: (res: Response) => void
    mockNetFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveDuplexFetch = resolve
        })
    )

    const outChunks: string[] = []
    const sock1 = new Duplex({
      read() {
        // Driven explicitly via sock1.push().
      },
      write(chunk, _enc, cb) {
        outChunks.push(chunk.toString('utf8'))
        cb()
      }
    })
    ;(sock1 as unknown as { remoteAddress: string }).remoteAddress = '127.0.0.1'
    httpServer.emit('connection', sock1)
    sock1.push('GET /api/state?meta=audio HTTP/1.1\r\nHost: 127.0.0.1:24872\r\n\r\n')

    await vi.waitFor(() => {
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
    })
    resolveDuplexFetch(makeAudioProtoResponse(track.uri, 118))
    await vi.waitFor(() => {
      expect(outChunks.join('')).toContain('HTTP/1.1 200 OK')
      expect(outChunks.join('')).toContain('"bpm":118')
    })
    sock1.destroy()

    // Mid-wait client socket abort over real http.Server writes 0 bytes and cleans up cleanly
    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    mockNetFetch.mockImplementationOnce(() => new Promise<Response>(() => {}))
    const abortOut: string[] = []
    const sock2 = new Duplex({
      read() {
        // Driven explicitly via sock2.push().
      },
      write(chunk, _enc, cb) {
        abortOut.push(chunk.toString('utf8'))
        cb()
      }
    })
    ;(sock2 as unknown as { remoteAddress: string }).remoteAddress = '127.0.0.1'
    httpServer.emit('connection', sock2)
    sock2.push('GET /api/state?meta=audio HTTP/1.1\r\nHost: 127.0.0.1:24872\r\n\r\n')
    await vi.waitFor(() => {
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
    })
    sock2.destroy()
    await new Promise((r) => setTimeout(r, 20))
    expect(abortOut).toEqual([])
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('pre-resolves relinked queue tracks via EXT_TRACK_V4 without ?meta= clients for 0ms Release B WS emission and isolates cross-release 179 colors', async () => {
    await import('./spotify/resolver')
    const { applicationStore } = await import('./state')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const {
      extendedMetadataCache,
      extendedMetadataFetcher,
      EXT_TRACK_V4,
      EXT_VISUAL_IDENTITY_TRAIT
    } = await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    const encodeVarint = (v: number): number[] => {
      const out: number[] = []
      let n = v >>> 0
      while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80)
        n >>>= 7
      }
      out.push(n)
      return out
    }
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const total = arrs.reduce((sum, a) => sum + a.byteLength, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const a of arrs) {
        out.set(a, off)
        off += a.byteLength
      }
      return out
    }
    const pbBytesField = (field: number, data: Uint8Array): Uint8Array =>
      concat(
        new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(data.length)]),
        data
      )
    const pbVarintField = (field: number, value: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field << 3), ...encodeVarint(value)])
    const pbStringField = (field: number, value: string): Uint8Array =>
      pbBytesField(field, new TextEncoder().encode(value))

    const makeTrackV4Response = (
      entityUri: string,
      opts: {
        trackByte: number
        albumByte: number
        artistByte: number
        trackName: string
        albumName: string
        artistName: string
        coverByte: number
        canonicalUri: string
      }
    ): Response => {
      const tGid = new Uint8Array(16)
      tGid[15] = opts.trackByte
      const aGid = new Uint8Array(16)
      aGid[15] = opts.albumByte
      const arGid = new Uint8Array(16)
      arGid[15] = opts.artistByte
      const coverId = new Uint8Array(20).fill(opts.coverByte)

      const zigzag32 = (n: number): number => ((n << 1) ^ (n >> 31)) >>> 0
      const pbSint32Field = (field: number, value: number): Uint8Array =>
        pbVarintField(field, zigzag32(value))
      const imgMsg = concat(
        pbBytesField(1, coverId),
        pbVarintField(2, 2), // LARGE
        pbSint32Field(3, 640),
        pbSint32Field(4, 640)
      )
      const coverGroupMsg = pbBytesField(1, imgMsg)
      const albumMsg = concat(
        pbBytesField(1, aGid),
        pbStringField(2, opts.albumName),
        pbBytesField(17, coverGroupMsg)
      )
      const artistMsg = concat(pbBytesField(1, arGid), pbStringField(2, opts.artistName))
      const trackPayload = concat(
        pbBytesField(1, tGid),
        pbStringField(2, opts.trackName),
        pbBytesField(3, albumMsg),
        pbBytesField(4, artistMsg),
        pbStringField(36, opts.canonicalUri)
      )
      const header = concat(pbVarintField(1, 200), pbVarintField(4, 600))
      const anyMsg = pbBytesField(2, trackPayload)
      const entityData = concat(
        pbBytesField(1, header),
        pbStringField(2, entityUri),
        pbBytesField(3, anyMsg)
      )
      const arrayMsg = concat(pbVarintField(2, EXT_TRACK_V4), pbBytesField(3, entityData))
      return new Response(Buffer.from(pbBytesField(2, arrayMsg)), { status: 200 })
    }

    const introUri = 'spotify:track:0000000000000000000009'
    const qReqUri = 'spotify:track:000000000000000000000a'
    const qCanonUri = 'spotify:track:000000000000000000000b'
    const coverBHex = 'bb'.repeat(20)
    const releaseBCoverUrl = `https://i.scdn.co/image/${coverBHex}`

    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()

    // Seed intro track + Release A metadata for qReqUri (must NOT be overwritten by pre-resolution!)
    handleSpotifyTrackDataV2([
      {
        uri: introUri,
        name: 'Intro Track',
        albumOfTrack: {
          uri: 'spotify:album:intro-alb',
          name: 'Intro Album',
          coverArt: {
            sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/intro-cover' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:intro-ar', profile: { name: 'Intro Artist' } }] }
      },
      {
        uri: qReqUri,
        name: 'Krack',
        albumOfTrack: {
          uri: 'spotify:album:rel-a-alb',
          name: 'Release A Album',
          coverArt: {
            sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/release-a-cover' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:soulwax', profile: { name: 'Soulwax' } }] }
      }
    ])

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    extendedMetadataFetcher.setAccessToken('preresolve-token')

    mockNetFetch
      .mockResolvedValueOnce(
        makeTrackV4Response(qReqUri, {
          trackByte: 10,
          albumByte: 10,
          artistByte: 10,
          trackName: 'Krack (From V4 Req)',
          albumName: 'V4 Release A Override Attempt',
          artistName: 'Soulwax',
          coverByte: 0xaa,
          canonicalUri: qCanonUri
        })
      )
      .mockResolvedValueOnce(
        makeTrackV4Response(qCanonUri, {
          trackByte: 11,
          albumByte: 11,
          artistByte: 10,
          trackName: 'Krack',
          albumName: 'Release B Album',
          artistName: 'Soulwax',
          coverByte: 0xbb,
          canonicalUri: qCanonUri
        })
      )

    // Plain default WS client with NO `?meta=` query!
    const wsClient = new FakeClientSocket()
    wss.clients.add(wsClient as unknown as WebSocket)
    wss.emit('connection', wsClient as unknown as WebSocket, { url: '/' } as http.IncomingMessage)

    // Playing intro track with qReqUri in next_tracks kicks off background 2-step pre-resolution
    handleSpotifyPlayerState({
      timestamp: '1000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-intro',
      track: { uri: introUri },
      next_tracks: [{ uri: qReqUri }]
    })

    await vi.waitFor(() => {
      expect(mockNetFetch).toHaveBeenCalledTimes(2)
      expect(applicationStore.getState().trackMap[qCanonUri]).toBeDefined()
    })

    // Existing Release A entry for qReqUri was NOT overwritten (safe for non-relinked canonicalUri diffs!)
    expect(applicationStore.getState().trackMap[qReqUri]?.albumUri).toBe('spotify:album:rel-a-alb')
    // Canonical Release B track & album artwork are now warm in trackMap/imageUriUrlMap!
    const canonAlbumUri = applicationStore.getState().trackMap[qCanonUri]!.albumUri
    expect(applicationStore.getState().albumMap[canonAlbumUri]?.name).toBe('Release B Album')
    expect(applicationStore.getState().imageUriUrlMap[canonAlbumUri]?.large).toBe(releaseBCoverUrl)

    // Now Spotify advances to qCanonUri (relinked from qReqUri) BEFORE Pathfinder V2 arrives:
    // WS client MUST receive an immediate 0ms single patch with Release B artwork (no hold, no flash)!
    wsClient.sent.length = 0
    handleSpotifyPlayerState({
      timestamp: '2000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '326387',
      playback_id: 'pb-preresolved-b',
      track: {
        uri: qCanonUri,
        metadata: { requested_uri: qReqUri }
      }
    })

    expect(wsClient.sent).toHaveLength(1)
    const msg = JSON.parse(wsClient.sent[0])
    expect(msg.command).toBe('patch')
    expect(msg.value.current).toMatchObject({
      uri: qCanonUri,
      name: 'Krack',
      album: {
        name: 'Release B Album',
        images: { large: releaseBCoverUrl }
      }
    })

    // Cross-release 179 color isolation: passive colors on `playCol` MUST NOT leak onto fallback `reqCol`
    const reqCol = 'spotify:track:req-color-iso'
    const playCol = 'spotify:track:play-color-iso'
    const playColors = {
      accent: '#ff0000',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    extendedMetadataCache.setLightKind(
      playCol,
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: playColors,
        colors: playColors,
        images: null
      },
      { etag: 'c-play', cacheTtlInSeconds: 600, source: 'passive' }
    )
    handleSpotifyTrackDataV2([
      {
        uri: reqCol,
        name: 'Color Track',
        albumOfTrack: {
          uri: 'spotify:album:req-col-alb',
          name: 'Req Col Album',
          coverArt: {
            sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/req-col-cover' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:col-ar', profile: { name: 'Col Artist' } }] }
      }
    ])
    // Disable active fetches so HTTP /api/state?meta=colors reads purely from cache
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowExtraMetadata: false }
    }))
    // Paused cold relink exposes `reqCol` fallback while `currentTrackUri` is `playCol`
    handleSpotifyPlayerState({
      timestamp: '3000',
      is_paused: true,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-col-iso',
      track: { uri: playCol, metadata: { requested_uri: reqCol } }
    })
    expect(applicationStore.getState().current?.uri).toBe(reqCol)
    const fallbackColorsRes = JSON.parse((await invokeExpress(app, '/api/state?meta=colors')).body)
    expect(fallbackColorsRes.meta.tracks[reqCol]?.colors).toBeUndefined()

    // Once V2 arrives for `playCol`, current upgrades to `playCol` and immediately receives `#ff0000`!
    handleSpotifyTrackDataV2([
      {
        uri: playCol,
        name: 'Color Track',
        albumOfTrack: {
          uri: 'spotify:album:play-col-alb',
          name: 'Play Col Album',
          coverArt: {
            sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/play-col-cover' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:col-ar', profile: { name: 'Col Artist' } }] }
      }
    ])
    expect(applicationStore.getState().current?.uri).toBe(playCol)
    const playingColorsRes = JSON.parse((await invokeExpress(app, '/api/state?meta=colors')).body)
    expect(playingColorsRes.meta.tracks[playCol]?.colors?.accent).toBe('#ff0000')

    wsClient.emit('close')
    wss.clients.clear()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('prevents cross-track meta contamination during unhealthy hold, supports passive canvas/lyrics fallback on playingUri, deduplicates queueNextTracks churn, guards GID mismatch, and fetches high-priority EXT_TRACK_V4 on cold hold', async () => {
    await import('./spotify/resolver')
    const { applicationStore } = await import('./state')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const { extendedMetadataCache, extendedMetadataFetcher, EXT_AUDIO_ATTRIBUTES_V2 } =
      await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: false }
    }))

    // 1. High #2: During cold unhealthy hold on Track B, Track B's audio MUST NOT bleed into held Track A!
    const trackA = 'spotify:track:0000000000000000000010'
    const trackB = 'spotify:track:0000000000000000000011'
    handleSpotifyTrackDataV2([
      {
        uri: trackA,
        name: 'Track A',
        albumOfTrack: {
          uri: 'spotify:album:iso-a',
          name: 'Album A',
          coverArt: {
            sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/iso-a' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:iso-a', profile: { name: 'Artist A' } }] }
      }
    ])
    extendedMetadataCache.setLightKind(
      trackB,
      EXT_AUDIO_ATTRIBUTES_V2,
      { bpm: 175, key: 'G', mode: 'minor', keyLabel: 'G Minor', camelot: '6A', camelotColor: null },
      { etag: 'b-audio', cacheTtlInSeconds: 600, source: 'active' }
    )
    handleSpotifyPlayerState({
      timestamp: '10000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-iso-a',
      track: { uri: trackA }
    })
    expect(applicationStore.getState().current?.uri).toBe(trackA)

    // Transition to cold Track B -> held unhealthy; lastHealthyState.current is still Track A
    handleSpotifyPlayerState({
      timestamp: '10100',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-iso-b',
      track: { uri: trackB },
      next_tracks: [{ uri: 'spotify:track:0000000000000000000012' }]
    })
    expect(applicationStore.getState().isStateHealthy).toBe(false)
    const heldStateRes = JSON.parse((await invokeExpress(app, '/api/state?meta=audio')).body)
    expect(heldStateRes.current.uri).toBe(trackA)
    expect(heldStateRes.meta.tracks[trackA]?.audio).toBeUndefined()

    // 2. Medium #7: Passive canvas (allowExtraMetadata OFF) & passive lyrics fall back to requested_uri when playingUri is exposed
    const relReq = 'spotify:track:0000000000000000000013'
    const relPlay = 'spotify:track:0000000000000000000014'
    const relStaleC = 'spotify:track:0000000000000000000015'
    handleSpotifyTrackDataV2([
      {
        uri: relPlay,
        name: 'Relink Passive',
        albumOfTrack: {
          uri: 'spotify:album:rel-pass',
          name: 'Rel Pass Album',
          coverArt: {
            sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/rel-pass' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:rel-pass', profile: { name: 'Rel Pass' } }] }
      }
    ])
    // Establish a stale multi-hop alias relPlay -> relStaleC earlier in the session (Low #2)
    handleSpotifyPlayerState({
      timestamp: '10200',
      is_paused: true,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-stale-hop',
      track: { uri: relStaleC, metadata: { requested_uri: relPlay } }
    })
    extendedMetadataCache.setPassiveCanvas(relReq, {
      url: 'https://canvaz.scdn.co/upload/req-passive.mp4',
      poster: null,
      type: 'video_looping',
      artist: null,
      uploadedBy: null
    })
    extendedMetadataCache.setPassiveLyrics(relReq, {
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [{ startTimeMs: 1000, words: 'Fallback lyric line' }]
    })
    extendedMetadataCache.setPassiveLyrics(relStaleC, {
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [{ startTimeMs: 1000, words: 'Stale C lyric must NOT win' }]
    })

    // Play relPlay directly with requested_uri: relReq
    handleSpotifyPlayerState({
      timestamp: '10300',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-rel-pass',
      track: { uri: relPlay, metadata: { requested_uri: relReq } }
    })
    expect(applicationStore.getState().current?.uri).toBe(relPlay)
    const passiveRes = JSON.parse((await invokeExpress(app, '/api/state?meta=canvas,lyrics')).body)
    expect(passiveRes.meta.tracks[relPlay]?.canvas?.url).toBe(
      'https://canvaz.scdn.co/upload/req-passive.mp4'
    )
    expect(passiveRes.meta.tracks[relPlay]?.lyrics?.lines[0]?.words).toBe('Fallback lyric line')

    // Pass 3 Medium #1: bare pause (no `track` field -> `currentTrackUri === undefined`) MUST NOT
    // break `suppressAliasFallback` or let stale multi-hop `relStaleC` hijack `relPlay`!
    handleSpotifyPlayerState({ timestamp: '10320', is_paused: true })
    expect(applicationStore.getState().current?.uri).toBe(relPlay)
    expect(applicationStore.getState().isPlaying).toBe(false)
    const barePausedPassiveRes = JSON.parse(
      (await invokeExpress(app, '/api/state?meta=canvas,lyrics')).body
    )
    expect(barePausedPassiveRes.meta.tracks[relPlay]?.canvas?.url).toBe(
      'https://canvaz.scdn.co/upload/req-passive.mp4'
    )
    expect(barePausedPassiveRes.meta.tracks[relPlay]?.lyrics?.lines[0]?.words).toBe(
      'Fallback lyric line'
    )

    // Confirmed 404 (null) on primary emits null immediately even when linked counterpart is pending (undefined)
    const noLyricsReq = 'spotify:track:0000000000000000000018'
    const noLyricsPlay = 'spotify:track:0000000000000000000019'
    handleSpotifyTrackDataV2([
      {
        uri: noLyricsPlay,
        name: 'No Lyrics Track',
        albumOfTrack: {
          uri: 'spotify:album:no-lyr',
          name: 'No Lyrics Album',
          coverArt: {
            sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/no-lyr' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:no-lyr', profile: { name: 'No Lyrics' } }] }
      }
    ])
    extendedMetadataCache.setPassiveLyrics(noLyricsPlay, null)
    handleSpotifyPlayerState({
      timestamp: '10350',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-no-lyr',
      track: { uri: noLyricsPlay, metadata: { requested_uri: noLyricsReq } }
    })
    const confirmedNullLyricsRes = JSON.parse(
      (await invokeExpress(app, '/api/state?meta=lyrics')).body
    )
    expect(confirmedNullLyricsRes.meta.tracks[noLyricsPlay]?.lyrics).toBeNull()

    // Switch back to relPlay before testing queue dedupe
    handleSpotifyPlayerState({
      timestamp: '10380',
      is_paused: false,
      position_as_of_timestamp: '50',
      duration: '180000',
      playback_id: 'pb-rel-pass',
      track: { uri: relPlay, metadata: { requested_uri: relReq } }
    })

    // 3. Medium #11: Identical queueNextTracks URIs across Dealer frames do NOT re-run setDemand,
    //    and a cold direct-click track hold populates priorityTrackV4Uris!
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const sameQueue = [{ uri: 'spotify:track:0000000000000000000016' }]
    handleSpotifyPlayerState({
      timestamp: '10400',
      is_paused: false,
      position_as_of_timestamp: '100',
      duration: '180000',
      playback_id: 'pb-rel-pass',
      track: { uri: relPlay, metadata: { requested_uri: relReq } },
      next_tracks: sameQueue
    })
    setDemandSpy.mockClear()
    // New array reference with identical track URI (simulating Dealer seek/heartbeat frame)
    handleSpotifyPlayerState({
      timestamp: '10500',
      is_paused: false,
      position_as_of_timestamp: '200',
      duration: '180000',
      playback_id: 'pb-rel-pass',
      track: { uri: relPlay, metadata: { requested_uri: relReq } },
      next_tracks: [{ uri: 'spotify:track:0000000000000000000016' }]
    })
    expect(setDemandSpy).not.toHaveBeenCalled()

    // Cold direct-click track hold populates priorityTrackV4Uris for immediate high-priority resolution
    const coldClickUri = 'spotify:track:0000000000000000000017'
    handleSpotifyPlayerState({
      timestamp: '10600',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-cold-click',
      track: { uri: coldClickUri },
      next_tracks: [{ uri: 'spotify:track:0000000000000000000016' }]
    })
    expect(applicationStore.getState().isStateHealthy).toBe(false)
    const lastDemand = setDemandSpy.mock.calls.at(-1)?.[0]
    expect(lastDemand?.priorityTrackV4Uris).toEqual([coldClickUri])

    // Pass 2 High #1: Passive canvas: null (404) on relinked tracks MUST emit `null` (not `undefined`)
    // when allowExtraMetadata is OFF, both when playingUri is exposed AND on paused requested_uri fallback.
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: false }
    }))
    const cnReq1 = 'spotify:track:0000000000000000000020'
    const cnPlay1 = 'spotify:track:0000000000000000000021'
    handleSpotifyTrackDataV2([
      {
        uri: cnPlay1,
        name: 'Canvas Null Play',
        albumOfTrack: {
          uri: 'spotify:album:cn-play1',
          name: 'CN Play 1',
          coverArt: {
            sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/cn-play1' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:cn-ar', profile: { name: 'CN Artist' } }] }
      }
    ])
    extendedMetadataCache.setPassiveCanvas(cnPlay1, null)
    handleSpotifyPlayerState({
      timestamp: '10700',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-cn-1',
      track: { uri: cnPlay1, metadata: { requested_uri: cnReq1 } }
    })
    expect(
      JSON.parse((await invokeExpress(app, '/api/state?meta=canvas')).body).meta.tracks[cnPlay1]
        ?.canvas
    ).toBeNull()

    // Paused requested_uri fallback direction: passive canvas 404 on cnPlay2 must also emit null under cnReq2
    const cnReq2 = 'spotify:track:0000000000000000000022'
    const cnPlay2 = 'spotify:track:0000000000000000000023'
    handleSpotifyTrackDataV2([
      {
        uri: cnReq2,
        name: 'Canvas Null Fallback',
        albumOfTrack: {
          uri: 'spotify:album:cn-req2',
          name: 'CN Req 2',
          coverArt: {
            sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/cn-req2' }]
          }
        },
        artists: { items: [{ uri: 'spotify:artist:cn-ar', profile: { name: 'CN Artist' } }] }
      }
    ])
    extendedMetadataCache.setPassiveCanvas(cnPlay2, null)
    handleSpotifyPlayerState({
      timestamp: '10800',
      is_paused: true,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-cn-2',
      track: { uri: cnPlay2, metadata: { requested_uri: cnReq2 } }
    })
    expect(applicationStore.getState().current?.uri).toBe(cnReq2)
    expect(
      JSON.parse((await invokeExpress(app, '/api/state?meta=canvas')).body).meta.tracks[cnReq2]
        ?.canvas
    ).toBeNull()

    // Pass 2 High #2 + Medium #5 + Medium #6: real end-to-end mockNetFetch test verifying:
    //  (a) GID mismatch (`Track.gid` != `entityUri`) is NOT hydrated into trackMap,
    //  (b) Valid multi-track batch hydrates BOTH tracks in a single WS patch,
    //  (c) Deleting a cached track from trackMap re-hydrates via microtask with ZERO new network fetches.
    const { EXT_TRACK_V4 } = await import('./spotify/extended-metadata')
    const encodeVarint = (v: number): number[] => {
      const out: number[] = []
      let n = v >>> 0
      while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80)
        n >>>= 7
      }
      out.push(n)
      return out
    }
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const total = arrs.reduce((sum, a) => sum + a.byteLength, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const a of arrs) {
        out.set(a, off)
        off += a.byteLength
      }
      return out
    }
    const pbBytesField = (field: number, data: Uint8Array): Uint8Array =>
      concat(
        new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(data.length)]),
        data
      )
    const pbVarintField = (field: number, value: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field << 3), ...encodeVarint(value)])
    const pbSint32Field = (field: number, value: number): Uint8Array =>
      pbVarintField(field, ((value << 1) ^ (value >> 31)) >>> 0)
    const pbStringField = (field: number, value: string): Uint8Array =>
      pbBytesField(field, new TextEncoder().encode(value))
    const makeV4BatchResponse = (
      items: Array<{
        entityUri: string
        gidByte: number
        albumByte: number
        name: string
        albumName: string
      }>
    ): Response => {
      const entityMsgs = items.map((it) => {
        const tGid = new Uint8Array(16)
        tGid[15] = it.gidByte
        const aGid = new Uint8Array(16)
        aGid[15] = it.albumByte
        const arGid = new Uint8Array(16)
        arGid[15] = 1
        const coverId = new Uint8Array(20).fill(it.albumByte)
        const imgMsg = concat(
          pbBytesField(1, coverId),
          pbVarintField(2, 2),
          pbSint32Field(3, 640),
          pbSint32Field(4, 640)
        )
        const albumMsg = concat(
          pbBytesField(1, aGid),
          pbStringField(2, it.albumName),
          pbBytesField(17, pbBytesField(1, imgMsg))
        )
        const artistMsg = concat(pbBytesField(1, arGid), pbStringField(2, 'Batch Artist'))
        const trackPayload = concat(
          pbBytesField(1, tGid),
          pbStringField(2, it.name),
          pbBytesField(3, albumMsg),
          pbBytesField(4, artistMsg),
          pbStringField(36, it.entityUri)
        )
        const header = concat(pbVarintField(1, 200), pbVarintField(4, 600))
        return pbBytesField(
          3,
          concat(
            pbBytesField(1, header),
            pbStringField(2, it.entityUri),
            pbBytesField(3, pbBytesField(2, trackPayload))
          )
        )
      })
      const arrayMsg = concat(pbVarintField(2, EXT_TRACK_V4), ...entityMsgs)
      return new Response(Buffer.from(pbBytesField(2, arrayMsg)), { status: 200 })
    }

    // gidByte 20 -> base62 'k', 21 -> 'l', 22 -> 'm', 23 -> 'n'
    const goodUri1 = 'spotify:track:000000000000000000000k'
    const goodUri2 = 'spotify:track:000000000000000000000l'
    const mismatchUri = 'spotify:track:000000000000000000000m'

    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    extendedMetadataFetcher.setAccessToken('e2e-gid-batch-token')
    mockNetFetch.mockResolvedValueOnce(
      makeV4BatchResponse([
        { entityUri: goodUri1, gidByte: 20, albumByte: 30, name: 'Good 1', albumName: 'Alb 1' },
        { entityUri: goodUri2, gidByte: 21, albumByte: 31, name: 'Good 2', albumName: 'Alb 2' },
        // Intentionally mismatched gidByte (23 -> 'n' != 'm')!
        { entityUri: mismatchUri, gidByte: 23, albumByte: 32, name: 'Wrong', albumName: 'Wrong' }
      ])
    )

    const wsBatch = new FakeClientSocket()
    wss.clients.add(wsBatch as unknown as WebSocket)
    wss.emit(
      'connection',
      wsBatch as unknown as WebSocket,
      { url: '/?queue=5' } as http.IncomingMessage
    )
    handleSpotifyPlayerState({
      timestamp: '10900',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-cn-1',
      track: { uri: cnPlay1, metadata: { requested_uri: cnReq1 } },
      next_tracks: [{ uri: goodUri1 }, { uri: goodUri2 }, { uri: mismatchUri }]
    })
    wsBatch.sent.length = 0

    await vi.waitFor(() => {
      expect(mockNetFetch).toHaveBeenCalledTimes(1)
      expect(applicationStore.getState().trackMap[goodUri1]).toBeDefined()
      expect(applicationStore.getState().trackMap[goodUri2]).toBeDefined()
    })
    // (a) GID mismatch was rejected!
    expect(applicationStore.getState().trackMap[mismatchUri]).toBeUndefined()
    // (b) Both valid queue items arrived in a SINGLE batched WS patch!
    expect(wsBatch.sent).toHaveLength(1)
    expect(JSON.parse(wsBatch.sent[0]).value.queue.map((q: { uri: string }) => q.uri)).toEqual([
      goodUri1,
      goodUri2
    ])

    // (c) Simulate FIFO eviction of goodUri1 from trackMap while ExtendedMetadataCache stays warm:
    //     re-triggering queue demand re-hydrates goodUri1 via microtask with ZERO extra network fetches!
    applicationStore.setState((s) => {
      const nextTrackMap = { ...s.trackMap }
      delete nextTrackMap[goodUri1]
      return { trackMap: nextTrackMap }
    })
    expect(applicationStore.getState().trackMap[goodUri1]).toBeUndefined()
    handleSpotifyPlayerState({
      timestamp: '11000',
      is_paused: false,
      position_as_of_timestamp: '100',
      duration: '180000',
      playback_id: 'pb-cn-1',
      track: { uri: cnPlay1, metadata: { requested_uri: cnReq1 } },
      next_tracks: [{ uri: goodUri1 }]
    })
    await vi.waitFor(() => {
      expect(applicationStore.getState().trackMap[goodUri1]?.name).toBe('Good 1')
    })
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    wsBatch.emit('close')
    wss.clients.clear()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('pre-warms waveform/beats/colors on queued relinked canonicalUri for 0ms single-patch delivery and pre-warms cold-held currentTrackUri in parallel', async () => {
    await import('./spotify/resolver')
    const { applicationStore } = await import('./state')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetWss } = await import('./web-widget')
    const {
      extendedMetadataCache,
      extendedMetadataFetcher,
      EXT_BEATS,
      EXT_THREEBAND_WAVEFORMS,
      EXT_TRACK_V4,
      EXT_VISUAL_IDENTITY_TRAIT
    } = await import('./spotify/extended-metadata')

    const wss = getWebWidgetWss()

    const encodeVarint = (v: number): number[] => {
      const out: number[] = []
      let n = v >>> 0
      while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80)
        n >>>= 7
      }
      out.push(n)
      return out
    }
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const total = arrs.reduce((sum, a) => sum + a.byteLength, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const a of arrs) {
        out.set(a, off)
        off += a.byteLength
      }
      return out
    }
    const pbBytesField = (field: number, data: Uint8Array): Uint8Array =>
      concat(
        new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(data.length)]),
        data
      )
    const pbVarintField = (field: number, value: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field << 3), ...encodeVarint(value)])
    const pbSint32Field = (field: number, value: number): Uint8Array =>
      pbVarintField(field, ((value << 1) ^ (value >> 31)) >>> 0)
    const pbFloat32Field = (field: number, value: number): Uint8Array => {
      const buf = new ArrayBuffer(4)
      new DataView(buf).setFloat32(0, value, true)
      return concat(new Uint8Array(encodeVarint((field << 3) | 5)), new Uint8Array(buf))
    }
    const pbStringField = (field: number, value: string): Uint8Array =>
      pbBytesField(field, new TextEncoder().encode(value))

    const makeTrackV4Payload = (
      gidByte: number,
      albumByte: number,
      name: string,
      albumName: string,
      canonicalUri: string
    ) => {
      const tGid = new Uint8Array(16)
      tGid[15] = gidByte
      const aGid = new Uint8Array(16)
      aGid[15] = albumByte
      const arGid = new Uint8Array(16)
      arGid[15] = 2
      const coverId = new Uint8Array(20).fill(albumByte)
      const imgMsg = concat(
        pbBytesField(1, coverId),
        pbVarintField(2, 2),
        pbSint32Field(3, 640),
        pbSint32Field(4, 640)
      )
      const albumMsg = concat(
        pbBytesField(1, aGid),
        pbStringField(2, albumName),
        pbBytesField(17, pbBytesField(1, imgMsg))
      )
      const artistMsg = concat(pbBytesField(1, arGid), pbStringField(2, 'Notaker'))
      return concat(
        pbBytesField(1, tGid),
        pbStringField(2, name),
        pbBytesField(3, albumMsg),
        pbBytesField(4, artistMsg),
        pbStringField(36, canonicalUri)
      )
    }

    const makeWaveformPayload = (val: number) =>
      concat(
        pbVarintField(1, 44100),
        pbVarintField(2, 20),
        pbVarintField(3, val),
        pbVarintField(4, val),
        pbVarintField(5, val)
      )
    const makeBeatsPayload = () =>
      concat(
        pbVarintField(1, 4),
        pbBytesField(2, concat(pbFloat32Field(1, 0.5), pbVarintField(3, 1)))
      )
    const makeColorsPayload = (r: number, g: number, b: number) =>
      pbBytesField(
        7,
        pbBytesField(4, concat(pbVarintField(1, r), pbVarintField(2, g), pbVarintField(3, b)))
      )

    const buildResponseForBody = (bodyJson: string): Response => {
      const req = JSON.parse(bodyJson) as {
        entityRequest: Array<{ entityUri: string; query: Array<{ extensionKind: number }> }>
      }
      const byKind = new Map<number, Uint8Array[]>()
      const pushItem = (kind: number, uri: string, payload: Uint8Array) => {
        const header = concat(pbVarintField(1, 200), pbVarintField(4, 600))
        const entityMsg = pbBytesField(
          3,
          concat(
            pbBytesField(1, header),
            pbStringField(2, uri),
            pbBytesField(3, pbBytesField(2, payload))
          )
        )
        const list = byKind.get(kind) ?? []
        list.push(entityMsg)
        byKind.set(kind, list)
      }

      for (const ent of req.entityRequest) {
        for (const q of ent.query) {
          if (q.extensionKind === EXT_TRACK_V4) {
            if (ent.entityUri === qReq) {
              pushItem(
                EXT_TRACK_V4,
                qReq,
                makeTrackV4Payload(24, 40, 'Abyss', 'Abyss Single', qCanon)
              )
            } else if (ent.entityUri === qCanon) {
              pushItem(
                EXT_TRACK_V4,
                qCanon,
                makeTrackV4Payload(25, 41, 'Abyss', 'We Are Friends, Vol. 6', qCanon)
              )
            }
          } else if (q.extensionKind === EXT_THREEBAND_WAVEFORMS) {
            pushItem(
              EXT_THREEBAND_WAVEFORMS,
              ent.entityUri,
              makeWaveformPayload(ent.entityUri === qCanon ? 200 : 100)
            )
          } else if (q.extensionKind === EXT_BEATS) {
            pushItem(EXT_BEATS, ent.entityUri, makeBeatsPayload())
          } else if (q.extensionKind === EXT_VISUAL_IDENTITY_TRAIT) {
            pushItem(
              EXT_VISUAL_IDENTITY_TRAIT,
              ent.entityUri,
              ent.entityUri === qCanon
                ? makeColorsPayload(0x11, 0x22, 0x33)
                : makeColorsPayload(0xaa, 0xbb, 0xcc)
            )
          }
        }
      }
      const arrays = Array.from(byKind.entries()).map(([kind, items]) =>
        pbBytesField(2, concat(pbVarintField(2, kind), ...items))
      )
      return new Response(Buffer.from(concat(...arrays)), { status: 200 })
    }

    // base62: 24 -> 'o', 25 -> 'p'
    const introUri = 'spotify:track:0000000000000000000008'
    const qReq = 'spotify:track:000000000000000000000o'
    const qCanon = 'spotify:track:000000000000000000000p'

    extendedMetadataCache.clearAll()
    mockNetFetch.mockReset()
    mockNetFetch.mockImplementation(async (_url: string, init?: RequestInit) =>
      buildResponseForBody(String(init?.body ?? '{"entityRequest":[]}'))
    )

    handleSpotifyTrackDataV2([
      {
        uri: introUri,
        name: 'Intro',
        albumOfTrack: {
          uri: 'spotify:album:wf-intro',
          name: 'Intro Alb',
          coverArt: { sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/wf-in' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:wf-ar', profile: { name: 'Intro Ar' } }] }
      },
      {
        uri: qReq,
        name: 'Abyss',
        albumOfTrack: {
          uri: 'spotify:album:wf-req-a',
          name: 'Abyss Single',
          coverArt: { sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/wf-a' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:notaker', profile: { name: 'Notaker' } }] }
      }
    ])

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    extendedMetadataFetcher.setAccessToken('wf-prewarm-token')

    // Connect a waveform-overlay-style client (`?meta=colors,waveform,beats`, default `current` scope)
    // and an album/artist client so we also verify Hop 2 canonical album/artist pre-warming!
    const prewarmDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    const wsWaveform = new FakeClientSocket()
    wss.clients.add(wsWaveform as unknown as WebSocket)
    wss.emit(
      'connection',
      wsWaveform as unknown as WebSocket,
      { url: '/?meta=colors,waveform,beats' } as http.IncomingMessage
    )
    const wsAlbumArtist = new FakeClientSocket()
    wss.clients.add(wsAlbumArtist as unknown as WebSocket)
    wss.emit(
      'connection',
      wsAlbumArtist as unknown as WebSocket,
      { url: '/?meta=album,artist' } as http.IncomingMessage
    )

    handleSpotifyPlayerState({
      timestamp: '20000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '180000',
      playback_id: 'pb-wf-intro',
      track: { uri: introUri },
      next_tracks: [{ uri: qReq }]
    })

    // Wait for background pre-warming of qCanon's trackMap + waveform + beats + colors
    // AND canonical album/artist demand triggered immediately after Hop 2 populates trackMap[qCanon]!
    await vi.waitFor(() => {
      const canonTrack = applicationStore.getState().trackMap[qCanon]
      expect(canonTrack).toBeDefined()
      expect(extendedMetadataCache.getTrackWaveformWire(qCanon, null)).toBeDefined()
      expect(extendedMetadataCache.getTrackBeatsWire(qCanon)).toBeDefined()
      expect(extendedMetadataCache.getTrackColors(qCanon)?.accent).toBe('#112233')
      const latestDemand = prewarmDemandSpy.mock.calls.at(-1)?.[0]
      expect(latestDemand?.albums.some((a) => a.uri === canonTrack!.albumUri)).toBe(true)
      expect(latestDemand?.artists.some((a) => canonTrack!.artistUris.includes(a.uri))).toBe(true)
    })
    prewarmDemandSpy.mockRestore()

    // Switching to qCanon (relinked from qReq) MUST deliver Release B artwork, colors, waveform,
    // AND beats atomically in ONE single 0ms WS patch — ZERO flash!
    wsWaveform.sent.length = 0
    handleSpotifyPlayerState({
      timestamp: '21000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '240000',
      playback_id: 'pb-wf-abyss',
      track: { uri: qCanon, metadata: { requested_uri: qReq } }
    })

    expect(wsWaveform.sent).toHaveLength(1)
    const switchMsg = JSON.parse(wsWaveform.sent[0])
    expect(switchMsg.command).toBe('patch')
    expect(switchMsg.value.current.uri).toBe(qCanon)
    expect(switchMsg.value.current.album.name).toBe('We Are Friends, Vol. 6')
    expect(switchMsg.value.metaPatch.tracks[qCanon]).toMatchObject({
      colors: { accent: '#112233' },
      waveform: { sampleCount: 1 },
      beats: { count: 1 }
    })

    // Cold un-queued track hold MUST also start high-priority metadata demand for `currentTrackUri` in parallel!
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    const coldRegionalPlay = 'spotify:track:000000000000000000000q'
    const coldRegionalReq = 'spotify:track:000000000000000000000r'
    handleSpotifyPlayerState({
      timestamp: '22000',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '240000',
      playback_id: 'pb-cold-reg',
      track: { uri: coldRegionalPlay, metadata: { requested_uri: coldRegionalReq } }
    })
    expect(applicationStore.getState().isStateHealthy).toBe(false)
    const coldDemand = setDemandSpy.mock.calls.at(-1)?.[0]
    const coldTarget = coldDemand?.tracks.find((t) => t.exposedUri === coldRegionalPlay)
    expect(coldTarget).toBeDefined()
    expect(coldTarget?.priority).toBe('high')
    expect(coldTarget?.fallbackUri).toBe(coldRegionalReq)
    expect(Array.from(coldTarget?.fields ?? []).sort()).toEqual(['beats', 'colors', 'waveform'])

    wsWaveform.emit('close')
    wsAlbumArtist.emit('close')
    wss.clients.clear()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('recreates heartbeatInterval across closeWebWidget/initWebWidget cycles and waits cleanly on closing/erroring servers without listener leaks', async () => {
    // 1. S4-H1: heartbeatInterval starts inside initWebWidget(), stops on closeWebWidget(), and restarts on re-init
    vi.useFakeTimers()
    try {
      const { applicationStore } = await import('./state')
      const { initWebWidget, closeWebWidget, getWebWidgetWss } = await import('./web-widget')
      const wss = getWebWidgetWss()

      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, enableWebWidget: false }
      }))

      const zombie = new FakeClientSocket()
      wss.clients.add(zombie as unknown as WebSocket)
      wss.emit('connection', zombie as unknown as WebSocket, { url: '/' } as http.IncomingMessage)

      // Before initWebWidget(), no heartbeat timer runs
      await vi.advanceTimersByTimeAsync(65_000)
      expect(zombie.ping).not.toHaveBeenCalled()
      expect(zombie.terminated).toBe(false)

      // When Local Server starts disabled, initWebWidget() must NOT start an idle heartbeat timer
      const srv = (await import('./web-widget')).getWebWidgetServer()
      initWebWidget()
      await vi.advanceTimersByTimeAsync(65_000)
      expect(zombie.ping).not.toHaveBeenCalled()
      expect(zombie.terminated).toBe(false)

      // Heartbeat starts when the server begins listening, stops on closeWebWidget(), and restarts on listening again
      srv.emit('listening')
      await closeWebWidget()
      initWebWidget()
      srv.emit('listening')

      // First 30s tick pings; second 30s tick without pong terminates zombie socket
      await vi.advanceTimersByTimeAsync(30_000)
      expect(zombie.ping).toHaveBeenCalledTimes(1)
      expect(zombie.terminated).toBe(false)

      await vi.advanceTimersByTimeAsync(30_000)
      expect(zombie.terminated).toBe(true)

      await closeWebWidget()
      // After closeWebWidget(), heartbeat timer is cleared again
      const alive = new FakeClientSocket()
      wss.clients.add(alive as unknown as WebSocket)
      wss.emit('connection', alive as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
      await vi.advanceTimersByTimeAsync(65_000)
      expect(alive.ping).not.toHaveBeenCalled()

      wss.clients.clear()
    } finally {
      vi.useRealTimers()
    }

    // 2. S4-H2: closeWebWidget() while server is already closing (isClosingServer === true, server.listening === false)
    //    must wait for 'close' and must NOT call server.close() a second time.
    vi.resetModules()
    const port = await getFreePort()
    const { applicationStore: store2 } = await import('./state')
    const {
      initWebWidget: init2,
      closeWebWidget: close2,
      getWebWidgetServer: getServer2
    } = await import('./web-widget')
    const srv2 = getServer2()

    store2.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: port }
    }))
    init2()
    await vi.waitFor(() => {
      expect(srv2.listening).toBe(true)
    })

    const closeSpy = vi.spyOn(srv2, 'close')
    let serverClosed = false
    srv2.once('close', () => {
      serverClosed = true
    })

    // Toggling enableWebWidget false calls terminateAllClientsAndClose() synchronously, setting server.listening=false & isClosingServer=true
    store2.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: false }
    }))
    expect(srv2.listening).toBe(false)
    expect(serverClosed).toBe(false)
    expect(closeSpy).toHaveBeenCalledTimes(1)

    // Calling closeWebWidget() before 'close' fires must wait for 'close' and NOT invoke server.close() again
    await close2()
    expect(serverClosed).toBe(true)
    expect(closeSpy).toHaveBeenCalledTimes(1)
    closeSpy.mockRestore()

    // 3. S4-M5: closeWebWidget() while isStartingServer === true when listen() fails with EADDRINUSE
    //    must resolve cleanly AND remove its temporary 'close' listener (no listener leak).
    vi.resetModules()
    const blockedPort = await getFreePort()
    const blocker = http.createServer()
    await new Promise<void>((resolve) => blocker.listen(blockedPort, '127.0.0.1', () => resolve()))
    try {
      const { applicationStore: store3 } = await import('./state')
      const {
        initWebWidget: init3,
        closeWebWidget: close3,
        getWebWidgetServer: getServer3
      } = await import('./web-widget')
      const srv3 = getServer3()
      const baseCloseListeners = srv3.listenerCount('close')
      const baseErrorListeners = srv3.listenerCount('error')

      store3.setState((s) => ({
        userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: blockedPort }
      }))
      init3()
      // Immediately close while server.listen() is still in flight
      await close3()

      expect(srv3.listenerCount('close')).toBe(baseCloseListeners)
      expect(srv3.listenerCount('error')).toBe(baseErrorListeners)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('preserves accessToken and passive caches across enableWebWidget OFF->ON and skips demand/pinning while disabled', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetWss } = await import('./web-widget')
    const {
      extendedMetadataCache,
      extendedMetadataFetcher,
      EXT_AUDIO_ATTRIBUTES_V2,
      EXT_VISUAL_IDENTITY_TRAIT
    } = await import('./spotify/extended-metadata')

    const wss = getWebWidgetWss()
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')
    const onAuthReadySpy = vi.spyOn(extendedMetadataFetcher, 'onAuthReady')

    const encodeVarint = (v: number): number[] => {
      const out: number[] = []
      let n = v >>> 0
      while (n >= 0x80) {
        out.push((n & 0x7f) | 0x80)
        n >>>= 7
      }
      out.push(n)
      return out
    }
    const concat = (...arrs: Uint8Array[]): Uint8Array => {
      const total = arrs.reduce((sum, a) => sum + a.byteLength, 0)
      const out = new Uint8Array(total)
      let off = 0
      for (const a of arrs) {
        out.set(a, off)
        off += a.byteLength
      }
      return out
    }
    const pbBytesField = (field: number, data: Uint8Array): Uint8Array =>
      concat(
        new Uint8Array([...encodeVarint((field << 3) | 2), ...encodeVarint(data.length)]),
        data
      )
    const pbVarintField = (field: number, value: number): Uint8Array =>
      new Uint8Array([...encodeVarint(field << 3), ...encodeVarint(value)])
    const pbFloat64Field = (field: number, value: number): Uint8Array => {
      const buf = new ArrayBuffer(8)
      new DataView(buf).setFloat64(0, value, true)
      return concat(new Uint8Array(encodeVarint((field << 3) | 1)), new Uint8Array(buf))
    }
    const makeAudioProtoResponse = (entityUri: string, bpm: number): Response => {
      const header = concat(pbVarintField(1, 200), pbVarintField(4, 600))
      const entityData = concat(
        pbBytesField(1, header),
        pbBytesField(2, new TextEncoder().encode(entityUri)),
        pbBytesField(3, pbBytesField(2, pbFloat64Field(1, bpm)))
      )
      return new Response(
        Buffer.from(
          pbBytesField(
            2,
            concat(pbVarintField(2, EXT_AUDIO_ATTRIBUTES_V2), pbBytesField(3, entityData))
          )
        ),
        { status: 200 }
      )
    }

    const track1 = {
      type: 'track' as const,
      uri: 'spotify:track:toggle1',
      name: 'Toggle Track 1',
      durationMs: 180_000,
      uid: 'uid-t1',
      source: 'context' as const,
      playbackId: 'pb-t1',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:tAlb1', name: 'Toggle Album 1', images: null },
      artists: [{ uri: 'spotify:artist:tArt1', name: 'Toggle Artist 1' }]
    }
    const track2 = {
      ...track1,
      uri: 'spotify:track:toggle2',
      name: 'Toggle Track 2',
      uid: 'uid-t2',
      playbackId: 'pb-t2'
    }

    // S4-M1: While enableWebWidget is false, state updates and WS connections must NOT call setDemand or pin URIs
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: false, allowExtraMetadata: false }
    }))
    setDemandSpy.mockClear()
    const wsClient = new FakeClientSocket()
    wss.clients.add(wsClient as unknown as WebSocket)
    wss.emit(
      'connection',
      wsClient as unknown as WebSocket,
      { url: '/?meta=colors,audio,lyrics' } as http.IncomingMessage
    )
    applicationStore.setState({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      current: track1
    })
    expect(setDemandSpy).not.toHaveBeenCalled()

    // Seed passive colors + passive lyrics, token, and enableWebWidget + allowExtraMetadata
    const passiveColors = {
      accent: '#1db954',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    extendedMetadataCache.setLightKind(
      track1.uri,
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: passiveColors,
        colors: passiveColors,
        images: null
      },
      { etag: 'p-tog', cacheTtlInSeconds: 600, source: 'passive' }
    )
    extendedMetadataCache.setPassiveLyrics(track1.uri, {
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [{ startTimeMs: 1000, words: 'Still here' }]
    })

    mockNetFetch.mockReset()
    mockNetFetch.mockResolvedValueOnce(makeAudioProtoResponse(track1.uri, 124))
    extendedMetadataFetcher.setAccessToken('preserve-me-token')
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    await vi.waitFor(() => {
      expect(extendedMetadataCache.getTrackAudio(track1.uri)?.bpm).toBeCloseTo(124)
    })

    // S2-H2 / S4-H3: Toggle enableWebWidget OFF -> preserves accessToken & passive caches, clears active entries & demand once
    setDemandSpy.mockClear()
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: false }
    }))

    expect(extendedMetadataFetcher.hasAccessToken()).toBe(true)
    expect(extendedMetadataCache.getTrackColors(track1.uri)?.accent).toBe('#1db954')
    expect(extendedMetadataCache.getTrackLyrics(track1.uri)?.lines[0]?.words).toBe('Still here')
    expect(extendedMetadataCache.getTrackAudio(track1.uri)).toBeUndefined()
    expect(setDemandSpy).toHaveBeenCalledTimes(1)
    expect(setDemandSpy.mock.calls[0][0].tracks).toEqual([])
    expect(setDemandSpy.mock.calls[0][0].pinnedUris).toEqual([])

    // Track/queue updates while disabled must short-circuit without calling setDemand again
    setDemandSpy.mockClear()
    applicationStore.setState({
      current: track2,
      queueNextTracks: [{ uri: 'spotify:track:0000000000000000000022' }]
    })
    expect(setDemandSpy).not.toHaveBeenCalled()

    // Toggle enableWebWidget back ON -> recomputeMetaDemand() + onAuthReady() immediately recover active ?meta=
    mockNetFetch.mockReset()
    mockNetFetch.mockResolvedValueOnce(makeAudioProtoResponse(track2.uri, 132))
    onAuthReadySpy.mockClear()
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, enableWebWidget: true }
    }))
    expect(onAuthReadySpy).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(extendedMetadataCache.getTrackAudio(track2.uri)?.bpm).toBeCloseTo(132)
    })

    wsClient.emit('close')
    wss.clients.clear()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('cleans up broken WS clients on synchronous send() failure, enforces payload-aware backpressure, guards prototype keys in projectWireMeta, and handles CORS OPTIONS preflight', async () => {
    const { applicationStore } = await import('./state')
    const {
      getWebWidgetApp,
      getWebWidgetWss,
      projectWireMeta,
      diffWireMeta,
      parseStateQueryOptions
    } = await import('./web-widget')
    const { extendedMetadataCache, extendedMetadataFetcher, EXT_AUDIO_ATTRIBUTES_V2 } =
      await import('./spotify/extended-metadata')

    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()
    const setDemandSpy = vi.spyOn(extendedMetadataFetcher, 'setDemand')

    const track = {
      type: 'track' as const,
      uri: 'spotify:track:wsErr1',
      name: 'WS Error Track',
      durationMs: 180_000,
      uid: 'uid-we1',
      source: 'context' as const,
      playbackId: 'pb-we1',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:weAlb', name: 'WE Album', images: null },
      artists: [{ uri: 'spotify:artist:weArt', name: 'WE Artist' }]
    }

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      isPlaying: true,
      positionMs: 100,
      current: track,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    // 1. S4-H4: Synchronous send() failures across all 3 paths terminate client and clear ?meta= demand
    // Path A: wss.on('connection') initial send failure
    const failOnConnect = new FakeClientSocket()
    failOnConnect.send.mockImplementation(() => {
      throw new Error('broken on connect')
    })
    setDemandSpy.mockClear()
    wss.clients.add(failOnConnect as unknown as WebSocket)
    wss.emit(
      'connection',
      failOnConnect as unknown as WebSocket,
      { url: '/?meta=audio' } as http.IncomingMessage
    )
    expect(failOnConnect.terminated).toBe(true)
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks).toEqual([])
    wss.clients.delete(failOnConnect as unknown as WebSocket)

    // Path B: broadcastMetaUpdate() send failure
    const failOnMeta = new FakeClientSocket()
    wss.clients.add(failOnMeta as unknown as WebSocket)
    wss.emit(
      'connection',
      failOnMeta as unknown as WebSocket,
      { url: '/?meta=audio' } as http.IncomingMessage
    )
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks.some((t) => t.fields.has('audio'))).toBe(true)

    failOnMeta.send.mockImplementationOnce(() => {
      throw new Error('broken on meta broadcast')
    })
    setDemandSpy.mockClear()
    extendedMetadataCache.setLightKind(
      track.uri,
      EXT_AUDIO_ATTRIBUTES_V2,
      { bpm: 125, key: 'A', mode: 'minor', keyLabel: 'A Minor', camelot: '8A', camelotColor: null },
      { etag: 'a-we', cacheTtlInSeconds: 600, source: 'active' }
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(failOnMeta.terminated).toBe(true)
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks).toEqual([])
    wss.clients.delete(failOnMeta as unknown as WebSocket)

    // Path C: broadcastStateUpdate() send failure
    const failOnState = new FakeClientSocket()
    wss.clients.add(failOnState as unknown as WebSocket)
    wss.emit(
      'connection',
      failOnState as unknown as WebSocket,
      { url: '/?meta=audio' } as http.IncomingMessage
    )
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks.some((t) => t.fields.has('audio'))).toBe(true)

    failOnState.send.mockImplementationOnce(() => {
      throw new Error('broken on state broadcast')
    })
    setDemandSpy.mockClear()
    applicationStore.setState({ positionMs: 555 })
    expect(failOnState.terminated).toBe(true)
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks).toEqual([])
    wss.clients.delete(failOnState as unknown as WebSocket)

    // 2. S4-M2: Payload-aware backpressure check (bufferedAmount just under 1 MiB, exceeded once payload size is added)
    //    must terminate without calling send() and drop demand immediately (even without 'close' event).
    const nearCapOnState = new FakeClientSocket()
    nearCapOnState.bufferedAmount = 1_048_570 // 6 bytes below 1 MiB cap; patch payload is > 6 bytes
    wss.clients.add(nearCapOnState as unknown as WebSocket)
    wss.emit(
      'connection',
      nearCapOnState as unknown as WebSocket,
      { url: '/?meta=audio' } as http.IncomingMessage
    )
    nearCapOnState.send.mockClear()
    setDemandSpy.mockClear()
    applicationStore.setState({ positionMs: 777 })
    expect(nearCapOnState.send).not.toHaveBeenCalled()
    expect(nearCapOnState.terminated).toBe(true)
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks).toEqual([])
    wss.clients.delete(nearCapOnState as unknown as WebSocket)

    const nearCapOnMeta = new FakeClientSocket()
    nearCapOnMeta.bufferedAmount = 1_048_570
    wss.clients.add(nearCapOnMeta as unknown as WebSocket)
    wss.emit(
      'connection',
      nearCapOnMeta as unknown as WebSocket,
      { url: '/?meta=audio' } as http.IncomingMessage
    )
    nearCapOnMeta.send.mockClear()
    setDemandSpy.mockClear()
    extendedMetadataCache.setLightKind(
      track.uri,
      EXT_AUDIO_ATTRIBUTES_V2,
      { bpm: 129, key: 'C', mode: 'major', keyLabel: 'C Major', camelot: '8B', camelotColor: null },
      { etag: 'a-we-2', cacheTtlInSeconds: 600, source: 'active' }
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(nearCapOnMeta.send).not.toHaveBeenCalled()
    expect(nearCapOnMeta.terminated).toBe(true)
    expect(setDemandSpy.mock.calls.at(-1)?.[0].tracks).toEqual([])
    wss.clients.delete(nearCapOnMeta as unknown as WebSocket)

    // 3. S2-H1: Prototype mutation guard in projectWireMeta (and diffWireMeta)
    const opts = parseStateQueryOptions(new URLSearchParams('meta=audio,album,artist,context'))
    for (const badKey of ['__proto__', 'constructor', 'prototype'] as const) {
      extendedMetadataCache.setLightKind(
        badKey,
        EXT_AUDIO_ATTRIBUTES_V2,
        { bpm: 99, key: null, mode: null, keyLabel: null, camelot: null, camelotColor: null },
        { etag: 'bad', cacheTtlInSeconds: 600, source: 'active' }
      )
      const poisonedState = {
        ...applicationStore.getState(),
        schemaVersion: 3 as const,
        context: { type: 'playlist' as const, uri: badKey, name: 'Bad', isAutoplay: false },
        current: {
          ...track,
          uri: badKey,
          album: { uri: badKey, name: 'Bad Alb', images: null },
          artists: [{ uri: badKey, name: 'Bad Art' }]
        },
        queue: [],
        previous: []
      }
      const projected = projectWireMeta(poisonedState, opts)
      expect(projected).toBeDefined()
      expect(Object.hasOwn(projected!.tracks, badKey)).toBe(false)
      expect(Object.hasOwn(projected!.albums, badKey)).toBe(false)
      expect(Object.hasOwn(projected!.artists, badKey)).toBe(false)
      expect(Object.hasOwn(projected!.contexts, badKey)).toBe(false)
      expect(({} as Record<string, unknown>).bpm).toBeUndefined()
      expect(
        diffWireMeta(
          { tracks: {}, albums: {}, artists: {}, contexts: {} },
          {
            tracks: Object.defineProperty({}, badKey, {
              value: {
                audio: {
                  bpm: 99,
                  key: null,
                  mode: null,
                  keyLabel: null,
                  camelot: null,
                  camelotColor: null
                }
              },
              enumerable: true
            }),
            albums: {},
            artists: {},
            contexts: {}
          }
        )
      ).toBeNull()
    }

    // 4. S4-M4: CORS OPTIONS preflight requests to /health and /api/state
    for (const endpoint of ['/health', '/api/state']) {
      const allowedPreflight = await invokeExpress(
        app,
        endpoint,
        {
          host: '127.0.0.1:24872',
          origin: 'http://localhost:3000',
          'access-control-request-headers': 'content-type, x-custom'
        },
        'OPTIONS'
      )
      expect(allowedPreflight.status).toBe(204)
      expect(allowedPreflight.headers['access-control-allow-origin']).toBe('http://localhost:3000')
      expect(allowedPreflight.headers['access-control-allow-methods']).toBe('GET, OPTIONS')
      expect(allowedPreflight.headers['access-control-allow-headers']).toBe(
        'content-type, x-custom'
      )
      expect(String(allowedPreflight.headers['vary'])).toContain('Origin')

      const filePreflight = await invokeExpress(
        app,
        endpoint,
        {
          host: '127.0.0.1:24872',
          origin: 'null'
        },
        'OPTIONS'
      )
      expect(filePreflight.status).toBe(204)
      expect(filePreflight.headers['access-control-allow-origin']).toBe('null')
      expect(filePreflight.headers['access-control-allow-methods']).toBe('GET, OPTIONS')

      const evilPreflight = await invokeExpress(
        app,
        endpoint,
        {
          host: '127.0.0.1:24872',
          origin: 'https://evil.example',
          'access-control-request-headers': 'authorization'
        },
        'OPTIONS'
      )
      expect(evilPreflight.status).toBe(204)
      expect(evilPreflight.headers['access-control-allow-origin']).toBeUndefined()
      expect(evilPreflight.headers['access-control-allow-headers']).toBeUndefined()
      expect(evilPreflight.headers['vary']).toBe('Origin')

      // L3.4: leading/embedded control chars (\x0b, \x00, \x7f) must not cause ERR_INVALID_CHAR 500
      const leadingVtPreflight = await invokeExpress(
        app,
        endpoint,
        {
          host: '127.0.0.1:24872',
          origin: ' http://localhost:5173 ',
          'access-control-request-headers': '\x0bcontent-type'
        },
        'OPTIONS'
      )
      expect(leadingVtPreflight.status).toBe(204)
      expect(leadingVtPreflight.headers['access-control-allow-origin']).toBe(
        'http://localhost:5173'
      )
      expect(leadingVtPreflight.headers['access-control-allow-headers']).toBe('content-type')

      const nullCharPreflight = await invokeExpress(
        app,
        endpoint,
        {
          host: '127.0.0.1:24872',
          origin: 'http://localhost:5173',
          'access-control-request-headers': 'content-type,\x00bad'
        },
        'OPTIONS'
      )
      expect(nullCharPreflight.status).toBe(204)
      expect(nullCharPreflight.headers['access-control-allow-headers']).toBeUndefined()
    }

    wss.clients.clear()
    extendedMetadataFetcher.resetSession({ wipeToken: true })
  })

  it('recovers cleanly to a new free port when webWidgetPort changes while an in-flight listen() on a busy port fails', async () => {
    const busyPort = await getFreePort()
    const freePort = await getFreePort()
    const blocker = http.createServer()
    await new Promise<void>((resolve) => blocker.listen(busyPort, '127.0.0.1', () => resolve()))

    try {
      const { applicationStore } = await import('./state')
      const { initWebWidget, getWebWidgetServer } = await import('./web-widget')
      const srv = getWebWidgetServer()

      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: busyPort }
      }))
      initWebWidget()

      // Change port to freePort while server.listen(busyPort) is still in flight
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, webWidgetPort: freePort }
      }))

      await vi.waitFor(() => {
        expect(srv.listening).toBe(true)
      })
      expect(applicationStore.getState().webWidgetPortError).toBe(false)
      expect((srv.address() as AddressInfo).port).toBe(freePort)
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('[S4-L2] rejects malformed ?meta= tokens with trailing colon segments', async () => {
    const { parseStateQueryOptions } = await import('./web-widget')

    expect(
      parseStateQueryOptions(new URLSearchParams('meta=colors:current:extra,audio:')).meta
    ).toBeNull()

    expect(
      parseStateQueryOptions(
        new URLSearchParams('meta=colors:current:extra,beats:next,vocals:,artist')
      ).meta
    ).toEqual({
      beats: 'next',
      artist: 'current'
    })
  })

  it('[S4-L4] builds dev renderer redirect URL using bound port and raw query parameters', async () => {
    const { buildDevRendererRedirectUrl } = await import('./web-widget')

    const redirected = buildDevRendererRedirectUrl(
      'http://localhost:5173',
      '/web-widget/',
      '/web-widget/?theme=dark&tag=a&tag=b&__wsport=9999',
      25123
    )
    const parsed = new URL(redirected)
    expect(parsed.origin).toBe('http://localhost:5173')
    expect(parsed.pathname).toBe('/web-widget/')
    expect(parsed.searchParams.get('theme')).toBe('dark')
    expect(parsed.searchParams.getAll('tag')).toEqual(['a', 'b'])
    expect(parsed.searchParams.get('__wsport')).toBe('25123')
  })

  it('[L1] does not set stale webWidgetPortError when Local Server is disabled while listen() fails', async () => {
    const busyPort = await getFreePort()
    const blocker = http.createServer()
    await new Promise<void>((resolve) => blocker.listen(busyPort, '127.0.0.1', () => resolve()))

    try {
      const { applicationStore } = await import('./state')
      const { initWebWidget, getWebWidgetServer } = await import('./web-widget')
      const srv = getWebWidgetServer()

      let sawError = false
      const onErr = () => {
        sawError = true
      }
      srv.on('error', onErr)
      try {
        applicationStore.setState((s) => ({
          userSettings: { ...s.userSettings, enableWebWidget: true, webWidgetPort: busyPort }
        }))
        initWebWidget()

        // Disable Local Server while listen(busyPort) is still in flight
        applicationStore.setState((s) => ({
          userSettings: { ...s.userSettings, enableWebWidget: false }
        }))

        await vi.waitFor(() => {
          expect(sawError).toBe(true)
        })
        expect(applicationStore.getState().webWidgetPortError).toBe(false)
      } finally {
        srv.off('error', onErr)
      }
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()))
    }
  })

  it('enforces strict local control origin & Sec-Fetch-Site rules while allowing OBS http://absolute', async () => {
    const { isAllowedLocalControlOrigin } = await import('./web-widget')

    // Non-browser clients (missing Origin)
    expect(isAllowedLocalControlOrigin(undefined)).toBe(true)
    expect(isAllowedLocalControlOrigin(undefined, 'same-origin')).toBe(true)
    expect(isAllowedLocalControlOrigin(undefined, 'none')).toBe(true)
    expect(isAllowedLocalControlOrigin(undefined, 'cross-site')).toBe(false)

    // Allowed local & OBS origins
    expect(isAllowedLocalControlOrigin('http://localhost:5173')).toBe(true)
    expect(isAllowedLocalControlOrigin('http://127.0.0.1:24872')).toBe(true)
    expect(isAllowedLocalControlOrigin('http://[::1]:3000')).toBe(true)
    expect(isAllowedLocalControlOrigin('http://absolute')).toBe(true)
    expect(isAllowedLocalControlOrigin('HTTP://ABSOLUTE')).toBe(true)

    // Rejected origins (including Origin: null to block sandboxed iframes)
    expect(isAllowedLocalControlOrigin('null')).toBe(false)
    expect(isAllowedLocalControlOrigin('NULL')).toBe(false)
    expect(isAllowedLocalControlOrigin('')).toBe(false)
    expect(isAllowedLocalControlOrigin('https://evil.example')).toBe(false)
  })

  it('handles /api/command and /api/search CORS preflights, feature gates, validation, errors, and success', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp } = await import('./web-widget')
    const { spotifyCommandController } = await import('./spotify/commands')
    const { spotifySearchClient } = await import('./spotify/search')
    const { SpotifyApiError } = await import('./spotify/api-error')

    const app = getWebWidgetApp()

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowExtraMetadata: false,
        allowPlaybackControl: false,
        allowSearch: false
      }
    }))

    // 1. OPTIONS preflight succeeds with ACAH: Content-Type even when feature is disabled
    const optCmd = await invokeExpress(
      app,
      '/api/command',
      { origin: 'http://localhost:5173' },
      'OPTIONS'
    )
    expect(optCmd.status).toBe(204)
    expect(optCmd.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(optCmd.headers['access-control-allow-headers']).toBe('Content-Type')
    expect(optCmd.headers['access-control-allow-methods']).toBe('POST, OPTIONS')

    // 2. OPTIONS rejects Origin: null
    const optNull = await invokeExpress(app, '/api/command', { origin: 'null' }, 'OPTIONS')
    expect(optNull.status).toBe(403)
    expect(optNull.headers['access-control-allow-origin']).toBeUndefined()

    // 3. POST /api/command rejects feature_disabled with ACAO for allowed origins
    const disabledCmd = await invokeExpress(
      app,
      '/api/command',
      {
        origin: 'http://absolute',
        'content-type': 'application/json'
      },
      'POST',
      JSON.stringify({ command: 'pause' })
    )
    expect(disabledCmd.status).toBe(403)
    expect(disabledCmd.headers['access-control-allow-origin']).toBe('http://absolute')
    expect(JSON.parse(disabledCmd.body)).toEqual({
      ok: false,
      error: {
        code: 'feature_disabled',
        message: 'Playback control is disabled in Spotilocal Preferences'
      }
    })

    // 3b. GET /api/search rejects feature_disabled with ACAO for allowed origins
    const disabledSearch = await invokeExpress(app, '/api/search?q=test', {
      origin: 'http://absolute'
    })
    expect(disabledSearch.status).toBe(403)
    expect(disabledSearch.headers['access-control-allow-origin']).toBe('http://absolute')
    expect(JSON.parse(disabledSearch.body)).toEqual({
      ok: false,
      error: {
        code: 'feature_disabled',
        message: 'Catalog search is disabled in Spotilocal Preferences'
      }
    })

    // 4. GET /api/search rejects cross-site missing-Origin probes with 403 forbidden_origin
    const crossSiteSearch = await invokeExpress(app, '/api/search?q=test', {
      'sec-fetch-site': 'cross-site'
    })
    expect(crossSiteSearch.status).toBe(403)
    expect(JSON.parse(crossSiteSearch.body).error.code).toBe('forbidden_origin')

    // 5. HEAD /api/search and GET /api/command return 405 with Allow header
    const headSearch = await invokeExpress(app, '/api/search?q=test', {}, 'HEAD')
    expect(headSearch.status).toBe(405)
    expect(headSearch.headers['allow']).toBe('GET, OPTIONS')

    const getCmd = await invokeExpress(app, '/api/command', {}, 'GET')
    expect(getCmd.status).toBe(405)
    expect(getCmd.headers['allow']).toBe('POST, OPTIONS')

    // Enable both toggles
    applicationStore.setState((s) => ({
      userSettings: {
        ...s.userSettings,
        allowPlaybackControl: true,
        allowSearch: true
      }
    }))

    // /health advertises both capabilities true
    const healthRes = JSON.parse((await invokeExpress(app, '/health')).body)
    expect(healthRes.capabilities).toEqual({
      extraMetadata: false,
      passiveLyrics: true,
      playbackControl: true,
      search: true,
      lookup: true
    })

    // 6. Non-JSON Content-Type -> 415 unsupported_media_type
    const badCt = await invokeExpress(
      app,
      '/api/command',
      { origin: 'http://localhost:5173', 'content-type': 'text/plain' },
      'POST',
      '{"command":"pause"}'
    )
    expect(badCt.status).toBe(415)
    expect(badCt.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(JSON.parse(badCt.body).error.code).toBe('unsupported_media_type')

    // 7. Malformed JSON -> JSON 400 invalid_request with ACAO (never Express HTML)
    const badJson = await invokeExpress(
      app,
      '/api/command',
      {
        origin: 'http://localhost:5173',
        'content-type': 'application/json; charset=utf-8'
      },
      'POST',
      '{not valid json'
    )
    expect(badJson.status).toBe(400)
    expect(badJson.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(JSON.parse(badJson.body).error.code).toBe('invalid_request')

    // 8. Oversized payload (> 16 KB) -> 413 payload_too_large
    const hugeBody = JSON.stringify({ command: 'play', uri: 'x'.repeat(20_000) })
    const tooLarge = await invokeExpress(
      app,
      '/api/command',
      { 'content-type': 'application/json' },
      'POST',
      hugeBody
    )
    expect(tooLarge.status).toBe(413)
    expect(JSON.parse(tooLarge.body).error.code).toBe('payload_too_large')

    // 9. Successful POST /api/command & 429 Retry-After header propagation
    const execSpy = vi
      .spyOn(spotifyCommandController, 'execute')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(
        new SpotifyApiError(429, 'rate_limited', 'Slow down', { retryAfterMs: 400 })
      )
    const okCmd = await invokeExpress(
      app,
      '/api/command',
      { 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ command: 'pause' })
    )
    expect(okCmd.status).toBe(200)
    expect(JSON.parse(okCmd.body)).toEqual({ ok: true })
    expect(execSpy).toHaveBeenCalledWith({ command: 'pause' }, { signal: expect.any(AbortSignal) })

    const limitedCmd = await invokeExpress(
      app,
      '/api/command',
      { 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ command: 'pause' })
    )
    expect(limitedCmd.status).toBe(429)
    expect(limitedCmd.headers['retry-after']).toBe('1')
    expect(JSON.parse(limitedCmd.body).error).toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 400
    })
    execSpy.mockRestore()

    // 10. Successful GET /api/search
    const searchSpy = vi.spyOn(spotifySearchClient, 'search').mockResolvedValueOnce({
      query: 'daft punk',
      offset: 0,
      limit: 5,
      total: 1,
      hasMore: false,
      items: []
    })
    const okSearch = await invokeExpress(app, '/api/search?q=daft+punk&limit=5', {
      origin: 'http://localhost:5173'
    })
    expect(okSearch.status).toBe(200)
    expect(okSearch.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(JSON.parse(okSearch.body).query).toBe('daft punk')
    searchSpy.mockRestore()

    // 11. Unexpected non-SpotifyApiError from GET /api/search maps to 502 upstream_error
    const searchErrSpy = vi
      .spyOn(spotifySearchClient, 'search')
      .mockRejectedValueOnce(new Error('unexpected failure'))
    const errSearch = await invokeExpress(app, '/api/search?q=boom')
    expect(errSearch.status).toBe(502)
    expect(JSON.parse(errSearch.body)).toEqual({
      ok: false,
      error: {
        code: 'upstream_error',
        message: 'Unexpected error executing catalog search'
      }
    })
    searchErrSpy.mockRestore()
  })

  it('supports opt-in ?devices=true on HTTP/WS gated on allowPlaybackControl, excludes localDeviceId via hobs_ prefix, clears immediately when disabled, and accepts transfer via /api/command', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const { spotifySession } = await import('./spotify/session')
    const { spotifyCommandController } = await import('./spotify/commands')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    const localHex = 'd'.repeat(40)
    spotifySession.setLocalDeviceIdPrefix(localHex.slice(0, 35))

    const desk = {
      id: 'dev-desk',
      name: 'MacBook Pro',
      type: 'computer',
      volume: 0.6,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }
    const speaker = {
      id: 'dev-speaker',
      name: 'Studio Monitor',
      type: 'speaker',
      volume: 0.4,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }
    const hiddenLocal = {
      id: localHex,
      name: 'Web Player (Chrome)',
      type: 'computer',
      volume: 1,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }

    // Idle startup (`isStateHealthy: false`, `device: null`) with `allowPlaybackControl: false`
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: false,
      device: null,
      connectDevices: [desk, hiddenLocal, speaker],
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowPlaybackControl: false
      }
    }))

    // 1. Default HTTP /api/state omits `devices` completely
    const defaultHttp = JSON.parse((await invokeExpress(app, '/api/state')).body)
    expect('devices' in defaultHttp).toBe(false)

    // 2. ?devices=true returns [] while allowPlaybackControl is OFF
    const disabledHttp = JSON.parse((await invokeExpress(app, '/api/state?devices=true')).body)
    expect(disabledHttp.device).toBeNull()
    expect(disabledHttp.devices).toEqual([])

    // 3. Connect three WS clients: default (no devices), ?devices=true (patches), ?devices=true&patches=false (full)
    const wsPlain = new FakeClientSocket()
    const wsDevices = new FakeClientSocket()
    const wsDevicesFull = new FakeClientSocket()
    wss.clients.add(wsPlain as unknown as WebSocket)
    wss.clients.add(wsDevices as unknown as WebSocket)
    wss.clients.add(wsDevicesFull as unknown as WebSocket)
    wss.emit('connection', wsPlain as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    wss.emit(
      'connection',
      wsDevices as unknown as WebSocket,
      { url: '/?devices=true' } as http.IncomingMessage
    )
    wss.emit(
      'connection',
      wsDevicesFull as unknown as WebSocket,
      { url: '/?devices=true&patches=false' } as http.IncomingMessage
    )

    expect('devices' in JSON.parse(wsPlain.sent[0]).value).toBe(false)
    expect(JSON.parse(wsDevices.sent[0]).value.devices).toEqual([])
    expect(JSON.parse(wsDevicesFull.sent[0]).value.devices).toEqual([])

    // 4. Enabling allowPlaybackControl immediately streams filtered devices (excluding hidden local player via hobs_ prefix!) even while device is null and isStateHealthy is false
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowPlaybackControl: true }
    }))

    expect(wsPlain.sent).toHaveLength(1) // zero traffic for non-opted-in socket
    expect(wsDevices.sent).toHaveLength(2)
    expect(JSON.parse(wsDevices.sent[1])).toEqual({
      command: 'patch',
      value: { devices: [desk, speaker] }
    })
    expect(JSON.parse(wsDevicesFull.sent[1])).toMatchObject({
      command: 'state',
      value: { device: null, devices: [desk, speaker] }
    })

    // HTTP /api/state?devices=true also returns the filtered idle list with device: null and promoted localDeviceId
    const enabledHttp = JSON.parse((await invokeExpress(app, '/api/state?devices=true')).body)
    expect(enabledHttp.device).toBeNull()
    expect(enabledHttp.devices).toEqual([desk, speaker])
    expect(spotifySession.getSnapshot().localDeviceId).toBe(localHex)

    // 5. Cluster-only active device update while idle (`isStateHealthy: false`, no currentTrackUri)
    //    syncs BOTH `state.device` and `state.devices` in ONE atomic patch (never leaving device: null while devices[i].isActive: true)
    wsDevices.sent.length = 0
    wsPlain.sent.length = 0
    const activeDesk = { ...desk, isActive: true }
    const activeDeskDevice = {
      name: desk.name,
      type: desk.type,
      volume: desk.volume,
      supportsVolume: true,
      isRestricted: false
    }
    applicationStore.setState({
      isStateHealthy: false,
      device: activeDeskDevice,
      connectDevices: [activeDesk, speaker]
    })
    expect(wsDevices.sent).toHaveLength(1)
    expect(JSON.parse(wsDevices.sent[0])).toEqual({
      command: 'patch',
      value: {
        device: activeDeskDevice,
        devices: [activeDesk, speaker]
      }
    })
    expect(wsPlain.sent).toHaveLength(1)
    expect(JSON.parse(wsPlain.sent[0])).toEqual({
      command: 'patch',
      value: { device: activeDeskDevice }
    })
    const idleActivatedHttp = JSON.parse((await invokeExpress(app, '/api/state?devices=true')).body)
    expect(idleActivatedHttp.device).toEqual(activeDeskDevice)
    expect(idleActivatedHttp.devices).toEqual([activeDesk, speaker])

    // 5b. Updating device + connectDevices together in a healthy state also emits ONE atomic patch containing both
    wsDevices.sent.length = 0
    wsPlain.sent.length = 0
    const activeSpeaker = { ...speaker, isActive: true }
    const activeSpeakerDevice = {
      name: speaker.name,
      type: speaker.type,
      volume: speaker.volume,
      supportsVolume: true,
      isRestricted: false
    }
    applicationStore.setState({
      isStateHealthy: true,
      device: activeSpeakerDevice,
      connectDevices: [activeSpeaker, desk]
    })
    expect(wsDevices.sent).toHaveLength(1)
    expect(JSON.parse(wsDevices.sent[0])).toEqual({
      command: 'patch',
      value: {
        device: activeSpeakerDevice,
        devices: [activeSpeaker, desk]
      }
    })
    expect(wsPlain.sent).toHaveLength(1)
    expect('devices' in JSON.parse(wsPlain.sent[0]).value).toBe(false)

    // 6. Toggling allowPlaybackControl OFF immediately clears state.devices to [] over WS (and sends nothing to wsPlain)
    wsDevices.sent.length = 0
    wsDevicesFull.sent.length = 0
    wsPlain.sent.length = 0
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowPlaybackControl: false }
    }))
    expect(wsPlain.sent).toHaveLength(0)
    expect(wsDevices.sent).toHaveLength(1)
    expect(JSON.parse(wsDevices.sent[0])).toEqual({
      command: 'patch',
      value: { devices: [] }
    })
    expect(wsDevicesFull.sent).toHaveLength(1)
    expect(JSON.parse(wsDevicesFull.sent[0]).value.devices).toEqual([])

    // 7. POST /api/command accepts transfer when allowPlaybackControl is enabled
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowPlaybackControl: true }
    }))
    const execSpy = vi.spyOn(spotifyCommandController, 'execute').mockResolvedValueOnce(undefined)
    const transferRes = await invokeExpress(
      app,
      '/api/command',
      { origin: 'http://localhost:5173', 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ command: 'transfer', deviceId: 'dev-speaker', play: true })
    )
    expect(transferRes.status).toBe(200)
    expect(JSON.parse(transferRes.body)).toEqual({ ok: true })
    expect(execSpy).toHaveBeenCalledWith(
      {
        command: 'transfer',
        deviceId: 'dev-speaker',
        play: true
      },
      { signal: expect.any(AbortSignal) }
    )
    execSpy.mockRestore()

    // 8. ?patches=false&devices=true&meta=colors preserves both devices & meta across meta broadcasts, and logout clears devices without leaking localDeviceId
    const { extendedMetadataCache, EXT_VISUAL_IDENTITY_TRAIT } =
      await import('./spotify/extended-metadata')
    const { resetPlaybackState } = await import('./spotify/resolver')

    applicationStore.setState({
      isStateHealthy: true,
      current: {
        type: 'track',
        uri: 'spotify:track:dev-meta-1',
        name: 'Track 1',
        durationMs: 180_000,
        uid: 'u-1',
        source: 'context',
        playbackId: 'pb-1',
        isLocal: false,
        isExplicit: false,
        canvas: null,
        images: null,
        album: { uri: 'spotify:album:a1', name: 'Album 1', images: null },
        artists: [{ uri: 'spotify:artist:ar1', name: 'Artist 1' }]
      },
      connectDevices: [activeDesk, hiddenLocal, speaker]
    })

    const wsFullMetaDevices = new FakeClientSocket()
    wss.clients.add(wsFullMetaDevices as unknown as WebSocket)
    wss.emit(
      'connection',
      wsFullMetaDevices as unknown as WebSocket,
      { url: '/?patches=false&devices=true&meta=colors' } as http.IncomingMessage
    )
    wsFullMetaDevices.sent.length = 0

    // Passive color arrival triggers broadcastMetaUpdate -> full state MUST still include filtered `devices`!
    extendedMetadataCache.setLightKind(
      'spotify:track:dev-meta-1',
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: {
          accent: '#1db954',
          minContrast: null,
          highContrast: null,
          higherContrast: null
        },
        colors: {
          accent: '#1db954',
          minContrast: null,
          highContrast: null,
          higherContrast: null
        },
        images: null
      },
      { etag: 'c1', cacheTtlInSeconds: 600, source: 'passive' }
    )
    await Promise.resolve()
    await Promise.resolve()

    expect(wsFullMetaDevices.sent).toHaveLength(1)
    const afterMetaFull = JSON.parse(wsFullMetaDevices.sent[0])
    expect(afterMetaFull.command).toBe('state')
    expect(afterMetaFull.value.devices).toEqual([activeDesk, speaker])
    expect(afterMetaFull.value.meta.tracks['spotify:track:dev-meta-1'].colors.accent).toBe(
      '#1db954'
    )

    // Logout must clear devices to [] without ever emitting a frame containing hiddenLocal!
    wsDevices.sent.length = 0
    wsFullMetaDevices.sent.length = 0
    resetPlaybackState()
    for (const raw of [...wsDevices.sent, ...wsFullMetaDevices.sent]) {
      expect(raw).not.toContain(localHex)
    }
    expect(JSON.parse(wsDevices.sent.at(-1)!).value.devices).toEqual([])
    expect(JSON.parse(wsFullMetaDevices.sent.at(-1)!).value.devices).toEqual([])

    wss.clients.clear()
  })

  it('responds promptly (never hangs) on /api/search reset, rejects /api/command disabled mid-parse, syncs device+devices atomically during cold track holds, and validates dev renderer URL strictly', async () => {
    const { applicationStore } = await import('./state')
    const {
      buildDevRendererRedirectUrl,
      getWebWidgetApp,
      getWebWidgetWss,
      isAllowedLocalControlOrigin,
      isAllowedWebSocketOrigin,
      isAllowedWidgetStaticPath
    } = await import('./web-widget')
    const { spotifySession } = await import('./spotify/session')
    const { spotifyCommandController } = await import('./spotify/commands')
    const { is } = await import('@electron-toolkit/utils')
    const { app: electronApp } = await import('electron')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    // 1. GET /api/search responds with 403 feature_disabled (never hangs) when allowSearch turns OFF mid-flight
    spotifySession.setAccessToken('valid-token-1234567890')
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowSearch: true,
        allowPlaybackControl: true
      }
    }))
    mockNetFetch.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true }
          )
        })
    )
    const inFlightSearch = invokeExpress(app, '/api/search?q=hang-test')
    await Promise.resolve()
    await Promise.resolve()
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowSearch: false }
    }))
    const searchRes = await inFlightSearch
    expect(searchRes.status).toBe(403)
    expect(JSON.parse(searchRes.body).error).toEqual({
      code: 'feature_disabled',
      message: 'Catalog search is disabled in Spotilocal Preferences'
    })

    // 2. POST /api/command rejects with 403 feature_disabled if allowPlaybackControl flips OFF before body finishes streaming
    const execSpy = vi.spyOn(spotifyCommandController, 'execute')
    const slowStream = new Readable({
      read() {
        return undefined
      }
    })
    const rawBody = Buffer.from(JSON.stringify({ command: 'pause' }), 'utf8')
    const slowReq = Object.assign(slowStream, {
      method: 'POST',
      url: '/api/command',
      headers: {
        host: '127.0.0.1:24872',
        'content-type': 'application/json',
        'content-length': String(rawBody.byteLength)
      },
      complete: false,
      connection: {},
      socket: { remoteAddress: '127.0.0.1' }
    }) as unknown as http.IncomingMessage
    slowReq.on('end', () => {
      ;(slowReq as { complete: boolean }).complete = true
    })
    const slowCmdResult = new Promise<{ status: number; body: string }>((resolve) => {
      let bodyOut = ''
      const resHeaders: Record<string, string | string[]> = {}
      const fakeRes = Object.assign(new EventEmitter(), {
        statusCode: 200,
        destroyed: false,
        headersSent: false,
        writableEnded: false,
        setHeader(k: string, v: string | string[]) {
          resHeaders[k.toLowerCase()] = v
        },
        getHeader(k: string) {
          return resHeaders[k.toLowerCase()]
        },
        removeHeader(k: string) {
          delete resHeaders[k.toLowerCase()]
        },
        end(chunk?: string | Buffer) {
          if (chunk) bodyOut += chunk.toString()
          this.headersSent = true
          this.writableEnded = true
          resolve({ status: this.statusCode, body: bodyOut })
        }
      }) as unknown as http.ServerResponse
      ;(app as unknown as (r: http.IncomingMessage, s: http.ServerResponse) => void)(
        slowReq,
        fakeRes
      )
    })
    // Initial middleware passed while enabled; now user turns allowPlaybackControl OFF before body arrives
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowPlaybackControl: false }
    }))
    slowStream.push(rawBody)
    slowStream.push(null)
    const slowRes = await slowCmdResult
    expect(slowRes.status).toBe(403)
    expect(JSON.parse(slowRes.body).error.code).toBe('feature_disabled')
    expect(execSpy).not.toHaveBeenCalled()
    execSpy.mockRestore()

    // 3. Cold track hold (`isStateHealthy: false` WITH `currentTrackUri`) still updates device + devices in ONE atomic patch
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      currentTrackUri: 'spotify:track:prev',
      device: {
        name: 'Old Speaker',
        type: 'speaker',
        volume: 0.5,
        supportsVolume: true,
        isRestricted: false
      },
      connectDevices: [
        {
          id: 'dev-1',
          name: 'Old Speaker',
          type: 'speaker',
          volume: 0.5,
          supportsVolume: true,
          isActive: true,
          isRestricted: false
        }
      ],
      userSettings: { ...s.userSettings, allowPlaybackControl: true }
    }))
    const wsDev = new FakeClientSocket()
    wss.clients.add(wsDev as unknown as WebSocket)
    wss.emit(
      'connection',
      wsDev as unknown as WebSocket,
      { url: '/?devices=true' } as http.IncomingMessage
    )
    wsDev.sent.length = 0

    const newDevice = {
      name: 'New Speaker',
      type: 'speaker',
      volume: 0.7,
      supportsVolume: true,
      isRestricted: false
    }
    const newConnectList = [
      {
        id: 'dev-2',
        name: 'New Speaker',
        type: 'speaker',
        volume: 0.7,
        supportsVolume: true,
        isActive: true,
        isRestricted: false
      }
    ]
    applicationStore.setState({
      isStateHealthy: false,
      currentTrackUri: 'spotify:track:cold-unfetched',
      device: newDevice,
      connectDevices: newConnectList
    })
    expect(wsDev.sent).toHaveLength(1)
    expect(JSON.parse(wsDev.sent[0])).toEqual({
      command: 'patch',
      value: { device: newDevice, devices: newConnectList }
    })
    const httpCold = JSON.parse((await invokeExpress(app, '/api/state?devices=true')).body)
    expect(httpCold.device).toEqual(newDevice)
    expect(httpCold.devices).toEqual(newConnectList)
    wss.clients.clear()

    // 4. Dev renderer origin & static path guards reject non-loopback/malformed origins and packaged dev paths, and strip trailing slash on redirect
    const prevDev = is.dev
    const prevPackaged = electronApp.isPackaged
    try {
      ;(is as { dev: boolean }).dev = true
      ;(electronApp as { isPackaged: boolean }).isPackaged = false
      vi.stubEnv('ELECTRON_RENDERER_URL', 'https://evil.example:5173/')
      expect(isAllowedWebSocketOrigin('https://evil.example:5173')).toBe(false)
      expect(isAllowedLocalControlOrigin('https://evil.example:5173')).toBe(false)

      vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173/')
      // Malformed non-origin strings with path or userinfo are rejected even in dev mode
      expect(isAllowedWebSocketOrigin('http://localhost:5173/foo')).toBe(false)
      expect(isAllowedLocalControlOrigin('http://localhost:5173/foo')).toBe(false)
      expect(isAllowedWebSocketOrigin('http://user@localhost:5173')).toBe(false)
      expect(isAllowedLocalControlOrigin('http://user@localhost:5173')).toBe(false)
      expect(isAllowedWidgetStaticPath('/@vite/client')).toBe(true)

      ;(electronApp as { isPackaged: boolean }).isPackaged = true
      expect(isAllowedWidgetStaticPath('/@vite/client')).toBe(false)
      expect(
        buildDevRendererRedirectUrl('http://localhost:5173/', '/web-widget/', '/web-widget/', 24872)
      ).toBe('http://localhost:5173/web-widget/?__wsport=24872')
      expect(buildDevRendererRedirectUrl('http://localhost:5173/', '/debug', '/debug', 24872)).toBe(
        'http://localhost:5173/debug/?__wsport=24872'
      )
    } finally {
      ;(is as { dev: boolean }).dev = prevDev
      ;(electronApp as { isPackaged: boolean }).isPackaged = prevPackaged
      vi.unstubAllEnvs()
    }
  })

  it('serves GET /api/lookup (CORS, HEAD/POST 405, Option B gating, 404), returns { ok, uid } on queue_add, and streams state.restrictions over HTTP and WS', async () => {
    const { spotifyCommandController } = await import('./spotify/commands')
    const { spotifyLookupService } = await import('./spotify/lookup')
    const { SpotifyApiError } = await import('./spotify/api-error')
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      isStateHealthy: true,
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowPlaybackControl: true,
        allowSearch: false,
        allowExtraMetadata: false
      }
    }))

    // 1. Both search & extraMetadata OFF -> /health.capabilities.lookup is false & /api/lookup returns 403 feature_disabled
    expect(JSON.parse((await invokeExpress(app, '/health')).body).capabilities.lookup).toBe(false)
    const disabledLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { origin: 'http://localhost:5173' }
    )
    expect(disabledLookup.status).toBe(403)
    expect(JSON.parse(disabledLookup.body).error.code).toBe('feature_disabled')

    // 2. Method & CORS guards on /api/lookup
    const headLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { origin: 'http://localhost:5173' },
      'HEAD'
    )
    expect(headLookup.status).toBe(405)

    const postLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { origin: 'http://localhost:5173' },
      'POST',
      '{}'
    )
    expect(postLookup.status).toBe(405)
    expect(JSON.parse(postLookup.body).error.code).toBe('method_not_allowed')

    const blockedOriginLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { origin: 'https://evil.example' }
    )
    expect(blockedOriginLookup.status).toBe(403)
    expect(JSON.parse(blockedOriginLookup.body).error.code).toBe('forbidden_origin')
    expect(JSON.parse(blockedOriginLookup.body).error.message).toContain('lookup')

    const preflightLookup = await invokeExpress(
      app,
      '/api/lookup',
      {
        origin: 'http://localhost:5173',
        'access-control-request-method': 'GET'
      },
      'OPTIONS'
    )
    expect(preflightLookup.status).toBe(204)

    // 3. Option B enabled via allowSearch: /api/lookup succeeds and 404 maps cleanly
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, allowSearch: true }
    }))
    expect(JSON.parse((await invokeExpress(app, '/health')).body).capabilities.lookup).toBe(true)

    const mockLookupItem = {
      type: 'track' as const,
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      name: 'Never Gonna Give You Up',
      durationMs: 213_573,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:1234', name: 'Whenever You Need Somebody', images: null },
      artists: [{ uri: 'spotify:artist:5678', name: 'Rick Astley' }],
      isPlayable: true
    }
    const lookupSpy = vi
      .spyOn(spotifyLookupService, 'lookup')
      .mockResolvedValueOnce({ item: mockLookupItem })
      .mockRejectedValueOnce(
        new SpotifyApiError(404, 'not_found', 'Track was not found on Spotify')
      )

    const okLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { origin: 'http://localhost:5173' }
    )
    expect(okLookup.status).toBe(200)
    expect(JSON.parse(okLookup.body)).toEqual({ item: mockLookupItem })

    const notFoundLookup = await invokeExpress(
      app,
      '/api/lookup?uri=spotify:track:0000000000000000000000',
      { origin: 'http://localhost:5173' }
    )
    expect(notFoundLookup.status).toBe(404)
    expect(JSON.parse(notFoundLookup.body).error.code).toBe('not_found')
    lookupSpy.mockRestore()

    // 4. POST /api/command queue_add returns { ok: true, uid }
    const execSpy = vi
      .spyOn(spotifyCommandController, 'execute')
      .mockResolvedValueOnce({ uid: 'q-confirmed-99' })
    const qAddRes = await invokeExpress(
      app,
      '/api/command',
      { origin: 'http://localhost:5173', 'content-type': 'application/json' },
      'POST',
      JSON.stringify({ command: 'queue_add', uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' })
    )
    expect(qAddRes.status).toBe(200)
    expect(JSON.parse(qAddRes.body)).toEqual({ ok: true, uid: 'q-confirmed-99' })
    execSpy.mockRestore()

    // 5. state.restrictions is exposed in HTTP /api/state and patched live over WS (even while unhealthy)
    const ws = new FakeClientSocket()
    wss.clients.add(ws as unknown as WebSocket)
    wss.emit('connection', ws as unknown as WebSocket, { url: '/' } as http.IncomingMessage)
    const initialSnap = JSON.parse(ws.sent[0])
    expect(initialSnap.value.restrictions.disallowAddToQueue).toBe(false)
    ws.sent.length = 0

    const restrictedFlags = {
      disallowSeeking: false,
      disallowTogglingShuffle: false,
      disallowSmartShuffle: true,
      disallowTogglingRepeatContext: false,
      disallowTogglingRepeatTrack: false,
      disallowAddToQueue: true,
      disallowSetQueue: true
    }
    applicationStore.setState({
      isStateHealthy: false,
      playerRestrictions: restrictedFlags,
      restrictions: restrictedFlags
    })
    expect(ws.sent).toHaveLength(1)
    expect(JSON.parse(ws.sent[0])).toEqual({
      command: 'patch',
      value: { restrictions: restrictedFlags }
    })
    const httpState = JSON.parse((await invokeExpress(app, '/api/state')).body)
    expect(httpState.restrictions).toEqual(restrictedFlags)
    wss.clients.clear()
  })
})
