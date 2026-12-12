import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { AddressInfo } from 'node:net'
import { WebSocket } from 'ws'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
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
  headers: Record<string, string> = { host: '127.0.0.1:24872' }
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> =>
  new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: reqPath,
      headers,
      connection: {},
      socket: { remoteAddress: '127.0.0.1' }
    }) as unknown as http.IncomingMessage

    const resHeaders: Record<string, string | string[] | undefined> = {}
    let statusCode = 200
    let body = ''

    let headersSent = false
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      get headersSent() {
        return headersSent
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
          body += chunk.toString()
        }
        statusCode = res.statusCode || statusCode
        headersSent = true
        resolve({ status: statusCode, headers: resHeaders, body })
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
    expect(isAllowedWidgetStaticPath('/preferences/index.html')).toBe(false)
    expect(isAllowedWidgetStaticPath('/assets/preferences-C0iX0Up6.js')).toBe(false)
  })

  it('serves /health & /api/state with hardening headers, blocks DNS rebinding & ?web-widget bypass, and broadcasts patches vs ?patches=false', async () => {
    const { applicationStore } = await import('./state')
    const { getWebWidgetApp, getWebWidgetWss } = await import('./web-widget')
    const app = getWebWidgetApp()
    const wss = getWebWidgetWss()

    // /health returns schemaVersion 2 and security headers (no X-Powered-By)
    const health = await invokeExpress(app, '/health')
    expect(health.status).toBe(200)
    expect(health.headers['x-powered-by']).toBeUndefined()
    expect(health.headers['x-content-type-options']).toBe('nosniff')
    expect(health.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(health.body)).toMatchObject({ ok: true, schemaVersion: 2 })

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

    // Allowed WS origins: omitted (native/Node), 'null' (file:// OBS), loopback hosts
    expect(isAllowedWebSocketOrigin(undefined)).toBe(true)
    expect(isAllowedWebSocketOrigin('null')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://localhost:24872')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://127.0.0.1:24872')).toBe(true)
    expect(isAllowedWebSocketOrigin('http://[::1]:24872')).toBe(true)

    // Blocked external origins
    expect(isAllowedWebSocketOrigin('https://evil.com')).toBe(false)
    expect(isAllowedWebSocketOrigin('http://localhost.evil.com')).toBe(false)
    expect(isAllowedWebSocketOrigin('https://127.0.0.1.attacker.test')).toBe(false)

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
    expect(await verifyOrigin('http://127.0.0.1:24872')).toEqual({ ok: true, code: undefined })
    expect(await verifyOrigin(undefined)).toEqual({ ok: true, code: undefined })

    // CSP header includes localhost, 127.0.0.1, and IPv6 [::1] connect-src plus Spotify artwork CDNs
    const csp = buildWidgetCsp(24872)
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
          isLocal: false,
          isExplicit: null,
          canvas: null,
          images: null,
          album: null,
          artists: []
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
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: null,
      artists: [],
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
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: null,
      artists: []
    })
    const trackA = {
      type: 'track' as const,
      uri: 'spotify:track:a',
      name: 'Track A',
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: { uri: null, name: 'Album A', images: null },
      artists: []
    }
    const trackB = { ...trackA, uri: 'spotify:track:b', name: 'Track B' }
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

  it('broadcasts a single WS state update on relinked track start and zero patches when V2 playingUri arrives 160ms later', async () => {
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

    expect(wsClient.sent).toHaveLength(1)
    const firstMsg = JSON.parse(wsClient.sent[0])
    expect(firstMsg.command).toBe('patch')
    expect(firstMsg.value.current.uri).toBe(requestedUri)

    // +160ms later: V2 returns the relinked playingUri -> ZERO additional WS messages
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
  })

  it('sends zero 2nd WS patch when meta.is_explicit is present, and a metadata-only patch when isExplicit upgrades null -> true', async () => {
    await import('./spotify/resolver')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
      await import('./spotify/api-handlers')
    const { getWebWidgetWss } = await import('./web-widget')
    const wss = getWebWidgetWss()

    const req1 = 'spotify:track:ws-req-meta-exp'
    const play1 = 'spotify:track:ws-play-meta-exp'
    const req2 = 'spotify:track:ws-req-late-exp'
    const play2 = 'spotify:track:ws-play-late-exp'

    handleSpotifyTrackDataV2([
      {
        uri: req1,
        name: 'Song 1',
        albumOfTrack: {
          uri: 'spotify:album:ws-a1',
          name: 'A1',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/a1' }] }
        },
        artists: { items: [{ uri: 'spotify:artist:ar1', profile: { name: 'Ar1' } }] }
      },
      {
        uri: req2,
        name: 'Song 2',
        albumOfTrack: {
          uri: 'spotify:album:ws-a2',
          name: 'A2',
          coverArt: { sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/a2' }] }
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

    // Case 2: both meta.is_explicit and req2 contentRating omitted -> late EXPLICIT sends metadata-only patch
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
      uri: req2,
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
      uri: req2,
      isExplicit: true,
      album: { uri: 'spotify:album:ws-a2' }
    })
  })
})
