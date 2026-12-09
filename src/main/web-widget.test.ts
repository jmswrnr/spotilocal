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
    wss.emit('connection', wsClient as unknown as WebSocket, { url: '/' } as http.IncomingMessage)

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

    const apiAfterClear = await invokeExpress(app, '/api/state')
    expect(JSON.parse(apiAfterClear.body).previous).toEqual([])
    const lastWsPayload = JSON.parse(wsClient.sent[wsClient.sent.length - 1])
    expect(lastWsPayload).toEqual({ command: 'patch', value: { previous: [] } })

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
})
