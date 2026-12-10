import { describe, expect, it, vi } from 'vitest'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalClientError,
  applySpotilocalPatch,
  createSpotilocalClient,
  evaluateCurve,
  fetchSpotilocalHealth,
  fetchSpotilocalState,
  getArtworkUrl,
  getDisplaySubtitle,
  getPlaybackFrame,
  getPositionMs,
  getProgress,
  getSpotifyUrl,
  parseSpotilocalMessage,
  type SpotilocalCurrent,
  type SpotilocalState,
  type SpotilocalWebSocketConstructor,
  type SpotilocalWebSocketLike
} from './index'

type FakeWsListener = (...args: never[]) => void

const makeTrackState = (overrides: Partial<SpotilocalState> = {}): SpotilocalState => ({
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isPlaying: true,
  isShuffling: false,
  repeatMode: 'off',
  positionMs: 10_000,
  durationMs: 100_000,
  playbackSpeed: 1,
  lastUpdatedAt: 1_000_000,
  context: null,
  device: null,
  current: {
    type: 'track',
    uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
    name: 'Never Gonna Give You Up',
    isLocal: false,
    isExplicit: false,
    canvas: 'https://canvaz.scdn.co/test.mp4',
    images: null,
    album: {
      uri: 'spotify:album:1234',
      name: 'Whenever You Need Somebody',
      images: {
        small: 'https://i.scdn.co/image/small',
        medium: 'https://i.scdn.co/image/medium',
        large: 'https://i.scdn.co/image/large'
      }
    },
    artists: [{ uri: 'spotify:artist:5678', name: 'Rick Astley' }]
  },
  transition: null,
  queue: [],
  previous: [],
  ...overrides
})

describe('progress helpers', () => {
  it('interpolates positionMs while playing and respects playbackSpeed', () => {
    const state = makeTrackState({
      positionMs: 10_000,
      durationMs: 100_000,
      playbackSpeed: 1.5,
      lastUpdatedAt: 1_000
    })
    expect(getPositionMs(state, 11_000)).toBe(25_000)
    expect(getProgress(state, 11_000)).toBeCloseTo(0.25)
  })

  it('freezes at positionMs when paused', () => {
    const state = makeTrackState({ isPlaying: false, positionMs: 42_000, lastUpdatedAt: 1_000 })
    expect(getPositionMs(state, 999_999)).toBe(42_000)
    expect(getProgress(state, 999_999)).toBeCloseTo(0.42)
  })

  it('clamps to [0, durationMs] and returns 0 progress when durationMs <= 0', () => {
    const pastEnd = makeTrackState({
      positionMs: 90_000,
      durationMs: 100_000,
      lastUpdatedAt: 1_000
    })
    expect(getPositionMs(pastEnd, 50_000)).toBe(100_000)
    expect(getProgress(pastEnd, 50_000)).toBe(1)

    const zeroDuration = makeTrackState({ durationMs: 0, positionMs: 0 })
    expect(getProgress(zeroDuration, 50_000)).toBe(0)
  })
})

describe('artwork, subtitle, and URL helpers', () => {
  it('prefers track-specific artwork over album artwork and falls back across sizes', () => {
    const state = makeTrackState()
    // Track has images: null -> falls back to album
    expect(getArtworkUrl(state.current, 'large')).toBe('https://i.scdn.co/image/large')
    expect(getArtworkUrl(state.current, 'small')).toBe('https://i.scdn.co/image/small')

    // Track has distinct art -> prefers track art, with size fallback
    const withTrackArt: SpotilocalCurrent = {
      ...(state.current as Extract<SpotilocalCurrent, { type: 'track' }>),
      images: { small: null, medium: 'https://i.scdn.co/image/track-med', large: null }
    }
    expect(getArtworkUrl(withTrackArt, 'large')).toBe('https://i.scdn.co/image/track-med')
    expect(getArtworkUrl(withTrackArt, 'small')).toBe('https://i.scdn.co/image/track-med')
    expect(getArtworkUrl(null, 'large')).toBeNull()
  })

  it('formats subtitles across current variants', () => {
    expect(getDisplaySubtitle(makeTrackState().current)).toBe('Rick Astley')
    expect(
      getDisplaySubtitle({
        type: 'episode',
        uri: 'spotify:episode:abc',
        name: 'Ep 1',
        isExplicit: null,
        images: null,
        show: { uri: 'spotify:show:xyz', name: 'Great Podcast', publisher: 'Pub', images: null }
      })
    ).toBe('Great Podcast')
    expect(getDisplaySubtitle({ type: 'ad', uri: 'spotify:ad:1', name: 'Ad', images: null })).toBe(
      ''
    )
  })

  it('converts Spotify URIs to open.spotify.com URLs and rejects local/ad URIs', () => {
    expect(getSpotifyUrl('spotify:track:4cOdK2wGLETKBW3PvgPWqT')).toBe(
      'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(getSpotifyUrl({ uri: 'spotify:episode:abc123' })).toBe(
      'https://open.spotify.com/episode/abc123'
    )
    expect(getSpotifyUrl('spotify:local:Artist:Album:Track:123')).toBeNull()
    expect(getSpotifyUrl('spotify:ad:12345')).toBeNull()
  })
})

describe('parseSpotilocalMessage', () => {
  it('accepts valid v2 state messages and rejects unversioned v0.1 payloads', () => {
    const v2 = makeTrackState()
    const ok = parseSpotilocalMessage(JSON.stringify({ command: 'state', value: v2 }))
    expect(ok).toEqual({ ok: true, message: { command: 'state', value: v2 } })

    const v1 = parseSpotilocalMessage(
      JSON.stringify({
        command: 'state',
        value: { isPlaying: true, currentTrack: { name: 'Old' } }
      })
    )
    expect(v1.ok).toBe(false)
    if (!v1.ok) {
      expect(v1.reason).toBe('incompatible_version')
    }
  })
})

