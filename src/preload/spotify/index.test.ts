import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createDealerWsHostMatcher,
  disableProtectedMediaPlayback,
  ensureRightSidebarNowPlayingView,
  extractLyricsTrackUri,
  extractRequestUrl,
  handleDealerMessageData,
  handleSpotifyJsonByPath,
  isSpotifyPlayerLocation,
  MAX_PASSIVE_EXTENDED_METADATA_BYTES,
  MAX_PASSIVE_LYRICS_BYTES,
  parseSpotifyHttpsUrl
} from './helpers'

const mockIpcSend = vi.fn()

vi.mock('electron', () => ({
  ipcRenderer: {
    send: (...args: unknown[]) => mockIpcSend(...args)
  }
}))

describe('spotify preload boundary helpers', () => {
  it('matches regional and apex Spotify Dealer WSS hosts and rejects non-Spotify or ws:// URLs', () => {
    const isDealer = createDealerWsHostMatcher(__WEBSOCKET_HOSTNAME_PARTIAL__)

    // Real Spotify Dealer hosts
    expect(isDealer('wss://gew4-dealer.spotify.com/?access_token=abc')).toBe(true)
    expect(isDealer('wss://guc3-dealer.spotify.com/?access_token=abc')).toBe(true)
    expect(isDealer('wss://gae2-dealer.spotify.com/?access_token=abc')).toBe(true)
    expect(isDealer('wss://dealer.spotify.com/?access_token=abc')).toBe(true)
    expect(isDealer('wss://dealer-guc3.spotify.com/?access_token=abc')).toBe(true)
    expect(isDealer(new URL('wss://GEW4-DEALER.SPOTIFY.COM/?access_token=abc'))).toBe(true)

    // Disallowed schemes, non-dealer hosts, suffix spoofing, malformed URLs
    expect(isDealer('ws://gew4-dealer.spotify.com/?access_token=abc')).toBe(false)
    expect(isDealer('ws://dealer.spotify.com/')).toBe(false)
    expect(isDealer('https://dealer.spotify.com/')).toBe(false)
    expect(isDealer('wss://open.spotify.com/')).toBe(false)
    expect(isDealer('wss://dealer.spotify.com.evil.com/')).toBe(false)
    expect(isDealer('wss://evil-dealer.example.com/')).toBe(false)
    expect(isDealer('wss://fake-spotify.com/dealer.spotify.com')).toBe(false)
    expect(isDealer('not-a-url')).toBe(false)
  })

  it('parses Spotify HTTPS API URLs across real endpoints and rejects non-Spotify/HTTP URLs', () => {
    expect(
      parseSpotifyHttpsUrl('https://api-partner.spotify.com/pathfinder/v2/query')?.pathname
    ).toBe('/pathfinder/v2/query')
    expect(parseSpotifyHttpsUrl('https://api.spotify.com/v1/tracks?ids=123')?.pathname).toBe(
      '/v1/tracks'
    )
    expect(
      parseSpotifyHttpsUrl('https://spclient.wg.spotify.com/connect-state/v1/devices/hobs_123')
        ?.pathname
    ).toBe('/connect-state/v1/devices/hobs_123')
    expect(parseSpotifyHttpsUrl('https://gew4-spclient.spotify.com/melody/v1/time')?.pathname).toBe(
      '/melody/v1/time'
    )
    expect(parseSpotifyHttpsUrl('/v1/tracks', 'https://open.spotify.com/')?.hostname).toBe(
      'open.spotify.com'
    )

    expect(parseSpotifyHttpsUrl('http://api.spotify.com/v1/tracks')).toBeNull()
    expect(parseSpotifyHttpsUrl('https://api.spotify.com.evil.com/v1/tracks')).toBeNull()
    expect(parseSpotifyHttpsUrl('https://example.com/connect-state/v1')).toBeNull()
  })

  it('extracts request URLs from string, URL, and Request inputs', () => {
    expect(extractRequestUrl('https://api.spotify.com/v1/tracks')).toBe(
      'https://api.spotify.com/v1/tracks'
    )
    expect(extractRequestUrl(new URL('https://api.spotify.com/v1/tracks'))).toBe(
      'https://api.spotify.com/v1/tracks'
    )
    if (typeof Request !== 'undefined') {
      expect(extractRequestUrl(new Request('https://api.spotify.com/v1/tracks'))).toBe(
        'https://api.spotify.com/v1/tracks'
      )
    }
    expect(extractRequestUrl(undefined)).toBeUndefined()
  })

  it('emits expected IPC payloads for pathfinder, v1/tracks, connect-state, melody/time, and dealer WS frames', () => {
    const ipc = { send: vi.fn() }

    handleSpotifyJsonByPath(
      '/pathfinder/v2/query',
      {
        data: {
          tracks: [{ uri: 'spotify:track:1' }],
          trackUnion: { uri: 'spotify:track:1', canvas: { url: 'https://canvaz.scdn.co/1.mp4' } }
        }
      },
      ipc
    )
    expect(ipc.send).toHaveBeenCalledWith('spotify-track-data-v2', [{ uri: 'spotify:track:1' }])
    expect(ipc.send).toHaveBeenCalledWith('spotify-canvas-data', {
      uri: 'spotify:track:1',
      canvas: { url: 'https://canvaz.scdn.co/1.mp4' }
    })

    ipc.send.mockClear()
    handleSpotifyJsonByPath('/v1/tracks', { tracks: [{ uri: 'spotify:track:2' }] }, ipc)
    expect(ipc.send).toHaveBeenCalledWith('spotify-track-data', [{ uri: 'spotify:track:2' }])

    ipc.send.mockClear()
    const cluster = { active_device_id: 'dev1', devices: { dev1: { name: 'Mac' } } }
    const playerState = { timestamp: '1000', is_paused: false }
    handleSpotifyJsonByPath(
      '/connect-state/v1/devices/hobs',
      { cluster, player_state: playerState },
      ipc
    )
    expect(ipc.send).toHaveBeenCalledWith('spotify-player-state', playerState, cluster, 'http')

    ipc.send.mockClear()
    handleSpotifyJsonByPath('/connect-state/v1/cluster', cluster, ipc)
    expect(ipc.send).toHaveBeenCalledWith('spotify-cluster-data', cluster, 'http')

    ipc.send.mockClear()
    const baseServerTs = 1_700_000_001_000
    handleSpotifyJsonByPath('/melody/v1/time', { timestamp: baseServerTs }, ipc, {
      startTimestamp: baseServerTs + 50,
      requestDuration: 11
    })
    // Math.round((base + 50) + 5.5 - base) = 56 (integer ms, no .5 drift)
    expect(ipc.send).toHaveBeenCalledWith('set-system-clock-offset', 56)

    // Rejects zero/pre-2020 server timestamps
    ipc.send.mockClear()
    handleSpotifyJsonByPath('/melody/v1/time', { timestamp: 0 }, ipc, {
      startTimestamp: baseServerTs,
      requestDuration: 10
    })
    expect(ipc.send).not.toHaveBeenCalled()

    // Dealer WS: ignores non-string (ArrayBuffer/Blob) and ping frames, handles multi-payload frames
    ipc.send.mockClear()
    handleDealerMessageData(new ArrayBuffer(8), ipc)
    handleDealerMessageData(JSON.stringify({ type: 'ping' }), ipc)
    expect(ipc.send).not.toHaveBeenCalled()

    const wsPayload = JSON.stringify({
      type: 'message',
      payloads: [
        { cluster: { active_device_id: 'd1', player_state: playerState } },
        { cluster: { active_device_id: 'd2', devices: {} } }
      ]
    })
    handleDealerMessageData(wsPayload, ipc)
    expect(ipc.send).toHaveBeenNthCalledWith(
      1,
      'spotify-player-state',
      playerState,
      { active_device_id: 'd1', player_state: playerState },
      'ws'
    )
    expect(ipc.send).toHaveBeenNthCalledWith(
      2,
      'spotify-cluster-data',
      {
        active_device_id: 'd2',
        devices: {}
      },
      'ws'
    )
  })

  it('decompresses GZIP-encoded base64 Dealer WebSocket payloads', async () => {
    const ipc = { send: vi.fn() }
    const inner = {
      cluster: {
        active_device_id: 'dev-gz',
        player_state: { timestamp: '9000', is_paused: false }
      }
    }
    const base64Gz = gzipSync(Buffer.from(JSON.stringify(inner), 'utf-8')).toString('base64')
    const frame = JSON.stringify({
      type: 'message',
      headers: { 'Transfer-Encoding': 'gzip' },
      payloads: [base64Gz]
    })

    handleDealerMessageData(frame, ipc)
    await vi.waitFor(() => {
      expect(ipc.send).toHaveBeenCalledWith(
        'spotify-player-state',
        inner.cluster.player_state,
        inner.cluster,
        'ws'
      )
    })
  })

  it('preserves strict FIFO arrival order when an uncompressed frame arrives while a gzip frame is decompressing', async () => {
    const ipc = { send: vi.fn() }
    const first = {
      cluster: {
        active_device_id: 'dev-1',
        player_state: { timestamp: '1000', is_paused: false }
      }
    }
    const second = {
      cluster: {
        active_device_id: 'dev-2',
        player_state: { timestamp: '2000', is_paused: true }
      }
    }
    const firstFrame = JSON.stringify({
      type: 'message',
      headers: { 'Transfer-Encoding': 'gzip' },
      payloads: [gzipSync(Buffer.from(JSON.stringify(first), 'utf-8')).toString('base64')]
    })
    const secondFrame = JSON.stringify({
      type: 'message',
      payloads: [JSON.stringify(second)]
    })

    // Fire gzip frame then uncompressed frame synchronously back-to-back.
    handleDealerMessageData(firstFrame, ipc)
    handleDealerMessageData(secondFrame, ipc)

    await vi.waitFor(() => {
      expect(ipc.send).toHaveBeenCalledTimes(2)
    })
    expect(ipc.send).toHaveBeenNthCalledWith(
      1,
      'spotify-player-state',
      first.cluster.player_state,
      first.cluster,
      'ws'
    )
    expect(ipc.send).toHaveBeenNthCalledWith(
      2,
      'spotify-player-state',
      second.cluster.player_state,
      second.cluster,
      'ws'
    )
  })

  it('M6: does not allow an uncompressed frame arriving in the microtask gap after gzip decompression to overtake queued frames', async () => {
    const first = {
      cluster: {
        active_device_id: 'dev-1',
        player_state: { timestamp: '1000', is_paused: false }
      }
    }
    const second = {
      cluster: {
        active_device_id: 'dev-2',
        player_state: { timestamp: '2000', is_paused: true }
      }
    }
    const third = {
      cluster: {
        active_device_id: 'dev-3',
        player_state: { timestamp: '3000', is_paused: false }
      }
    }
    const firstFrame = JSON.stringify({
      type: 'message',
      headers: { 'Transfer-Encoding': 'gzip' },
      payloads: [gzipSync(Buffer.from(JSON.stringify(first), 'utf-8')).toString('base64')]
    })
    const secondFrame = JSON.stringify({
      type: 'message',
      payloads: [JSON.stringify(second)]
    })
    const thirdFrame = JSON.stringify({
      type: 'message',
      payloads: [JSON.stringify(third)]
    })

    const sentDevices: string[] = []
    const ipc = {
      send: vi.fn((_channel: string, ...args: unknown[]) => {
        const cluster = args[1] as { active_device_id: string } | undefined
        if (!cluster) return
        sentDevices.push(cluster.active_device_id)
        if (cluster.active_device_id === 'dev-1') {
          // Fires in the microtask gap right after frame 1 finishes while frame 2 is still queued
          queueMicrotask(() => {
            handleDealerMessageData(thirdFrame, ipc)
          })
        }
      })
    }

    handleDealerMessageData(firstFrame, ipc)
    handleDealerMessageData(secondFrame, ipc)

    await vi.waitFor(() => {
      expect(sentDevices).toHaveLength(3)
    })
    expect(sentDevices).toEqual(['dev-1', 'dev-2', 'dev-3'])
  })

  it('M6: bounds gzip Dealer decompression to MAX_PASSIVE_EXTENDED_METADATA_BYTES without poisoning the dispatch queue', async () => {
    const ipc = { send: vi.fn() }
    const marker = 'OVERSIZED_DEALER_GZIP_PAYLOAD'
    const oversizedJson = JSON.stringify({
      cluster: {
        active_device_id: marker,
        player_state: { timestamp: '9999', is_paused: false },
        padding: 'x'.repeat(MAX_PASSIVE_EXTENDED_METADATA_BYTES + 4096)
      }
    })
    const oversizedGz = gzipSync(Buffer.from(oversizedJson, 'utf-8')).toString('base64')
    const oversizedFrame = JSON.stringify({
      type: 'message',
      headers: { 'Content-Encoding': 'gzip' },
      payloads: [oversizedGz]
    })
    const validFollowup = {
      cluster: {
        active_device_id: 'dev-valid',
        player_state: { timestamp: '5000', is_paused: false }
      }
    }
    const validFrame = JSON.stringify({
      type: 'message',
      payloads: [JSON.stringify(validFollowup)]
    })

    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      handleDealerMessageData(oversizedFrame, ipc)
      handleDealerMessageData(validFrame, ipc)

      await vi.waitFor(() => {
        expect(ipc.send).toHaveBeenCalledTimes(1)
      })
      expect(ipc.send).toHaveBeenCalledWith(
        'spotify-player-state',
        validFollowup.cluster.player_state,
        validFollowup.cluster,
        'ws'
      )
      const parsedOversized = parseSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.includes(marker)
      )
      expect(parsedOversized).toHaveLength(0)
    } finally {
      parseSpy.mockRestore()
    }
  })

  it('validates Spotify player location strictly for preload origin gating', () => {
    expect(isSpotifyPlayerLocation('https://open.spotify.com/')).toBe(true)
    expect(isSpotifyPlayerLocation('https://open.spotify.com/collection/tracks')).toBe(true)
    expect(isSpotifyPlayerLocation('https://accounts.spotify.com/en/login')).toBe(false)
    expect(isSpotifyPlayerLocation('https://accounts.google.com/o/oauth2/v2/auth')).toBe(false)
    expect(isSpotifyPlayerLocation('http://open.spotify.com/')).toBe(false)
  })

  it('extracts episode v2 data, negative canvas nulls, lyrics track URIs, and guards right sidebar now_playing_view', () => {
    const ipc = { send: vi.fn() }
    handleSpotifyJsonByPath(
      '/pathfinder/v2/query',
      {
        data: {
          episodes: [{ uri: 'spotify:episode:ep1', name: 'Ep 1' }],
          trackUnion: { uri: 'spotify:track:noCanvas', canvas: null }
        }
      },
      ipc
    )
    expect(ipc.send).toHaveBeenCalledWith('spotify-episode-data-v2', [
      { uri: 'spotify:episode:ep1', name: 'Ep 1' }
    ])
    expect(ipc.send).toHaveBeenCalledWith('spotify-canvas-data', {
      uri: 'spotify:track:noCanvas',
      canvas: null
    })

    expect(extractLyricsTrackUri('/color-lyrics/v2/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(extractLyricsTrackUri('/color-lyrics/v2/track/4cOdK2wGLETKBW3PvgPWqT/image/abc')).toBe(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(extractLyricsTrackUri('/color-lyrics/v2/other/123')).toBeNull()

    const backing = new Map<string, string>([
      ['user123:ui.right_sidebar_content', '"queue"'],
      ['other.key', '"keep"']
    ])
    const fakeStorage = {
      get length() {
        return backing.size
      },
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v)
      }
    } as unknown as Storage
    ensureRightSidebarNowPlayingView(fakeStorage)
    expect(backing.get('user123:ui.right_sidebar_content')).toBe('"now_playing_view"')
    expect(backing.get('other.key')).toBe('"keep"')
  })
})