describe('createSpotilocalClient', () => {
  it('connects with an injected WebSocket, emits states, and surfaces incompatible_version errors', () => {
    const sockets: FakeSocket[] = []

    class FakeSocket implements SpotilocalWebSocketLike {
      readyState = 0
      listeners = new Map<string, FakeWsListener[]>()
      constructor(public url: string) {
        sockets.push(this)
      }
      close() {
        this.readyState = 3
        this.emit('close')
      }
      addEventListener(type: string, listener: FakeWsListener) {
        const list = this.listeners.get(type) ?? []
        list.push(listener)
        this.listeners.set(type, list)
      }
      emit(type: string, arg?: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          ;(fn as (event?: unknown) => void)(arg)
        }
      }
    }

    const states: SpotilocalState[] = []
    const errors: SpotilocalClientError[] = []
    const client = createSpotilocalClient({
      WebSocket: FakeSocket as SpotilocalWebSocketConstructor,
      reconnect: false,
      onState: (s) => states.push(s),
      onError: (e) => errors.push(e)
    })

    client.connect()
    expect(sockets).toHaveLength(1)
    expect(sockets[0].url).toBe(`ws://127.0.0.1:${SPOTILOCAL_DEFAULT_PORT}`)

    sockets[0].emit('open')
    expect(client.getStatus()).toBe('connected')

    const v2 = makeTrackState()
    sockets[0].emit('message', { data: JSON.stringify({ command: 'state', value: v2 }) })
    expect(states).toHaveLength(1)
    expect(client.getState()).toEqual(v2)

    // Old v0.1 message produces incompatible_version error
    sockets[0].emit('message', {
      data: JSON.stringify({ command: 'state', value: { isPlaying: false } })
    })
    expect(errors).toHaveLength(1)
    expect(errors[0].code).toBe('incompatible_version')

    client.disconnect()
    expect(client.getStatus()).toBe('disconnected')
  })
})

describe('HTTP helpers', () => {
  it('fetches /health and /api/state', async () => {
    const v2 = makeTrackState()
    const mockFetch = vi.fn(async (url: string | URL | Request) => {
      const href = String(url)
      if (href.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            ok: true,
            version: '1.0.0',
            schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
            isLoggedIn: true,
            isPlaying: true
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify(v2), { status: 200 })
    })

    const health = await fetchSpotilocalHealth({
      fetch: mockFetch as unknown as typeof globalThis.fetch
    })
    expect(health.schemaVersion).toBe(2)

    const state = await fetchSpotilocalState({
      fetch: mockFetch as unknown as typeof globalThis.fetch
    })
    expect(state.current?.name).toBe('Never Gonna Give You Up')
  })
})

describe('transition, curve, patch, and frame-loop helpers', () => {
  const trackB: SpotilocalCurrent = {
    type: 'track',
    uri: 'spotify:track:trackB',
    name: 'Track B',
    isLocal: false,
    isExplicit: null,
    canvas: 'https://canvaz.scdn.co/trackB.mp4',
    images: null,
    album: { uri: 'spotify:album:b', name: 'Album B', images: null },
    artists: [{ uri: 'spotify:artist:b', name: 'Artist B' }]
  }

  it('evaluates polyline curves including step discontinuities', () => {
    const step = [
      { x: 0, y: 0 },
      { x: 0.4, y: 0 },
      { x: 0.4, y: 1 },
      { x: 1, y: 1 }
    ]
    expect(evaluateCurve(step, 0)).toBe(0)
    expect(evaluateCurve(step, 0.39)).toBe(0)
    expect(evaluateCurve(step, 0.41)).toBe(1)
    expect(evaluateCurve(step, 1)).toBe(1)

    const ramp = [
      { x: 0, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: 1, y: 0.5 }
    ]
    expect(evaluateCurve(ramp, 0.25)).toBeCloseTo(0.25)
    expect(evaluateCurve(ramp, 0.75)).toBeCloseTo(0.5)
    expect(evaluateCurve(null, 0.5)).toBeNull()
  })

  it('computes upcoming countdowns, active transition decks, switchAt, and paused freeze via getPlaybackFrame', () => {
    const base = makeTrackState({
      positionMs: 220_000,
      durationMs: 227_120,
      lastUpdatedAt: 1_000_000
    })
    const upcoming = makeTrackState({
      ...base,
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 227_120,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: base.current!,
        to: {
          type: 'track',
          uri: trackB.uri,
          name: trackB.name,
          isLocal: false,
          isExplicit: null,
          canvas: null,
          images: null,
          album: trackB.album,
          artists: trackB.artists
        },
        curves: null,
        effects: null
      }
    })

    expect(getPlaybackFrame(upcoming, 1_002_000).transition).toBeNull()
    expect(
      upcoming.transition?.status === 'upcoming'
        ? upcoming.transition.startsAtMs - getPositionMs(upcoming, 1_002_000)
        : null
    ).toBe(5_120)

    const active = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 2_000_000,
      positionMs: 21_330,
      durationMs: 280_890,
      playbackSpeed: 0.948,
      current: trackB,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 0,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: base.current!,
        to: trackB,
        fromTiming: { positionMs: 227_120, durationMs: 242_120, playbackSpeed: 1 },
        toTiming: { positionMs: 21_330, durationMs: 280_890, playbackSpeed: 0.948 },
        curves: null,
        effects: null
      }
    })

    // 3s in (progress = 0.2): default switchAt=0 matches state.current (trackB)
    const earlyDefault = getPlaybackFrame(active, 2_003_000)
    expect(earlyDefault.item?.uri).toBe(trackB.uri)
    expect(earlyDefault.positionMs).toBeCloseTo(21_330 + 3_000 * 0.948)
    expect(earlyDefault.transition).not.toBeNull()
    expect(earlyDefault.transition!.elapsedMs).toBe(3_000)
    expect(earlyDefault.transition!.progress).toBeCloseTo(0.2)
    expect(earlyDefault.transition!.handoffProgress).toBeCloseTo(0.5)
    expect(earlyDefault.transition!.fromPositionMs).toBe(230_120)
    expect(earlyDefault.transition!.toPositionMs).toBeCloseTo(21_330 + 3_000 * 0.948)
    expect(earlyDefault.transition!.fromProgress).toBeCloseTo(230_120 / 242_120)

    // With switchAt: 0.5, holds Track A until 50% progress
    const earlyHold = getPlaybackFrame(active, { switchAt: 0.5, now: 2_003_000 })
    expect(earlyHold.item?.uri).toBe(base.current!.uri)
    expect(earlyHold.positionMs).toBe(230_120)
    expect(earlyHold.durationMs).toBe(242_120)
    expect(earlyHold.progress).toBeCloseTo(230_120 / 242_120)
    expect(getPlaybackFrame(active, { switchAt: 0.15, now: 2_003_000 }).item?.uri).toBe(trackB.uri)

    // 7.5s in (progress = 0.5): switches to Track B for switchAt: 0.5, still holds Track A for switchAt: 1
    expect(getPlaybackFrame(active, { switchAt: 0.5, now: 2_007_500 }).item?.uri).toBe(trackB.uri)
    expect(getPlaybackFrame(active, { switchAt: 1, now: 2_007_500 }).item?.uri).toBe(
      base.current!.uri
    )

    // Paused mid-fade freezes progress
    const paused = { ...active, isPlaying: false }
    const pausedFrame = getPlaybackFrame(paused, 2_999_000)
    expect(pausedFrame.transition!.elapsedMs).toBe(0)
    expect(pausedFrame.transition!.progress).toBe(0)
  })

  it('parses and applies shallow WS patch messages while preserving unchanged references', () => {
    const parsed = parseSpotilocalMessage(
      JSON.stringify({ command: 'patch', value: { positionMs: 55_000, playbackSpeed: 0.973 } })
    )
    expect(parsed.ok).toBe(true)

    const initial = makeTrackState({
      queue: [
        {
          type: 'track',
          uri: trackB.uri,
          name: trackB.name,
          isLocal: false,
          isExplicit: null,
          canvas: null,
          images: null,
          album: trackB.album,
          artists: trackB.artists,
          transitionIn: null
        }
      ]
    })
    const merged = applySpotilocalPatch(initial, { positionMs: 55_000, playbackSpeed: 0.973 })
    expect(merged.positionMs).toBe(55_000)
    expect(merged.playbackSpeed).toBe(0.973)
    expect(merged.queue).toBe(initial.queue)
    expect(merged.current).toBe(initial.current)

    // createSpotilocalClient merges patch messages transparently
    const sockets: FakeWS[] = []
    class FakeWS implements SpotilocalWebSocketLike {
      readyState = 1
      listeners = new Map<string, FakeWsListener[]>()
      constructor(public url: string) {
        sockets.push(this)
      }
      close() {
        this.readyState = 3
      }
      addEventListener(type: string, fn: FakeWsListener) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      emit(type: string, arg?: unknown) {
        for (const fn of this.listeners.get(type) ?? []) {
          ;(fn as (event?: unknown) => void)(arg)
        }
      }
    }

    const errors: SpotilocalClientError[] = []
    const client = createSpotilocalClient({
      WebSocket: FakeWS as SpotilocalWebSocketConstructor,
      reconnect: false,
      onError: (e) => errors.push(e)
    })
    client.connect()

    // Patch before initial state produces an error instead of corrupting state
    sockets[0].emit('message', {
      data: JSON.stringify({ command: 'patch', value: { isPlaying: false } })
    })
    expect(errors).toHaveLength(1)
    expect(client.getState()).toBeNull()

    // Initial state followed by patch preserves unchanged array references
    sockets[0].emit('message', { data: JSON.stringify({ command: 'state', value: initial }) })
    const beforePatch = client.getState()
    sockets[0].emit('message', {
      data: JSON.stringify({ command: 'patch', value: { positionMs: 77_000, isPlaying: false } })
    })
    expect(client.getState()?.positionMs).toBe(77_000)
    expect(client.getState()?.isPlaying).toBe(false)
    expect(client.getState()?.queue).toBe(beforePatch?.queue)
    expect(client.getState()?.current).toBe(beforePatch?.current)

    // client.onFrame emits synchronously when a live snapshot is present and stops cleanly
    const frames: number[] = []
    const stop = client.onFrame((frame) => frames.push(frame.positionMs))
    expect(frames).toEqual([77_000])
    stop()
    client.disconnect()
  })

  it('evaluates step discontinuities right-to-left in evaluateCurve', () => {
    const stepUp = [
      { x: 0, y: 0 },
      { x: 0.4, y: 0 },
      { x: 0.4, y: 1 },
      { x: 1, y: 1 }
    ]
    expect(evaluateCurve(stepUp, 0.39)).toBe(0)
    expect(evaluateCurve(stepUp, 0.4)).toBe(1)
    expect(
      evaluateCurve(
        [
          { x: 0, y: 0 },
          { x: 0, y: 1 },
          { x: 1, y: 1 }
        ],
        0
      )
    ).toBe(1)
  })

  it('supports getDisplaySubtitle on SpotilocalQueueItem/HistoryItem episodes and chapters', () => {
    expect(
      getDisplaySubtitle({
        type: 'episode',
        uri: 'spotify:episode:1',
        name: 'Ep',
        isLocal: false,
        isExplicit: null,
        canvas: null,
        images: null,
        album: { uri: 'spotify:show:1', name: 'My Show', images: null },
        artists: []
      })
    ).toBe('My Show')
    expect(
      getDisplaySubtitle({
        type: 'chapter',
        uri: 'spotify:chapter:1',
        name: 'Ch',
        isLocal: false,
        isExplicit: null,
        canvas: null,
        images: null,
        album: { uri: 'spotify:audiobook:1', name: 'My Book', images: null },
        artists: [{ uri: null, name: 'Author' }]
      })
    ).toBe('My Book')
  })

  it('isolates throwing listeners, preserves reconnect backoff, decodes binary frames, and requires fresh snapshot after reconnect', () => {
    vi.useFakeTimers()
    try {
      const sockets: FakeWS[] = []
      class FakeWS implements SpotilocalWebSocketLike {
        readyState = 1
        listeners = new Map<string, FakeWsListener[]>()
        constructor(public url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, fn: FakeWsListener) {
          const list = this.listeners.get(type) ?? []
          list.push(fn)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: unknown) {
          for (const fn of this.listeners.get(type) ?? []) {
            ;(fn as (event?: unknown) => void)(arg)
          }
        }
      }

      const received: number[] = []
      const errors: SpotilocalClientError[] = []
      const client = createSpotilocalClient({
        WebSocket: FakeWS as SpotilocalWebSocketConstructor,
        reconnect: true,
        reconnectMinDelayMs: 500,
        reconnectMaxDelayMs: 2000,
        onStatusChange: () => {
          throw new Error('broken status listener')
        },
        onError: (err) => errors.push(err)
      })
      client.subscribe(() => {
        throw new Error('broken state listener')
      })
      client.subscribe((s) => received.push(s.positionMs))
      client.connect()

      // Binary Uint8Array initial state still reaches second subscriber despite first throwing
      const encoded = new TextEncoder().encode(
        JSON.stringify({ command: 'state', value: makeTrackState({ positionMs: 4200 }) })
      )
      sockets[0].emit('open')
      sockets[0].emit('message', { data: encoded })
      expect(received).toEqual([4200])

      // Socket closes -> throwing onStatusChange must NOT kill reconnect timer
      sockets[0].emit('close')
      vi.advanceTimersByTime(500)
      expect(sockets).toHaveLength(2)

      // Patch arriving on new socket before fresh 'state' snapshot is rejected
      sockets[1].emit('open')
      sockets[1].emit('message', {
        data: JSON.stringify({ command: 'patch', value: { positionMs: 9999 } })
      })
      expect(errors.at(-1)?.code).toBe('invalid_message')
      expect(client.getState()?.positionMs).toBe(4200)

      client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('prevents socket leaks on re-entrant disconnect/connect, sanitizes reconnect delays, and isolates frame loop errors and NaN inputs', () => {
    vi.useFakeTimers()
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    try {
      // 1. Re-entrant disconnect() inside onStatusChange('connecting') must not open a leaked socket
      const sockets: Array<{ closed: boolean; emit: (type: string, arg?: unknown) => void }> = []
      class FakeWS implements SpotilocalWebSocketLike {
        readyState = 1
        closed = false
        listeners = new Map<string, FakeWsListener[]>()
        constructor(public url: string) {
          sockets.push(this)
        }
        close() {
          this.closed = true
          this.readyState = 3
        }
        addEventListener(type: string, fn: FakeWsListener) {
          const list = this.listeners.get(type) ?? []
          list.push(fn)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: unknown) {
          for (const fn of this.listeners.get(type) ?? []) {
            ;(fn as (event?: unknown) => void)(arg)
          }
        }
      }

      const clientA = createSpotilocalClient({
        WebSocket: FakeWS as SpotilocalWebSocketConstructor,
        reconnectMinDelayMs: 0,
        reconnectMaxDelayMs: Number.NaN,
        onStatusChange: (status) => {
          if (status === 'connecting') {
            clientA.disconnect()
          }
        }
      })
      clientA.connect()
      expect(sockets).toHaveLength(0)
      expect(clientA.getStatus()).toBe('disconnected')

      // 2. Re-entrant connect() inside onStatusChange('disconnected') must not schedule a duplicate reconnect socket
      let reconnectedOnce = false
      const clientB = createSpotilocalClient({
        WebSocket: FakeWS as SpotilocalWebSocketConstructor,
        reconnect: true,
        reconnectMinDelayMs: 100,
        onStatusChange: (status) => {
          if (status === 'disconnected' && !reconnectedOnce) {
            reconnectedOnce = true
            clientB.connect()
          }
        }
      })
      clientB.connect()
      expect(sockets).toHaveLength(1)
      sockets[0].emit('close')
      expect(sockets).toHaveLength(2)
      vi.advanceTimersByTime(500)
      expect(sockets).toHaveLength(2)
      clientB.disconnect()

      // 3. client.onFrame isolates throwing callbacks, avoids duplicate rAF, and skips rAF when lastUpdatedAt is null
      let nextRafId = 1
      const rafCallbacks = new Map<number, () => void>()
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        const id = nextRafId++
        rafCallbacks.set(id, () => cb(0))
        return id
      }) as typeof requestAnimationFrame
      globalThis.cancelAnimationFrame = ((id: number) => {
        rafCallbacks.delete(id)
      }) as typeof cancelAnimationFrame

      sockets.length = 0
      const clientC = createSpotilocalClient({ WebSocket: FakeWS, reconnect: false })
      let frameCount = 0
      const stopC = clientC.onFrame(() => {
        frameCount += 1
        if (frameCount === 1) {
          throw new Error('transient consumer error')
        }
      })
      clientC.connect()
      sockets[0].emit('open')
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: makeTrackState({ isPlaying: true, lastUpdatedAt: 1000 })
        })
      })
      expect(frameCount).toBe(1)
      expect(rafCallbacks.size).toBe(1)
      const [firstId, firstCb] = [...rafCallbacks.entries()][0]
      rafCallbacks.delete(firstId)
      firstCb()
      expect(frameCount).toBe(2)
      expect(rafCallbacks.size).toBe(1)

      // When lastUpdatedAt is null, progress cannot advance -> must NOT schedule rAF
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'patch',
          value: { lastUpdatedAt: null }
        })
      })
      expect(frameCount).toBe(3)
      expect(rafCallbacks.size).toBe(0)
      stopC()
      stopC()
      clientC.disconnect()

      // 4. evaluateCurve (+Infinity, unsorted points) & NaN transition guards
      expect(
        evaluateCurve(
          [
            { x: 1, y: 0.2 },
            { x: 0, y: 0.8 }
          ],
          0.5
        )
      ).toBeCloseTo(0.5, 4)
      expect(
        evaluateCurve(
          [
            { x: 0, y: 0 },
            { x: 1, y: 1 }
          ],
          Number.POSITIVE_INFINITY
        )
      ).toBe(1)
      const nanDurationFrame = getPlaybackFrame(
        makeTrackState({
          current: makeTrackState().current!,
          transition: {
            status: 'active',
            kind: 'crossfade',
            elapsedMs: 100,
            durationMs: Number.NaN,
            handoffMs: Number.NaN,
            from: makeTrackState().current!,
            to: trackB,
            fromTiming: { positionMs: 0, durationMs: 1000, playbackSpeed: 1 },
            toTiming: { positionMs: 0, durationMs: 1000, playbackSpeed: 1 },
            curves: null,
            effects: null
          }
        }),
        Number.NaN
      )
      expect(nanDurationFrame.transition).toBeNull()
      expect(nanDurationFrame.item?.uri).toBe(makeTrackState().current!.uri)

      const nanHandoffFrame = getPlaybackFrame(
        makeTrackState({
          lastUpdatedAt: 1000,
          transition: {
            status: 'active',
            kind: 'crossfade',
            elapsedMs: 500,
            durationMs: 1000,
            handoffMs: Number.NaN,
            from: makeTrackState().current!,
            to: trackB,
            fromTiming: { positionMs: 0, durationMs: 1000, playbackSpeed: 1 },
            toTiming: { positionMs: 0, durationMs: 1000, playbackSpeed: 1 },
            curves: null,
            effects: null
          }
        }),
        Number.NaN
      )
      expect(nanHandoffFrame.transition).not.toBeNull()
      expect(nanHandoffFrame.transition!.handoffMs).toBe(500)
      expect(nanHandoffFrame.transition!.handoffProgress).toBe(0.5)
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      vi.useRealTimers()
    }
  })

  it('throws SpotilocalClientError(http_error) with status, forwards AbortSignal, brackets IPv6 hosts, and preserves Error.cause', async () => {
    const rootCause = new Error('underlying socket failure')
    const err = new SpotilocalClientError('socket_error', 'Socket failed', rootCause)
    expect(err.cause).toBe(rootCause)

    const seenCalls: Array<{ url: string; signal?: AbortSignal | null }> = []
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenCalls.push({ url: String(input), signal: init?.signal })
      return new Response('Service Unavailable', { status: 503 })
    }) as typeof globalThis.fetch

    const controller = new AbortController()

    await expect(
      fetchSpotilocalHealth({
        host: '::1',
        port: 24872,
        fetch: mockFetch,
        signal: controller.signal
      })
    ).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'http_error',
      status: 503
    })

    await expect(
      fetchSpotilocalState({
        host: '[::1]',
        port: 24872,
        fetch: mockFetch,
        signal: controller.signal
      })
    ).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'http_error',
      status: 503
    })

    expect(seenCalls).toEqual([
      { url: 'http://[::1]:24872/health', signal: controller.signal },
      { url: 'http://[::1]:24872/api/state', signal: controller.signal }
    ])

    // Bare IPv6 host in WebSocket URL is bracketed too
    const urls: string[] = []
    class RecordingSocket implements SpotilocalWebSocketLike {
      readyState = 1
      listeners: Array<[string, unknown]> = []
      constructor(url: string) {
        urls.push(url)
      }
      close() {
        this.readyState = 3
      }
      addEventListener(type: string, listener: unknown) {
        this.listeners.push([type, listener])
      }
    }
    const client = createSpotilocalClient({
      host: '::1',
      port: 24872,
      WebSocket: RecordingSocket
    })
    client.connect()
    expect(urls).toEqual(['ws://[::1]:24872'])
    client.disconnect()
  })

  it('supports configurable switchAt, Node intervalMs polling, and rAF-less single emission in client.onFrame', () => {
    vi.useFakeTimers()
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    // Simulate Node.js (no requestAnimationFrame)
    ;(globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame =
      undefined
    ;(globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = undefined
    try {
      vi.setSystemTime(1_000_000)
      const trackA = makeTrackState().current!
      const sockets: Array<{ emit: (type: string, arg?: unknown) => void }> = []
      class NodeFakeSocket implements SpotilocalWebSocketLike {
        readyState = 1
        private listeners = new Map<string, Array<(arg?: unknown) => void>>()
        constructor(_url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, fn: (arg: never) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(fn as (arg?: unknown) => void)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: unknown) {
          for (const fn of this.listeners.get(type) ?? []) fn(arg)
        }
      }

      const client = createSpotilocalClient({ WebSocket: NodeFakeSocket, reconnect: false })
      const transitionState = makeTrackState({
        isPlaying: true,
        lastUpdatedAt: 1_000_000,
        current: trackB,
        transition: {
          status: 'active',
          kind: 'mix',
          elapsedMs: 0,
          durationMs: 4000,
          handoffMs: 2000,
          from: trackA,
          to: trackB,
          fromTiming: { positionMs: 170_000, durationMs: 180_000, playbackSpeed: 1 },
          toTiming: { positionMs: 0, durationMs: 200_000, playbackSpeed: 1 },
          curves: null,
          effects: null
        }
      })

      // 1. Without intervalMs in Node.js: emits once on state arrival, no continuous loop
      const singleFrames: string[] = []
      const stopSingle = client.onFrame((frame) => {
        singleFrames.push(frame.item?.uri ?? 'none')
      })

      // 2. With intervalMs + switchAt: 0.5 in Node.js: ticks periodically and switches frame.item at 50%
      const intervalItems: Array<{ at: number; uri: string | null }> = []
      const stopInterval = client.onFrame(
        (frame) => {
          intervalItems.push({ at: frame.now - 1_000_000, uri: frame.item?.uri ?? null })
        },
        { intervalMs: 1000, switchAt: 0.5 }
      )

      client.connect()
      sockets[0].emit('open')
      sockets[0].emit('message', {
        data: JSON.stringify({ command: 'state', value: transitionState })
      })

      // Default switchAt: 0 immediately matches state.current (trackB)
      expect(singleFrames).toEqual([trackB.uri])
      // switchAt: 0.5 starts on trackA
      expect(intervalItems[0]).toEqual({ at: 0, uri: trackA.uri })

      vi.advanceTimersByTime(1000)
      expect(singleFrames).toHaveLength(1)
      expect(intervalItems[1]).toEqual({ at: 1000, uri: trackA.uri })

      // At t=2000ms (progress = 0.5), switchAt: 0.5 flips to trackB
      vi.advanceTimersByTime(1000)
      expect(intervalItems[2]).toEqual({ at: 2000, uri: trackB.uri })

      // Pausing stops the interval loop at 0% CPU
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'patch',
          value: { isPlaying: false, lastUpdatedAt: 1_002_500 }
        })
      })
      const countAfterPause = intervalItems.length
      vi.advanceTimersByTime(5000)
      expect(intervalItems.length).toBe(countAfterPause)

      stopSingle()
      stopInterval()
      client.disconnect()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      vi.useRealTimers()
    }
  })

  it('converts legacy user-scoped playlist URIs in getSpotifyUrl', () => {
    expect(getSpotifyUrl('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toBe(
      'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'
    )
    expect(getSpotifyUrl({ uri: 'spotify:user:jane_doe:playlist:AbC123XyZ' })).toBe(
      'https://open.spotify.com/playlist/AbC123XyZ'
    )
    expect(getSpotifyUrl('spotify:user:bad space:playlist:AbC123')).toBeNull()
  })

  it('built dist ESM and CJS bundles export runtime API and process state + patch messages', async () => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    const { createRequire } = await import('node:module')
    const { pathToFileURL } = await import('node:url')

    const distDir = path.resolve(import.meta.dirname, '..', 'dist')
    const esmPath = path.join(distDir, 'index.js')
    const cjsPath = path.join(distDir, 'index.cjs')
    if (!fs.existsSync(esmPath) || !fs.existsSync(cjsPath)) {
      return
    }

    const esm = (await import(pathToFileURL(esmPath).href)) as typeof import('./index')
    const req = createRequire(import.meta.url)
    const cjs = req(cjsPath) as typeof import('./index')

    for (const mod of [esm, cjs]) {
      expect(typeof mod.createSpotilocalClient).toBe('function')
      expect(typeof mod.getPlaybackFrame).toBe('function')
      expect(typeof mod.getPositionMs).toBe('function')
      expect(typeof mod.getProgress).toBe('function')
      expect(typeof mod.evaluateCurve).toBe('function')
      expect(typeof mod.getArtworkUrl).toBe('function')
      expect(typeof mod.getDisplaySubtitle).toBe('function')
      expect(typeof mod.getSpotifyUrl).toBe('function')
      expect(typeof mod.parseSpotilocalMessage).toBe('function')
      expect(typeof mod.applySpotilocalPatch).toBe('function')
      expect(typeof mod.fetchSpotilocalHealth).toBe('function')
      expect(typeof mod.fetchSpotilocalState).toBe('function')
      expect(mod.SPOTILOCAL_SCHEMA_VERSION).toBe(2)

      const sockets: Array<{ emit: (type: string, event?: unknown) => void }> = []
      class BuiltFakeSocket implements SpotilocalWebSocketLike {
        readyState = 1
        private listeners = new Map<string, Array<(event: never) => void>>()
        constructor(_url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, listener: (event: never) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(listener)
          this.listeners.set(type, list)
        }
        emit(type: string, event?: unknown) {
          for (const listener of this.listeners.get(type) ?? []) {
            ;(listener as (e?: unknown) => void)(event)
          }
        }
      }
      const received: SpotilocalState[] = []
      const client = mod.createSpotilocalClient({
        WebSocket: BuiltFakeSocket,
        onState: (s) => received.push(s)
      })
      client.connect()
      sockets[0].emit('open')
      sockets[0].emit('message', {
        data: JSON.stringify({ command: 'state', value: makeTrackState({ isPlaying: true }) })
      })
      sockets[0].emit('message', {
        data: JSON.stringify({ command: 'patch', value: { isPlaying: false } })
      })
      expect(received).toHaveLength(2)
      expect(received[0].isPlaying).toBe(true)
      expect(received[1].isPlaying).toBe(false)
      expect(client.getFrame()?.isPlaying).toBe(false)
      expect(typeof client.onFrame).toBe('function')
      client.disconnect()
    }
  })

  it('builds minimal, truthful playback frames with getPlaybackFrame for normal, upcoming, active, completed, and null states', () => {
    expect(getPlaybackFrame(null)).toBeNull()
    expect(getPlaybackFrame(undefined)).toBeNull()

    const trackA = makeTrackState().current!

    // Normal track playback (no transition)
    const normalState = makeTrackState({
      isPlaying: true,
      positionMs: 25_000,
      durationMs: 100_000,
      lastUpdatedAt: 1_000
    })
    const normalFrame = getPlaybackFrame(normalState, 26_000)
    expect(normalFrame.isPlaying).toBe(true)
    expect(normalFrame.item?.uri).toBe(trackA.uri)
    expect(normalFrame.durationMs).toBe(100_000)
    expect(normalFrame.positionMs).toBe(50_000)
    expect(normalFrame.progress).toBeCloseTo(0.5, 4)
    expect(normalFrame.transition).toBeNull()

    // Upcoming transition still has frame.transition === null
    const upcomingState = makeTrackState({
      ...normalState,
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 90_000,
        durationMs: 10_000,
        handoffMs: 5_000,
        from: trackA,
        to: {
          type: 'track',
          uri: trackB.uri,
          name: trackB.name,
          isLocal: false,
          isExplicit: null,
          canvas: null,
          images: null,
          album: trackB.album,
          artists: trackB.artists
        },
        curves: null,
        effects: null
      }
    })
    const upcomingFrame = getPlaybackFrame(upcomingState, 26_000)
    expect(upcomingFrame.transition).toBeNull()

    // Active transition exposes linear progress, handoff, per-deck progress, curves, and effects
    const rawCurves = {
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
    }
    const rawEffects = {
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
    const activeState = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 10_000,
      positionMs: 0,
      durationMs: 200_000,
      current: trackB,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 0,
        durationMs: 10_000,
        handoffMs: 6_000,
        from: trackA,
        to: trackB,
        fromTiming: { positionMs: 170_000, durationMs: 180_000, playbackSpeed: 1 },
        toTiming: { positionMs: 0, durationMs: 200_000, playbackSpeed: 1 },
        curves: rawCurves,
        effects: rawEffects
      }
    })

    // Default switchAt: 0 matches state.current (Track B) 1:1
    const earlyDefault = getPlaybackFrame(activeState, 12_500)
    expect(earlyDefault.item?.uri).toBe(trackB.uri)
    expect(earlyDefault.positionMs).toBe(2_500)
    expect(earlyDefault.durationMs).toBe(200_000)
    expect(earlyDefault.progress).toBeCloseTo(2_500 / 200_000, 4)
    expect(earlyDefault.transition).not.toBeNull()
    expect(earlyDefault.transition!.kind).toBe('mix')
    expect(earlyDefault.transition!.from.uri).toBe(trackA.uri)
    expect(earlyDefault.transition!.to.uri).toBe(trackB.uri)
    expect(earlyDefault.transition!.elapsedMs).toBe(2_500)
    expect(earlyDefault.transition!.durationMs).toBe(10_000)
    expect(earlyDefault.transition!.handoffMs).toBe(6_000)
    expect(earlyDefault.transition!.handoffProgress).toBeCloseTo(0.6, 4)
    expect(earlyDefault.transition!.progress).toBeCloseTo(0.25, 4)
    expect(earlyDefault.transition!.fromPositionMs).toBe(172_500)
    expect(earlyDefault.transition!.fromProgress).toBeCloseTo(172_500 / 180_000, 4)
    expect(earlyDefault.transition!.toPositionMs).toBe(2_500)
    expect(earlyDefault.transition!.toProgress).toBeCloseTo(2_500 / 200_000, 4)
    expect(earlyDefault.transition!.curves).toBe(rawCurves)
    expect(earlyDefault.transition!.effects).toBe(rawEffects)
    expect(
      evaluateCurve(
        earlyDefault.transition!.effects?.roll?.timeMs?.from,
        earlyDefault.transition!.progress
      )
    ).toBe(5517)
    expect(
      evaluateCurve(earlyDefault.transition!.curves?.volume?.to, earlyDefault.transition!.progress)
    ).toBeCloseTo(0.25, 4)

    // Configurable switchAt: 0.6 holds Track A (and its timing) until 60% progress, then switches to Track B
    const earlyHold = getPlaybackFrame(activeState, { switchAt: 0.6, now: 12_500 })
    expect(earlyHold.item?.uri).toBe(trackA.uri)
    expect(earlyHold.positionMs).toBe(172_500)
    expect(earlyHold.durationMs).toBe(180_000)
    expect(earlyHold.progress).toBeCloseTo(172_500 / 180_000, 4)

    const switchedFrame = getPlaybackFrame(activeState, { switchAt: 0.6, now: 16_000 })
    expect(switchedFrame.item?.uri).toBe(trackB.uri)
    expect(switchedFrame.positionMs).toBe(6_000)
    expect(switchedFrame.durationMs).toBe(200_000)
    expect(switchedFrame.progress).toBeCloseTo(6_000 / 200_000, 4)

    // Non-finite switchAt falls back cleanly to 0
    expect(getPlaybackFrame(activeState, { switchAt: Number.NaN, now: 12_500 }).item?.uri).toBe(
      trackB.uri
    )

    // Once elapsed >= durationMs, frame.transition flips to null and frame.item is trackB even for switchAt: 1
    const finishedFrame = getPlaybackFrame(activeState, { switchAt: 1, now: 20_000 })
    expect(finishedFrame.transition).toBeNull()
    expect(finishedFrame.item?.uri).toBe(trackB.uri)

    // Overflow handoffMs clamps handoffProgress to 1
    const overflowHandoffState = makeTrackState({
      ...activeState,
      transition: {
        ...activeState.transition!,
        handoffMs: 99_999
      }
    })
    expect(getPlaybackFrame(overflowHandoffState, 12_500).transition!.handoffProgress).toBe(1)

    // Invalid durationMs is clamped to 0 safely
    const badDuration = makeTrackState({ durationMs: Number.NaN, positionMs: 500 })
    const badFrame = getPlaybackFrame(badDuration, 1_000_000)
    expect(badFrame.durationMs).toBe(0)
    expect(badFrame.progress).toBe(0)
  })

  it('supports client.onFrame and client.getFrame with clean disconnect pause, reconnect resume, and re-entrant disconnect', () => {
    vi.useFakeTimers()
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    ;(globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame =
      undefined
    ;(globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = undefined
    try {
      vi.setSystemTime(10_000)
      const sockets: FakeSocket[] = []
      class FakeSocket implements SpotilocalWebSocketLike {
        readyState = 1
        listeners = new Map<string, Array<(arg?: unknown) => void>>()
        constructor(public url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, fn: (arg: never) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(fn as (arg?: unknown) => void)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: unknown) {
          for (const fn of this.listeners.get(type) ?? []) fn(arg)
        }
      }

      const client = createSpotilocalClient({
        WebSocket: FakeSocket,
        reconnect: false
      })
      expect(client.getFrame()).toBeNull()

      const renders: string[] = []
      const stop = client.onFrame(
        (frame) => {
          if (frame.transition) {
            renders.push(
              `transition:${frame.transition.from.name}->${frame.transition.to.name}@${frame.transition.progress.toFixed(2)}`
            )
          } else if (frame.item) {
            renders.push(`track:${frame.item.name}@${frame.progress.toFixed(2)}`)
          }
        },
        { intervalMs: 1_000 }
      )

      // Before connect/state, nothing has been emitted
      expect(renders).toEqual([])

      client.connect()
      sockets[0].emit('open')

      // 1. Track A plays -> renders track progress
      const trackA = makeTrackState().current!
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: makeTrackState({
            isPlaying: true,
            positionMs: 10_000,
            durationMs: 100_000,
            lastUpdatedAt: 10_000
          })
        })
      })
      expect(renders).toEqual(['track:Never Gonna Give You Up@0.10'])
      expect(client.getFrame(15_000)?.progress).toBeCloseTo(0.15, 4)

      // 2. Patch switches into an active 4s transition -> renders transition, then finishes into Track B
      vi.setSystemTime(11_000)
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'patch',
          value: {
            lastUpdatedAt: 11_000,
            positionMs: 0,
            durationMs: 200_000,
            current: trackB,
            transition: {
              status: 'active',
              kind: 'crossfade',
              elapsedMs: 0,
              durationMs: 2_000,
              handoffMs: 1_000,
              from: trackA,
              to: trackB,
              fromTiming: { positionMs: 98_000, durationMs: 100_000, playbackSpeed: 1 },
              toTiming: { positionMs: 0, durationMs: 200_000, playbackSpeed: 1 },
              curves: null
            }
          }
        })
      })
      expect(renders.at(-1)).toBe('transition:Never Gonna Give You Up->Track B@0.00')

      vi.advanceTimersByTime(1_000)
      expect(renders.at(-1)).toBe('transition:Never Gonna Give You Up->Track B@0.50')

      // At t = +2000ms (elapsed === durationMs), automatically exits transition into Track B
      vi.advanceTimersByTime(1_000)
      expect(renders.at(-1)).toBe('track:Track B@0.01')

      // 3. disconnect() cancels active interval timer cleanly (zero ticks while disconnected)
      const countBeforeDisconnect = renders.length
      client.disconnect()
      expect(client.getFrame()).toBeNull()
      vi.advanceTimersByTime(10_000)
      expect(renders.length).toBe(countBeforeDisconnect)

      // subscribe() while disconnected waits for fresh live state by default, unless replayStale: true
      const subDefault: number[] = []
      const unsubDefault = client.subscribe((s) => subDefault.push(s.positionMs))
      expect(subDefault).toEqual([])
      unsubDefault()

      const subStale: number[] = []
      const unsubStale = client.subscribe((s) => subStale.push(s.positionMs), { replayStale: true })
      expect(subStale).toEqual([0])
      unsubStale()

      // Registering a new onFrame while disconnected with stale cached state must NOT fire or tick
      const lateRenders: number[] = []
      const stopLate = client.onFrame((f) => lateRenders.push(f.positionMs), { intervalMs: 500 })
      vi.advanceTimersByTime(2_000)
      expect(lateRenders).toEqual([])
      stopLate()

      // 4. Reconnecting does NOT emit stale cached state while connecting, and resumes once fresh state arrives
      client.connect()
      const connectingRenders: number[] = []
      const stopWhileConnecting = client.onFrame((f) => connectingRenders.push(f.positionMs), {
        intervalMs: 500
      })
      vi.advanceTimersByTime(2_000)
      expect(connectingRenders).toEqual([])
      stopWhileConnecting()

      sockets[1].emit('open')
      sockets[1].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: makeTrackState({
            isPlaying: true,
            positionMs: 50_000,
            durationMs: 100_000,
            lastUpdatedAt: Date.now()
          })
        })
      })
      expect(renders.length).toBe(countBeforeDisconnect + 1)

      // 4b. Unexpected socket close cancels active interval timers immediately and clears getFrame()
      const countBeforeSocketDrop = renders.length
      sockets[1].emit('close')
      expect(client.getFrame()).toBeNull()
      vi.advanceTimersByTime(10_000)
      expect(renders.length).toBe(countBeforeSocketDrop)

      // Reconnect again for step 5
      client.connect()
      sockets[2].emit('open')
      sockets[2].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: makeTrackState({
            isPlaying: true,
            positionMs: 60_000,
            durationMs: 100_000,
            lastUpdatedAt: Date.now()
          })
        })
      })

      // 5. Re-entrant disconnect() inside onFrame callback must NOT schedule another timer
      let reentrantTicks = 0
      const stopReentrant = client.onFrame(
        () => {
          reentrantTicks += 1
          client.disconnect()
        },
        { intervalMs: 250 }
      )
      expect(reentrantTicks).toBe(1)
      vi.advanceTimersByTime(2_000)
      expect(reentrantTicks).toBe(1)
      stopReentrant()

      // 6. Calling unsubscribe stops permanently even across future reconnects
      stop()
      const countAfterStop = renders.length
      client.connect()
      sockets[3].emit('open')
      sockets[3].emit('message', {
        data: JSON.stringify({ command: 'state', value: makeTrackState() })
      })
      expect(renders.length).toBe(countAfterStop)
      client.disconnect()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
      vi.useRealTimers()
    }
  })

  it('cancels browser requestAnimationFrame loops in client.onFrame on socket close and reconnects cleanly', () => {
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    let nextRafId = 1
    const pendingRafs = new Map<number, () => void>()
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, () => cb(0))
      return id
    }) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) => {
      pendingRafs.delete(id)
    }) as typeof cancelAnimationFrame

    try {
      const sockets: Array<{ emit: (type: string, arg?: unknown) => void }> = []
      class FakeRafSocket implements SpotilocalWebSocketLike {
        readyState = 1
        private listeners = new Map<string, Array<(arg?: unknown) => void>>()
        constructor(_url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, fn: (arg: never) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(fn as (arg?: unknown) => void)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: unknown) {
          for (const fn of this.listeners.get(type) ?? []) fn(arg)
        }
      }

      const client = createSpotilocalClient({ WebSocket: FakeRafSocket, reconnect: false })
      let frames = 0
      const stop = client.onFrame(() => {
        frames += 1
      })

      client.connect()
      sockets[0].emit('open')
      sockets[0].emit('message', {
        data: JSON.stringify({ command: 'state', value: makeTrackState({ isPlaying: true }) })
      })
      expect(frames).toBe(1)
      expect(pendingRafs.size).toBe(1)

      // Unexpected socket drop cancels the queued rAF immediately
      sockets[0].emit('close')
      expect(pendingRafs.size).toBe(0)

      // Reconnecting does not schedule rAF until fresh snapshot arrives
      client.connect()
      expect(pendingRafs.size).toBe(0)
      sockets[1].emit('open')
      sockets[1].emit('message', {
        data: JSON.stringify({ command: 'state', value: makeTrackState({ isPlaying: true }) })
      })
      expect(frames).toBe(2)
      expect(pendingRafs.size).toBe(1)

      stop()
      expect(pendingRafs.size).toBe(0)
      client.disconnect()
    } finally {
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  })

  it('serializes opt-in query params (transitions, curves, queue, previous) on WebSocket and HTTP /api/state URLs', async () => {
    const openedUrls: string[] = []
    class UrlCaptureSocket {
      readyState = 0
      constructor(url: string) {
        openedUrls.push(url)
      }
      close = vi.fn()
      addEventListener = vi.fn()
    }

    // Default options keep clean URLs with no extra query params
    const defaultClient = createSpotilocalClient({
      WebSocket: UrlCaptureSocket,
      reconnect: false
    })
    defaultClient.connect()
    defaultClient.disconnect()
    expect(openedUrls[0]).toBe('ws://127.0.0.1:24872')

    // Opt-in options append query params cleanly (and clamp numeric limits to 20)
    const fullClient = createSpotilocalClient({
      WebSocket: UrlCaptureSocket,
      reconnect: false,
      curves: true,
      queue: true,
      previous: 50
    })
    fullClient.connect()
    fullClient.disconnect()
    expect(openedUrls[1]).toBe('ws://127.0.0.1:24872/?curves=true&queue=true&previous=20')

    // transitions: false disables curves param and preserves existing custom URL params
    const minimalClient = createSpotilocalClient({
      url: 'ws://127.0.0.1:24872/?patches=false',
      WebSocket: UrlCaptureSocket,
      reconnect: false,
      transitions: false,
      curves: true,
      queue: 3
    })
    minimalClient.connect()
    minimalClient.disconnect()
    expect(openedUrls[2]).toBe('ws://127.0.0.1:24872/?patches=false&transitions=false&queue=3')

    // fetchSpotilocalState forwards opt-in query params to /api/state
    const fetchedUrls: string[] = []
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      fetchedUrls.push(String(input))
      return {
        ok: true,
        status: 200,
        json: async () => makeTrackState()
      } as unknown as Response
    })

    await fetchSpotilocalState({ fetch: fakeFetch })
    await fetchSpotilocalState({
      fetch: fakeFetch,
      curves: true,
      queue: 10,
      previous: true
    })
    await fetchSpotilocalState({
      fetch: fakeFetch,
      queue: 0.5,
      previous: 0.9
    })
    expect(fetchedUrls[0]).toBe('http://127.0.0.1:24872/api/state')
    expect(fetchedUrls[1]).toBe(
      'http://127.0.0.1:24872/api/state?curves=true&queue=10&previous=true'
    )
    expect(fetchedUrls[2]).toBe('http://127.0.0.1:24872/api/state')
  })

  it('wraps invalid JSON and rejects malformed payloads in fetchSpotilocalHealth and fetchSpotilocalState', async () => {
    const badJsonFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <')
      }
    })) as unknown as typeof globalThis.fetch

    await expect(fetchSpotilocalHealth({ fetch: badJsonFetch })).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'invalid_message'
    })
    await expect(fetchSpotilocalState({ fetch: badJsonFetch })).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'invalid_message'
    })

    const badHealthShapeFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: 'alive' })
    })) as unknown as typeof globalThis.fetch

    await expect(fetchSpotilocalHealth({ fetch: badHealthShapeFetch })).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'invalid_message'
    })

    const nonObjectStateFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ['not', 'an', 'object']
    })) as unknown as typeof globalThis.fetch

    await expect(fetchSpotilocalState({ fetch: nonObjectStateFetch })).rejects.toMatchObject({
      name: 'SpotilocalClientError',
      code: 'invalid_message'
    })
  })
})