describe('spotify preload window.fetch and window.WebSocket runtime hooks', () => {
  const originalWindow = (globalThis as Record<string, unknown>).window
  const originalWebSocket = (globalThis as Record<string, unknown>).WebSocket

  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
  })

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window
    } else {
      ;(globalThis as Record<string, unknown>).window = originalWindow
    }
    if (originalWebSocket === undefined) {
      delete (globalThis as Record<string, unknown>).WebSocket
    } else {
      ;(globalThis as Record<string, unknown>).WebSocket = originalWebSocket
    }
  })

  it('intercepts Spotify fetch and regional Dealer WebSocket while ignoring non-Spotify hosts', async () => {
    const fakeResponses: Record<string, unknown> = {
      'https://spclient.wg.spotify.com/connect-state/v1/devices/hobs': {
        player_state: { timestamp: '2000', is_paused: false },
        cluster: { active_device_id: 'dev-1', devices: {} }
      },
      'https://evil.example/connect-state/v1/devices/hobs': {
        player_state: { timestamp: '9999', is_paused: false }
      }
    }

    const nativeLikeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = extractRequestUrl(input) ?? ''
      const body = fakeResponses[url] ?? {}
      return {
        ok: true,
        clone: () => ({
          json: async () => body
        })
      } as unknown as Response
    })
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })

    const createdSockets: FakeWebSocket[] = []
    class FakeWebSocket extends EventTarget {
      url: string
      protocols?: string | string[]
      constructor(url: string | URL, protocols?: string | string[]) {
        super()
        this.url = String(url)
        this.protocols = protocols
        createdSockets.push(this)
      }
    }
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const windowEvents = new EventTarget()
    const mockWindow = {
      location: { href: 'https://open.spotify.com/' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      addEventListener: windowEvents.addEventListener.bind(windowEvents)
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    // 1. Fetch interception
    await mockWindow.fetch('https://spclient.wg.spotify.com/connect-state/v1/devices/hobs')
    await mockWindow.fetch('https://evil.example/connect-state/v1/devices/hobs')
    await Promise.resolve()

    expect(mockIpcSend).toHaveBeenCalledTimes(1)
    expect(mockIpcSend).toHaveBeenCalledWith(
      'spotify-player-state',
      { timestamp: '2000', is_paused: false },
      { active_device_id: 'dev-1', devices: {} },
      'http'
    )

    // 2. WebSocket interception: spotify-logged-in defers until WS 'open' succeeds
    mockIpcSend.mockClear()
    const dealerWs = new mockWindow.WebSocket('wss://gew4-dealer.spotify.com/?access_token=secret')
    const plaintextWs = new mockWindow.WebSocket('ws://dealer.spotify.com/?access_token=secret')
    const evilWs = new mockWindow.WebSocket('wss://dealer.spotify.com.attacker.test/')

    // Constructor alone must NOT mark logged in (a 401/403 WS upgrade never emits 'open')
    expect(mockIpcSend).not.toHaveBeenCalled()
    dealerWs.dispatchEvent(new Event('open'))
    expect(mockIpcSend).toHaveBeenCalledTimes(2)
    expect(mockIpcSend).toHaveBeenNthCalledWith(1, 'spotify-logged-in')
    expect(mockIpcSend).toHaveBeenNthCalledWith(2, 'spotify-dealer-status', {
      event: 'open',
      openCount: 1
    })
    expect(createdSockets[0].protocols).toBeUndefined()

    const frame = JSON.stringify({
      payloads: [
        {
          cluster: {
            active_device_id: 'dev-ws',
            player_state: { timestamp: '3000', is_paused: false }
          }
        }
      ]
    })
    const makeMessageEvent = (data: string) =>
      Object.assign(new Event('message'), { data }) as MessageEvent
    dealerWs.dispatchEvent(makeMessageEvent(frame))
    // Immediate second message (e.g. pong) is throttled for activity telemetry
    dealerWs.dispatchEvent(makeMessageEvent(JSON.stringify({ type: 'pong' })))
    plaintextWs.dispatchEvent(makeMessageEvent(frame))
    evilWs.dispatchEvent(makeMessageEvent(frame))

    expect(mockIpcSend).toHaveBeenCalledTimes(4)
    expect(mockIpcSend).toHaveBeenNthCalledWith(3, 'spotify-dealer-status', {
      event: 'activity',
      openCount: 1
    })
    expect(mockIpcSend).toHaveBeenNthCalledWith(
      4,
      'spotify-player-state',
      { timestamp: '3000', is_paused: false },
      { active_device_id: 'dev-ws', player_state: { timestamp: '3000', is_paused: false } },
      'ws'
    )

    // 3. Overlapping Dealer WS reconnects track openCount accurately and emit close + online
    mockIpcSend.mockClear()
    const dealerWs2 = new mockWindow.WebSocket('wss://guc3-dealer.spotify.com/?access_token=next')
    dealerWs2.dispatchEvent(new Event('open'))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-dealer-status', {
      event: 'open',
      openCount: 2
    })
    dealerWs.dispatchEvent(new Event('close'))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-dealer-status', {
      event: 'close',
      openCount: 1
    })
    dealerWs2.dispatchEvent(new Event('close'))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-dealer-status', {
      event: 'close',
      openCount: 0
    })

    windowEvents.dispatchEvent(new Event('online'))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-network-online')
  })

  it('does not hook fetch, WebSocket, or IndexedDB on OAuth/login origins', async () => {
    const nativeLikeFetch = vi.fn()
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })
    class FakeWebSocket extends EventTarget {}
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const mockWindow = {
      location: { href: 'https://accounts.google.com/o/oauth2/v2/auth' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    expect(mockWindow.fetch).toBe(nativeLikeFetch)
    expect(mockWindow.WebSocket).toBe(FakeWebSocket)
    expect(mockIpcSend).not.toHaveBeenCalled()
  })

  it('taps passive /extended-metadata binary bytes and /color-lyrics/v2 200 and 404 responses', async () => {
    const extBytes = new Uint8Array([1, 2, 3, 4])
    const nativeLikeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = extractRequestUrl(input) ?? ''
      if (url.includes('/extended-metadata/v0/extended-metadata')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(extBytes.byteLength) }),
          clone: () => ({
            arrayBuffer: async () => extBytes.slice().buffer
          })
        } as unknown as Response
      }
      if (url.includes('/color-lyrics/v2/track/abc123')) {
        return {
          ok: true,
          status: 200,
          clone: () => ({
            json: async () => ({ lyrics: { syncType: 'LINE_SYNCED', lines: [] } })
          })
        } as unknown as Response
      }
      if (url.includes('/color-lyrics/v2/track/missing404')) {
        return {
          ok: false,
          status: 404,
          clone: () => ({
            json: async () => ({})
          })
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        clone: () => ({ json: async () => ({}) })
      } as unknown as Response
    })
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })
    class FakeWebSocket extends EventTarget {}
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const mockWindow = {
      location: { href: 'https://open.spotify.com/' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      addEventListener: vi.fn()
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    await mockWindow.fetch('https://spclient.wg.spotify.com/extended-metadata/v0/extended-metadata')
    await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/abc123')
    await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/missing404')
    await Promise.resolve()
    await Promise.resolve()

    expect(mockIpcSend).toHaveBeenCalledWith('spotify-extended-metadata', expect.any(Uint8Array))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-lyrics-data', {
      trackUri: 'spotify:track:abc123',
      status: 200,
      payload: { lyrics: { syncType: 'LINE_SYNCED', lines: [] } }
    })
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-lyrics-data', {
      trackUri: 'spotify:track:missing404',
      status: 404,
      payload: null
    })
  })

  it('enforces 512 KB cap on passive /color-lyrics/v2 responses before cloning and before JSON.parse', async () => {
    expect(MAX_PASSIVE_LYRICS_BYTES).toBe(512 * 1024)

    const oversizedHeaderCloneSpy = vi.fn()
    const exactPrefix = '{"lyrics":{"syncType":"LINE_SYNCED","lines":[{"startTimeMs":"0","words":"'
    const exactSuffix = '"}]}}'
    const exactPadLen = MAX_PASSIVE_LYRICS_BYTES - exactPrefix.length - exactSuffix.length
    const exactBody = `${exactPrefix}${'a'.repeat(exactPadLen)}${exactSuffix}`
    expect(Buffer.byteLength(exactBody, 'utf8')).toBe(MAX_PASSIVE_LYRICS_BYTES)

    const overByOneBody = `${exactPrefix}${'a'.repeat(exactPadLen + 1)}${exactSuffix}`
    expect(Buffer.byteLength(overByOneBody, 'utf8')).toBe(MAX_PASSIVE_LYRICS_BYTES + 1)

    // Multi-byte UTF-8: < 512*1024 UTF-16 chars, > 512*1024 UTF-8 bytes (each 🎵 is 2 UTF-16 code units, 4 UTF-8 bytes)
    const multiByteBody = `${exactPrefix}${'é'.repeat(300_000)}${exactSuffix}`
    expect(multiByteBody.length).toBeLessThan(MAX_PASSIVE_LYRICS_BYTES)
    expect(Buffer.byteLength(multiByteBody, 'utf8')).toBeGreaterThan(MAX_PASSIVE_LYRICS_BYTES)

    let overStreamCancelled = false

    const nativeLikeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = extractRequestUrl(input) ?? ''
      if (url.includes('/track/headerOver')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(MAX_PASSIVE_LYRICS_BYTES + 1) }),
          clone: oversizedHeaderCloneSpy
        } as unknown as Response
      }
      if (url.includes('/track/exact512k')) {
        return new Response(exactBody, {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/track/streamOver')) {
        const chunk = new TextEncoder().encode(overByOneBody)
        let sent = false
        return {
          ok: true,
          status: 200,
          headers: new Headers(), // no content-length header
          clone: () => ({
            body: new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!sent) {
                  sent = true
                  controller.enqueue(chunk)
                } else {
                  controller.close()
                }
              },
              cancel() {
                overStreamCancelled = true
              }
            })
          })
        } as unknown as Response
      }
      if (url.includes('/track/spoofedHeader')) {
        return new Response(overByOneBody, {
          status: 200,
          headers: { 'content-length': '16', 'content-type': 'application/json' }
        })
      }
      if (url.includes('/track/multibyteOver')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          clone: () => ({
            text: async () => multiByteBody
          })
        } as unknown as Response
      }
      return new Response('{}', { status: 200 })
    })
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })
    class FakeWebSocket extends EventTarget {}
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const mockWindow = {
      location: { href: 'https://open.spotify.com/' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      addEventListener: vi.fn()
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    const parseSpy = vi.spyOn(JSON, 'parse')
    try {
      await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/headerOver')
      await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/streamOver')
      await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/spoofedHeader')
      await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/multibyteOver')
      await new Promise((r) => setTimeout(r, 20))

      // Oversized Content-Length rejected BEFORE response.clone()
      expect(oversizedHeaderCloneSpy).not.toHaveBeenCalled()
      // Oversized stream cancelled cleanly
      expect(overStreamCancelled).toBe(true)
      // NONE of the 4 oversized responses invoked JSON.parse on lyrics payload or sent IPC!
      const parsedLyricsCalls = parseSpy.mock.calls.filter(
        ([arg]) => typeof arg === 'string' && arg.includes('LINE_SYNCED')
      )
      expect(parsedLyricsCalls).toHaveLength(0)
      expect(mockIpcSend).not.toHaveBeenCalled()

      // Exact 512 KB response IS accepted and sent over IPC
      await mockWindow.fetch('https://spclient.wg.spotify.com/color-lyrics/v2/track/exact512k')
      await vi.waitFor(() => {
        expect(mockIpcSend).toHaveBeenCalledWith(
          'spotify-lyrics-data',
          expect.objectContaining({
            trackUri: 'spotify:track:exact512k',
            status: 200
          })
        )
      })
    } finally {
      parseSpy.mockRestore()
    }
  })

  it('reports /connect-state/v1 HTTP/network errors and unexpected 200 bodies (ignoring DELETE and AbortError) and forwards Dealer close metadata', async () => {
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' })
    const netErr = new TypeError('Failed to fetch')

    const nativeLikeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = extractRequestUrl(input) ?? ''
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.includes('/connect-state/v1/devices/abort')) {
        throw abortErr
      }
      if (url.includes('/connect-state/v1/devices/netfail')) {
        throw netErr
      }
      if (url.includes('/connect-state/v1/devices/del503') && method === 'DELETE') {
        return new Response('', { status: 503 })
      }
      if (url.includes('/connect-state/v1/devices/auth401')) {
        return new Response('', { status: 401 })
      }
      if (url.includes('/connect-state/v1/cluster/empty200')) {
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/connect-state/v1/cluster/nocontent')) {
        return new Response(null, { status: 204 })
      }
      return new Response('{}', { status: 200 })
    })
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })

    class FakeWebSocket extends EventTarget {
      url: string
      constructor(url: string | URL) {
        super()
        this.url = String(url)
      }
    }
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const mockWindow = {
      location: { href: 'https://open.spotify.com/' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      addEventListener: vi.fn()
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    // 1. DELETE 503 and AbortError must NOT emit spotify-connect-state-error
    await mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/devices/del503', {
      method: 'DELETE'
    })
    await expect(
      mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/devices/abort', {
        method: 'PUT'
      })
    ).rejects.toThrow('Aborted')
    expect(mockIpcSend).not.toHaveBeenCalled()

    // 2. Network rejection emits { status: 0, method: 'PUT' } and still rethrows
    await expect(
      mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/devices/netfail', {
        method: 'PUT'
      })
    ).rejects.toThrow('Failed to fetch')
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-connect-state-error', {
      status: 0,
      method: 'PUT'
    })

    // 3. HTTP 401 emits { status: 401, method: 'PUT' }
    mockIpcSend.mockClear()
    await mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/devices/auth401', {
      method: 'PUT'
    })
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-connect-state-error', {
      status: 401,
      method: 'PUT'
    })

    // 4. Empty 200 {} emits spotify-connect-state-unexpected; 204 does not
    mockIpcSend.mockClear()
    await mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/cluster/nocontent')
    await mockWindow.fetch('https://gew1-spclient.spotify.com/connect-state/v1/cluster/empty200')
    await vi.waitFor(() => {
      expect(mockIpcSend).toHaveBeenCalledWith('spotify-connect-state-unexpected', {
        status: 200,
        method: 'GET'
      })
    })
    expect(mockIpcSend).toHaveBeenCalledTimes(1)

    // 5. Dealer WS close event forwards code & wasClean metadata
    mockIpcSend.mockClear()
    const dealerWs = new mockWindow.WebSocket('wss://gew1-dealer.spotify.com/?access_token=abc')
    dealerWs.dispatchEvent(new Event('open'))
    dealerWs.dispatchEvent(Object.assign(new Event('close'), { code: 1006, wasClean: false }))
    expect(mockIpcSend).toHaveBeenCalledWith('spotify-dealer-status', {
      event: 'close',
      openCount: 0,
      code: 1006,
      wasClean: false
    })
  })

  it('rejects non-null HTMLMediaElement.setMediaKeys attachments while preserving null teardown', async () => {
    const original = vi.fn(async () => undefined)
    const proto: { setMediaKeys?: (mediaKeys: unknown) => Promise<void> } = {
      setMediaKeys: original
    }
    disableProtectedMediaPlayback(proto)

    await expect(proto.setMediaKeys!({})).rejects.toMatchObject({
      name: 'NotSupportedError'
    })
    expect(original).not.toHaveBeenCalled()

    await expect(proto.setMediaKeys!(null)).resolves.toBeUndefined()
    expect(original).toHaveBeenCalledWith(null)
  })

  it('captures authenticated /api/token, /v1/clienttoken, and Dealer WS access_token while ignoring anonymous tokens', async () => {
    const serverDate = 'Tue, 22 Dec 2026 23:00:00 GMT'
    const nativeLikeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = extractRequestUrl(input) ?? ''
      if (url.includes('/api/token?reason=init')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'content-type': 'application/json',
            date: serverDate
          }),
          clone: () => ({
            arrayBuffer: async () =>
              new TextEncoder().encode(
                JSON.stringify({
                  accessToken: 'auth-token-1234567890',
                  accessTokenExpirationTimestampMs: 1_798_000_000_000,
                  isAnonymous: false
                })
              ).buffer
          })
        } as unknown as Response
      }
      if (url.includes('/api/token?reason=anon')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          clone: () => ({
            arrayBuffer: async () =>
              new TextEncoder().encode(
                JSON.stringify({
                  accessToken: 'anon-token-1234567890',
                  accessTokenExpirationTimestampMs: 1_798_000_000_000,
                  isAnonymous: true
                })
              ).buffer
          })
        } as unknown as Response
      }
      if (url === 'https://clienttoken.spotify.com/v1/clienttoken') {
        const body = new TextEncoder().encode(
          JSON.stringify({
            granted_token: { token: 'ctok-1234567890', expires_after_seconds: 3600 }
          })
        )
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'content-type': 'application/json',
            'content-length': String(body.byteLength)
          }),
          clone: () => ({
            arrayBuffer: async () => body.slice().buffer
          })
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        clone: () => ({})
      } as unknown as Response
    })
    Object.defineProperty(nativeLikeFetch, 'toString', {
      value: () => 'function fetch() { [native code] }'
    })

    class FakeWebSocket extends EventTarget {
      url: string
      constructor(url: string | URL) {
        super()
        this.url = String(url)
      }
    }
    Object.defineProperty(FakeWebSocket, 'toString', {
      value: () => 'function WebSocket() { [native code] }'
    })

    const mockWindow = {
      location: { href: 'https://open.spotify.com/' },
      fetch: nativeLikeFetch as unknown as typeof fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
      addEventListener: vi.fn()
    }
    ;(globalThis as Record<string, unknown>).window = mockWindow
    ;(globalThis as Record<string, unknown>).WebSocket = FakeWebSocket

    await import('./index')

    await mockWindow.fetch('https://open.spotify.com/api/token?reason=init')
    await mockWindow.fetch('https://open.spotify.com/api/token?reason=anon')
    await mockWindow.fetch('https://clienttoken.spotify.com/v1/clienttoken', { method: 'POST' })

    await vi.waitFor(() => {
      expect(mockIpcSend).toHaveBeenCalledWith('spotify-session-token', {
        accessToken: 'auth-token-1234567890',
        expiresAtMs: 1_798_000_000_000,
        serverDateMs: Date.parse(serverDate)
      })
      expect(mockIpcSend).toHaveBeenCalledWith(
        'spotify-client-token',
        expect.objectContaining({
          contentType: 'application/json'
        })
      )
    })
    // Anonymous /api/token response must never be forwarded
    expect(mockIpcSend).not.toHaveBeenCalledWith(
      'spotify-session-token',
      expect.objectContaining({ accessToken: 'anon-token-1234567890' })
    )

    // Dealer WS open forwards ?access_token=, while non-dealer WS is ignored
    mockIpcSend.mockClear()
    const dealerWs = new mockWindow.WebSocket(
      'wss://gew1-dealer.spotify.com/?access_token=dealer-token-1234567890'
    )
    dealerWs.dispatchEvent(new Event('open'))
    const otherWs = new mockWindow.WebSocket(
      'wss://evil.example/?access_token=evil-token-1234567890'
    )
    otherWs.dispatchEvent(new Event('open'))

    expect(mockIpcSend).toHaveBeenCalledWith('spotify-dealer-token', 'dealer-token-1234567890')
    expect(mockIpcSend).not.toHaveBeenCalledWith('spotify-dealer-token', 'evil-token-1234567890')
    // spotify-logged-in must be emitted BEFORE spotify-dealer-token so main does not drop the initial token
    const channels = mockIpcSend.mock.calls.map((c) => c[0])
    expect(channels.indexOf('spotify-logged-in')).toBeGreaterThanOrEqual(0)
    expect(channels.indexOf('spotify-logged-in')).toBeLessThan(
      channels.indexOf('spotify-dealer-token')
    )
  })
})
