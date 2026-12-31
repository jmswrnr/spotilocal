import { describe, expect, it, vi } from 'vitest'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalClientError,
  applySpotilocalMessage,
  applySpotilocalMetaPatch,
  applySpotilocalPatch,
  canLookupSpotifyUri,
  canPlaySpotifyUri,
  canQueueSpotifyUri,
  createBeatTracker,
  createSpotilocalClient,
  decodeSpotilocalMeta,
  downsampleWaveform,
  evaluateCurve,
  fetchSpotilocalHealth,
  fetchSpotilocalState,
  getAlbumMeta,
  getArtistMeta,
  getArtistsMeta,
  getArtworkUrl,
  getBeatStateAt,
  getCanvasMeta,
  getCanvasUrl,
  getCollectionUrl,
  getContextMeta,
  getDisplaySubtitle,
  getLyricLineAt,
  getPlaybackCapabilities,
  getPlaybackFrame,
  getPositionMs,
  getProgress,
  getSpotifyUrl,
  getTrackMeta,
  getWaveformWindow,
  lookupSpotilocal,
  parseSpotilocalMessage,
  parseSpotifyUri,
  sampleVocalsAt,
  sampleWaveformAt,
  sendSpotilocalCommand,
  toSpotifyUri,
  type SpotilocalArtistMeta,
  type SpotilocalCurrent,
  type SpotilocalCurrentPlayable,
  type SpotilocalDevice,
  type SpotilocalLookupResponse,
  type SpotilocalMeta,
  type SpotilocalMetaContainer,
  type SpotilocalPlayableItem,
  type SpotilocalPlaybackCapabilities,
  type SpotilocalPlaybackRestrictions,
  type SpotilocalQueueAddOptions,
  type SpotilocalQueueAddResult,
  type SpotilocalQueueItem,
  type SpotilocalQueuedItem,
  type SpotilocalState,
  type SpotilocalTrack,
  type SpotilocalWaveformPoolMode,
  type SpotilocalWebSocketConstructor,
  type SpotilocalWebSocketLike
} from './index'

type FakeWsListener = (...args: never[]) => void

const makeTrackState = (overrides: Partial<SpotilocalState> = {}): SpotilocalState => ({
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isPlaying: true,
  isTransitionPreview: false,
  shuffleMode: 'off',
  repeatMode: 'off',
  restrictions: {
    disallowSeeking: false,
    disallowTogglingShuffle: false,
    disallowSmartShuffle: false,
    disallowTogglingRepeatContext: false,
    disallowTogglingRepeatTrack: false,
    disallowAddToQueue: false,
    disallowSetQueue: false
  },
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
    durationMs: 100_000,
    uid: 'uid-a',
    source: 'context',
    playbackId: 'pb-a',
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
        durationMs: 600_000,
        uid: 'uid-ep',
        source: 'context',
        playbackId: 'pb-ep',
        isExplicit: null,
        images: null,
        show: { uri: 'spotify:show:xyz', name: 'Great Podcast', publisher: 'Pub', images: null }
      })
    ).toBe('Great Podcast')
    expect(
      getDisplaySubtitle({
        type: 'ad',
        uri: 'spotify:ad:1',
        name: 'Ad',
        uid: null,
        playbackId: 'pb-ad',
        images: null
      })
    ).toBe('')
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
            isPlaying: true,
            capabilities: { extraMetadata: false, passiveLyrics: true }
          }),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify(v2), { status: 200 })
    })

    const health = await fetchSpotilocalHealth({
      fetch: mockFetch as unknown as typeof globalThis.fetch
    })
    expect(health.schemaVersion).toBe(3)

    const state = await fetchSpotilocalState({
      fetch: mockFetch as unknown as typeof globalThis.fetch
    })
    expect(state.current?.name).toBe('Never Gonna Give You Up')
  })
})

describe('transition, curve, patch, and frame-loop helpers', () => {
  const trackB: SpotilocalCurrentPlayable = {
    type: 'track',
    uri: 'spotify:track:trackB',
    name: 'Track B',
    durationMs: 280_890,
    uid: 'uid-b',
    source: 'context',
    playbackId: 'pb-b',
    isLocal: false,
    isExplicit: null,
    canvas: 'https://canvaz.scdn.co/trackB.mp4',
    images: null,
    album: { uri: 'spotify:album:b', name: 'Album B', images: null },
    artists: [{ uri: 'spotify:artist:b', name: 'Artist B' }]
  }
  const queuedTrackB: SpotilocalQueuedItem = {
    type: 'track',
    uri: trackB.uri,
    name: trackB.name,
    durationMs: 280_890,
    uid: 'uid-b',
    source: 'context',
    isLocal: false,
    isExplicit: null,
    canvas: null,
    images: null,
    album: trackB.album,
    artists: trackB.artists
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
        from: base.current as SpotilocalCurrentPlayable,
        to: queuedTrackB,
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
        from: base.current as SpotilocalCurrentPlayable,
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
          ...queuedTrackB,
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
        durationMs: 600_000,
        uid: 'uid-e1',
        source: 'context',
        isExplicit: null,
        images: null,
        show: { uri: 'spotify:show:1', name: 'My Show', publisher: 'Pub', images: null }
      })
    ).toBe('My Show')
    expect(
      getDisplaySubtitle({
        type: 'chapter',
        uri: 'spotify:chapter:1',
        name: 'Ch',
        durationMs: 900_000,
        uid: 'uid-c1',
        source: 'context',
        isExplicit: null,
        images: null,
        audiobook: {
          uri: 'spotify:audiobook:1',
          name: 'My Book',
          authors: [{ uri: null, name: 'Author' }],
          images: null
        }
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
            from: makeTrackState().current as SpotilocalCurrentPlayable,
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
            from: makeTrackState().current as SpotilocalCurrentPlayable,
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
      const trackA = makeTrackState().current as SpotilocalCurrentPlayable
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
      expect(typeof mod.applySpotilocalMessage).toBe('function')
      expect(typeof mod.applySpotilocalPatch).toBe('function')
      expect(typeof mod.fetchSpotilocalHealth).toBe('function')
      expect(typeof mod.fetchSpotilocalState).toBe('function')
      expect(typeof mod.applySpotilocalMetaPatch).toBe('function')
      expect(typeof mod.parseSpotifyUri).toBe('function')
      expect(typeof mod.getCollectionUrl).toBe('function')
      expect(typeof mod.getTrackMeta).toBe('function')
      expect(typeof mod.getAlbumMeta).toBe('function')
      expect(typeof mod.getArtistMeta).toBe('function')
      expect(typeof mod.getContextMeta).toBe('function')
      expect(typeof mod.getCanvasMeta).toBe('function')
      expect(typeof mod.getCanvasUrl).toBe('function')
      expect(typeof mod.sampleWaveformAt).toBe('function')
      expect(typeof mod.getWaveformWindow).toBe('function')
      expect(typeof mod.downsampleWaveform).toBe('function')
      expect(typeof mod.sampleVocalsAt).toBe('function')
      expect(typeof mod.getBeatStateAt).toBe('function')
      expect(typeof mod.createBeatTracker).toBe('function')
      expect(typeof mod.getLyricLineAt).toBe('function')
      expect('DEFAULT_WAVEFORM_COLORS' in mod).toBe(false)
      expect('DEFAULT_WAVEFORM_GAMMA' in mod).toBe(false)
      expect(mod.SPOTILOCAL_SCHEMA_VERSION).toBe(3)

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

    const trackA = makeTrackState().current as SpotilocalCurrentPlayable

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
        to: queuedTrackB,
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
      const trackA = makeTrackState().current as SpotilocalCurrentPlayable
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

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

const float32ToBase64 = (values: number[]): string => {
  const buf = new ArrayBuffer(values.length * 4)
  const view = new DataView(buf)
  values.forEach((v, i) => view.setFloat32(i * 4, v, true))
  return bytesToBase64(new Uint8Array(buf))
}

const uint16ToBase64 = (values: number[]): string => {
  const buf = new ArrayBuffer(values.length * 2)
  const view = new DataView(buf)
  values.forEach((v, i) => view.setUint16(i * 2, v, true))
  return bytesToBase64(new Uint8Array(buf))
}

describe('v3 client features, metadata decoding, and helpers', () => {
  it('auto-decodes Base64 waveform, beats, and vocals in parseSpotilocalMessage and fetchSpotilocalState without mutating inputs', async () => {
    const uri = 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    const wireWaveform = {
      sampleRate: 44100,
      sampleWindowSizeMs: 25,
      sampleCount: 3,
      durationMs: 75,
      peaks: bytesToBase64(new Uint8Array([40, 128, 255])),
      lows: bytesToBase64(new Uint8Array([0, 128, 255])),
      mids: bytesToBase64(new Uint8Array([10, 20, 30])),
      highs: bytesToBase64(new Uint8Array([40, 50, 60]))
    }
    const wireBeats = {
      beatsPerBar: 4,
      count: 4,
      timesMs: float32ToBase64([500, 1000, 1500, 2000]),
      beatInBar: bytesToBase64(new Uint8Array([1, 2, 3, 4])),
      barIndices: uint16ToBase64([0, 0, 0, 0])
    }
    const wireVocals = {
      sampleRate: 44100,
      sampleWindowSizeMs: 100,
      sampleCount: 3,
      durationMs: 300,
      peak: 100,
      activity: bytesToBase64(new Uint8Array([0, 50, 100]))
    }

    const rawState = {
      ...makeTrackState(),
      meta: {
        tracks: {
          [uri]: {
            waveform: wireWaveform,
            beats: wireBeats,
            vocals: wireVocals
          }
        },
        albums: {},
        artists: {},
        contexts: {}
      }
    }

    // parseSpotilocalMessage decodes JSON wire format into native TypedArrays
    const parsed = parseSpotilocalMessage(JSON.stringify({ command: 'state', value: rawState }))
    expect(parsed.ok).toBe(true)
    if (parsed.ok && parsed.message.command === 'state') {
      const tm = parsed.message.value.meta?.tracks[uri]
      expect(tm?.waveform?.peaks).toBeInstanceOf(Uint8Array)
      expect([...(tm?.waveform?.lows ?? [])]).toEqual([0, 128, 255])
      expect(tm?.beats?.timesMs).toBeInstanceOf(Float32Array)
      expect([...(tm?.beats?.timesMs ?? [])]).toEqual([500, 1000, 1500, 2000])
      expect(tm?.beats?.beatInBar).toBeInstanceOf(Uint8Array)
      expect([...(tm?.beats?.beatInBar ?? [])]).toEqual([1, 2, 3, 4])
      expect(tm?.beats?.barIndices).toBeInstanceOf(Uint16Array)
      expect([...(tm?.beats?.barIndices ?? [])]).toEqual([0, 0, 0, 0])
      expect(tm?.vocals?.activity).toBeInstanceOf(Uint8Array)
      expect([...(tm?.vocals?.activity ?? [])]).toEqual([0, 50, 100])
    }

    // fetchSpotilocalState decodes without mutating the JSON object returned by fetch
    const frozenInput = structuredClone(rawState)
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => frozenInput
    })) as unknown as typeof globalThis.fetch
    const fetched = await fetchSpotilocalState({ fetch: mockFetch, meta: ['waveform', 'beats'] })
    expect(fetched.meta?.tracks[uri]?.waveform?.lows).toBeInstanceOf(Uint8Array)
    expect(typeof frozenInput.meta.tracks[uri].waveform.lows).toBe('string')

    // Corrupted base64 in waveform degrades that timeline gracefully to null instead of crashing
    const corrupted = parseSpotilocalMessage(
      JSON.stringify({
        command: 'state',
        value: {
          ...makeTrackState(),
          meta: {
            tracks: {
              [uri]: {
                waveform: {
                  ...wireWaveform,
                  lows: '%%%not-valid-base64%%%'
                }
              }
            },
            albums: {},
            artists: {},
            contexts: {}
          }
        }
      })
    )
    expect(corrupted.ok).toBe(true)
    if (corrupted.ok && corrupted.message.command === 'state') {
      expect(corrupted.message.value.meta?.tracks[uri]?.waveform).toBeNull()
    }
  })

  it('applies lossless metaPatch with remove, null 404 distinction, reference stability, and prototype pollution guards', () => {
    const uriA = 'spotify:track:a'
    const uriB = 'spotify:track:b'
    const genrePop = { id: 'pop', name: 'Pop', weight: 1, uri: null }
    const genreRock = { id: 'rock', name: 'Rock', weight: 1, uri: null }
    const genreSynth = { id: 'synthpop', name: 'Synthpop', weight: 1, uri: null }
    const colorsA = {
      accent: '#112233',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    const initial = makeTrackState({
      meta: {
        tracks: {
          [uriA]: {
            colors: colorsA,
            genres: [genrePop]
          },
          [uriB]: {
            genres: [genreRock]
          }
        },
        albums: {
          'spotify:album:1': {
            releaseType: 'ALBUM',
            releaseDate: '1987-11-16',
            releaseDatePrecision: 'day',
            label: 'RCA',
            upc: '123',
            copyrights: [],
            trackCount: 10,
            discCount: 1,
            totalDurationMs: 2_000_000,
            originalTitle: null,
            versionTitle: null
          }
        },
        artists: {},
        contexts: {}
      }
    })

    // 1. Remove specific field on uriA, remove whole uriB, set null (404) on uriA.lyrics, and inject __proto__
    const pollutedPatch = JSON.parse(
      JSON.stringify({
        positionMs: 12_345,
        metaPatch: {
          tracks: {
            [uriA]: { lyrics: null },
            __proto__: { polluted: true }
          },
          remove: {
            tracks: {
              [uriA]: ['genres'],
              [uriB]: true
            }
          }
        }
      })
    )
    const next = applySpotilocalPatch(initial, pollutedPatch)
    expect(next.positionMs).toBe(12_345)
    expect('metaPatch' in next).toBe(false)
    expect(next.meta?.albums).toBe(initial.meta?.albums)
    expect(next.meta?.artists).toBe(initial.meta?.artists)
    expect(next.meta?.contexts).toBe(initial.meta?.contexts)
    expect(next.meta?.tracks[uriA]).toEqual({
      colors: colorsA,
      lyrics: null
    })
    expect(uriB in (next.meta?.tracks ?? {})).toBe(false)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // 2. Removing all remaining fields deletes the track entry cleanly (no empty {})
    const emptied = applySpotilocalMetaPatch(next.meta, {
      remove: { tracks: { [uriA]: ['colors', 'lyrics'] } }
    })
    expect(uriA in (emptied?.tracks ?? {})).toBe(false)

    // 3. Remove applied BEFORE updates allows replacing a field in the same patch
    const replaced = applySpotilocalMetaPatch(initial.meta, {
      remove: { tracks: { [uriA]: ['genres'] } },
      tracks: { [uriA]: { genres: [genreSynth] } }
    })
    expect(replaced?.tracks[uriA]?.genres).toEqual([genreSynth])

    // 4. Unchanged no-op metaPatch returns exact same meta reference
    const same = applySpotilocalMetaPatch(initial.meta, {})
    expect(same).toBe(initial.meta)
  })

  it('exposes v3 getPlaybackFrame fields: playbackSpeed, isTransitionPreview, and per-deck durations/speeds', () => {
    const trackA = makeTrackState().current as SpotilocalCurrentPlayable
    const trackB: SpotilocalCurrentPlayable = {
      ...trackA,
      uri: 'spotify:track:b',
      name: 'Track B',
      durationMs: 200_000
    }
    const paused = makeTrackState({ isPlaying: false, playbackSpeed: 0, isTransitionPreview: true })
    const pausedFrame = getPlaybackFrame(paused, 1_005_000)
    expect(pausedFrame.playbackSpeed).toBe(0)
    expect(pausedFrame.isTransitionPreview).toBe(true)

    const active = makeTrackState({
      isPlaying: true,
      isTransitionPreview: true,
      playbackSpeed: 0.95,
      positionMs: 10_000,
      durationMs: 200_000,
      lastUpdatedAt: 10_000,
      current: trackB,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 0,
        durationMs: 10_000,
        handoffMs: 5_000,
        from: trackA,
        to: trackB,
        fromTiming: { positionMs: 90_000, durationMs: 100_000, playbackSpeed: 1.05 },
        toTiming: { positionMs: 10_000, durationMs: 200_000, playbackSpeed: 0.95 },
        curves: null,
        effects: null
      }
    })
    const held = getPlaybackFrame(active, { switchAt: 0.5, now: 12_000 })
    expect(held.isTransitionPreview).toBe(true)
    expect(held.playbackSpeed).toBe(1.05)
    expect(held.transition?.fromDurationMs).toBe(100_000)
    expect(held.transition?.toDurationMs).toBe(200_000)
    expect(held.transition?.fromPlaybackSpeed).toBe(1.05)
    expect(held.transition?.toPlaybackSpeed).toBe(0.95)

    const switched = getPlaybackFrame(active, { switchAt: 0.5, now: 16_000 })
    expect(switched.playbackSpeed).toBe(0.95)
  })

  it('handles getArtworkUrl priority for ContextMeta, ArtistMeta, VisualAsset, and Album', () => {
    const contextMeta = {
      type: 'playlist',
      name: 'Mix',
      description: null,
      owner: null,
      contributors: [],
      images: { small: 's', medium: 'm', large: 'l' },
      banner: null,
      colors: null,
      followers: null,
      trackCount: 10,
      format: null,
      isMixed: true
    }
    expect(getArtworkUrl(contextMeta, 'large')).toBe('l')
    expect(
      getArtworkUrl(
        {
          images: {
            small: null,
            medium: 'https://i.scdn.co/wide-m',
            large: 'https://i.scdn.co/wide'
          },
          colors: null
        },
        'large'
      )
    ).toBe('https://i.scdn.co/wide')
    expect(
      getArtworkUrl(
        {
          name: 'Artist',
          description: null,
          images: { small: 'as', medium: 'am', large: 'al' },
          banner: null,
          colors: null,
          followers: 1000,
          monthlyListeners: null,
          isVerified: true,
          aiPersona: null
        },
        'medium'
      )
    ).toBe('am')
  })

  it('parses Spotify URIs and formats shareable vs internal URLs via parseSpotifyUri, getSpotifyUrl, getCollectionUrl', () => {
    expect(parseSpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT')).toEqual({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    })
    expect(parseSpotifyUri('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toEqual({
      type: 'playlist',
      id: '37i9dQZF1DXcBWIGoYBM5M',
      user: 'spotify',
      uri: 'spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'
    })
    expect(parseSpotifyUri('spotify:user:alice:collection')).toEqual({
      type: 'liked_songs',
      id: null,
      user: 'alice',
      uri: 'spotify:user:alice:collection'
    })
    expect(parseSpotifyUri('spotify:user:alice:collection:your-episodes')).toEqual({
      type: 'your_episodes',
      id: null,
      user: 'alice',
      uri: 'spotify:user:alice:collection:your-episodes'
    })
    expect(parseSpotifyUri('spotify:local:Artist:Album:Title:180')).toEqual({
      type: 'local',
      id: null,
      uri: 'spotify:local:Artist:Album:Title:180'
    })
    expect(parseSpotifyUri('spotify:ad:123')).toEqual({
      type: 'ad',
      id: '123',
      uri: 'spotify:ad:123'
    })
    expect(parseSpotifyUri('not-a-uri')).toBeNull()

    expect(getSpotifyUrl('spotify:user:alice:collection')).toBe(
      'https://open.spotify.com/collection/tracks'
    )
    expect(getSpotifyUrl('spotify:user:alice:collection', { shareableOnly: true })).toBeNull()
    expect(getSpotifyUrl('spotify:user:alice:collection:your-episodes')).toBe(
      'https://open.spotify.com/collection/your-episodes'
    )
    expect(
      getSpotifyUrl('spotify:user:alice:collection:your-episodes', { shareableOnly: true })
    ).toBeNull()

    const currentTrack = makeTrackState().current!
    expect(getCollectionUrl(currentTrack)).toBe('https://open.spotify.com/album/1234')
    expect(
      getCollectionUrl({
        type: 'episode',
        uri: 'spotify:episode:ep1',
        name: 'Ep',
        durationMs: 1000,
        uid: null,
        source: 'context',
        playbackId: 'pb',
        isExplicit: null,
        images: null,
        show: { uri: 'spotify:show:sh1', name: 'Show', publisher: null, images: null }
      })
    ).toBe('https://open.spotify.com/show/sh1')
    expect(
      getCollectionUrl({
        type: 'chapter',
        uri: 'spotify:chapter:ch1',
        name: 'Ch',
        durationMs: 1000,
        uid: null,
        source: 'context',
        playbackId: 'pb',
        isExplicit: null,
        images: null,
        audiobook: { uri: 'spotify:audiobook:ab1', name: 'Book', authors: [], images: null }
      })
    ).toBe('https://open.spotify.com/show/ab1')
    expect(
      getCollectionUrl({
        type: 'ad',
        uri: 'spotify:ad:1',
        name: 'Ad',
        uid: null,
        playbackId: 'pb',
        images: null
      })
    ).toBeNull()
  })

  it('resolves metadata lookup helpers including getCanvasMeta and getCanvasUrl fallback', () => {
    const uri = 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    const state = makeTrackState({
      context: {
        type: 'playlist',
        uri: 'spotify:user:alice:playlist:pl1',
        name: 'My Mix',
        isAutoplay: false
      },
      meta: {
        tracks: {
          [uri]: {
            canvas: {
              url: 'https://canvaz.scdn.co/meta.mp4',
              poster: 'https://i.scdn.co/poster',
              type: 'video_looping',
              artist: { uri: 'spotify:artist:5678', name: 'Rick Astley', avatar: null },
              uploadedBy: null
            }
          }
        },
        albums: {
          'spotify:album:1234': {
            releaseType: 'ALBUM',
            releaseDate: '1987-11-16',
            releaseDatePrecision: 'day',
            label: 'RCA',
            upc: '012345678905',
            copyrights: ['1987 RCA'],
            trackCount: 10,
            discCount: 1,
            totalDurationMs: 2_000_000,
            originalTitle: null,
            versionTitle: null
          }
        },
        artists: {
          'spotify:artist:5678': {
            name: 'Rick Astley',
            description: null,
            images: null,
            banner: null,
            colors: null,
            followers: 5_000_000,
            monthlyListeners: 10_000_000,
            isVerified: true,
            aiPersona: null
          }
        },
        contexts: {
          'spotify:playlist:pl1': {
            type: 'playlist',
            name: 'My Mix',
            description: null,
            owner: null,
            contributors: [],
            images: null,
            banner: null,
            colors: null,
            followers: null,
            trackCount: 42,
            format: null,
            isMixed: true
          }
        }
      }
    })

    expect(getTrackMeta(state)?.canvas?.url).toBe('https://canvaz.scdn.co/meta.mp4')
    expect(getAlbumMeta(state)?.upc).toBe('012345678905')
    expect(getArtistMeta(state)?.monthlyListeners).toBe(10_000_000)
    // Context lookup normalizes legacy user-scoped playlist URI to canonical playlist URI!
    expect(getContextMeta(state)?.isMixed).toBe(true)
    expect(getCanvasMeta(state)?.poster).toBe('https://i.scdn.co/poster')
    expect(getCanvasUrl(state)).toBe('https://canvaz.scdn.co/meta.mp4')

    // Fallback to passive track.canvas when meta.tracks[uri].canvas is absent
    const passiveOnly = makeTrackState()
    expect(getCanvasMeta(passiveOnly)).toBeNull()
    expect(getCanvasUrl(passiveOnly)).toBe('https://canvaz.scdn.co/test.mp4')
  })

  it('samples waveforms, vocals, beats, beat tracker, and synced lyrics accurately across edge cases', () => {
    const waveform = {
      sampleRate: 44100,
      sampleWindowSizeMs: 100,
      sampleCount: 3,
      durationMs: 300,
      peaks: new Uint8Array([255, 128, 255]),
      lows: new Uint8Array([0, 128, 255]),
      mids: new Uint8Array([51, 102, 153]),
      highs: new Uint8Array([255, 0, 127])
    }
    expect(sampleWaveformAt(waveform, -10)).toEqual({
      peak: 1,
      low: 0,
      mid: 51 / 255,
      high: 1,
      index: 0
    })
    expect(sampleWaveformAt(waveform, 150)).toEqual({
      peak: 128 / 255,
      low: 128 / 255,
      mid: 102 / 255,
      high: 0,
      index: 1
    })
    expect(sampleWaveformAt(waveform, 9999)).toEqual({
      peak: 1,
      low: 1,
      mid: 153 / 255,
      high: 127 / 255,
      index: 2
    })
    expect(sampleWaveformAt(null, 100)).toBeNull()

    const vocals = {
      sampleRate: 44100,
      sampleWindowSizeMs: 50,
      sampleCount: 3,
      durationMs: 150,
      peak: 125,
      activity: new Uint8Array([0, 50, 125])
    }
    expect(sampleVocalsAt(vocals, 0)).toBe(0)
    expect(sampleVocalsAt(vocals, 75)).toBeCloseTo(0.5)
    expect(sampleVocalsAt(vocals, 9999)).toBe(1) // clamped to 1
    expect(sampleVocalsAt(null, 50)).toBeNull()

    const beats = {
      beatsPerBar: 4,
      count: 5,
      timesMs: new Float32Array([500, 1000, 1500, 2000, 2500]),
      beatInBar: new Uint8Array([1, 2, 3, 4, 1]),
      barIndices: new Uint16Array([0, 0, 0, 0, 1])
    }
    const beatsTrack2 = {
      ...beats,
      timesMs: new Float32Array(beats.timesMs)
    }

    // Lead-in before beat 0 -> null
    expect(getBeatStateAt(beats, 499)).toBeNull()
    expect(getBeatStateAt(beats, 500)).toMatchObject({
      index: 0,
      barIndex: 0,
      beatInBar: 1,
      beatsPerBar: 4,
      isDownbeat: true,
      progress: 0,
      durationMs: 500
    })
    expect(getBeatStateAt(beats, 1250)).toMatchObject({
      index: 1,
      barIndex: 0,
      beatInBar: 2,
      isDownbeat: false,
      progress: 0.5
    })
    // Final beat uses previous interval for smooth progress
    expect(getBeatStateAt(beats, 2750)).toMatchObject({
      index: 4,
      barIndex: 1,
      beatInBar: 1,
      isDownbeat: true,
      progress: 0.5,
      durationMs: 500
    })

    // Beat tracker edge cases
    const tracker = createBeatTracker()
    // 1. Join on lead-in (pos < beat 0) -> no trigger; advancing onto beat 0 DOES trigger!
    expect(tracker.update(beats, 200)).toEqual({
      beat: null,
      triggered: false,
      isDownbeatTriggered: false,
      skippedBeats: 0
    })
    const beat0 = tracker.update(beats, 510)
    expect(beat0.triggered).toBe(true)
    expect(beat0.isDownbeatTriggered).toBe(true)
    expect(beat0.beat?.index).toBe(0)

    // 2. Same beat does not re-trigger
    expect(tracker.update(beats, 700).triggered).toBe(false)

    // 3. Skip across downbeat (beat 1 -> beat 4 crosses downbeat at index 4)
    const beat1 = tracker.update(beats, 1100)
    expect(beat1.triggered).toBe(true)
    expect(beat1.isDownbeatTriggered).toBe(false)
    expect(beat1.beat?.index).toBe(1)

    const skipped = tracker.update(beats, 2600)
    expect(skipped.triggered).toBe(true)
    expect(skipped.isDownbeatTriggered).toBe(true)
    expect(skipped.skippedBeats).toBe(2)
    expect(skipped.beat?.index).toBe(4)

    // 4. Backward seek suppresses triggering
    const rewound = tracker.update(beats, 600)
    expect(rewound.triggered).toBe(false)
    expect(rewound.beat?.index).toBe(0)
    expect(tracker.update(beats, 1100).triggered).toBe(true)

    // 5. Joining mid-song on a new track beats ref suppresses initial trigger
    const midJoin = tracker.update(beatsTrack2, 1600)
    expect(midJoin.triggered).toBe(false)
    expect(midJoin.beat?.index).toBe(2)
    const nextBeat = tracker.update(beatsTrack2, 2100)
    expect(nextBeat.triggered).toBe(true)
    expect(nextBeat.beat?.index).toBe(3)

    // 6. reset() resets baseline
    tracker.reset()
    expect(tracker.update(beatsTrack2, 1600).triggered).toBe(false)

    // Lyrics helper
    const syncedLyrics = {
      syncType: 'line' as const,
      isRtl: false,
      isCapped: false,
      language: 'en',
      provider: 'Musixmatch',
      lines: [
        { startTimeMs: 1000, words: 'Line 1' },
        { startTimeMs: 3000, words: 'Line 2' }
      ]
    }
    expect(getLyricLineAt(syncedLyrics, 999)).toBeNull()
    expect(getLyricLineAt(syncedLyrics, 2000)).toEqual({
      index: 0,
      line: { startTimeMs: 1000, words: 'Line 1' },
      nextLine: { startTimeMs: 3000, words: 'Line 2' },
      progress: 0.5
    })
    expect(getLyricLineAt(syncedLyrics, 5000)).toEqual({
      index: 1,
      line: { startTimeMs: 3000, words: 'Line 2' },
      nextLine: null,
      progress: null
    })
    expect(getLyricLineAt({ ...syncedLyrics, syncType: 'unsynced' }, 2000)).toBeNull()
    expect(getLyricLineAt({ ...syncedLyrics, isCapped: true, lines: [] }, 2000)).toBeNull()
  })

  it('serializes meta and waveformBins options on WS and HTTP URLs and validates /health capabilities', async () => {
    const openedUrls: string[] = []
    class UrlSocket {
      readyState = 0
      constructor(url: string) {
        openedUrls.push(url)
      }
      close = vi.fn()
      addEventListener = vi.fn()
    }

    createSpotilocalClient({
      WebSocket: UrlSocket,
      reconnect: false,
      meta: true,
      waveformBins: 200
    }).connect()
    createSpotilocalClient({
      WebSocket: UrlSocket,
      reconnect: false,
      meta: ['colors', 'waveform', 'lyrics'],
      waveformBins: 99999
    }).connect()
    createSpotilocalClient({
      WebSocket: UrlSocket,
      reconnect: false,
      meta: { colors: 'queue', waveform: 'next', lyrics: true, beats: false },
      waveformBins: 0
    }).connect()

    expect(openedUrls[0]).toBe('ws://127.0.0.1:24872/?meta=all&waveformBins=200')
    expect(openedUrls[1]).toBe(
      'ws://127.0.0.1:24872/?meta=colors%2Cwaveform%2Clyrics&waveformBins=4096'
    )
    // waveformBins < 1 is omitted (not sent as an invalid param)
    expect(openedUrls[2]).toBe(
      'ws://127.0.0.1:24872/?meta=colors%3Aqueue%2Cwaveform%3Anext%2Clyrics'
    )

    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        version: '1.0.0',
        schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
        isLoggedIn: true,
        isPlaying: false,
        capabilities: { extraMetadata: true, passiveLyrics: true }
      })
    })) as unknown as typeof globalThis.fetch

    const health = await fetchSpotilocalHealth({ fetch: mockFetch })
    expect(health.capabilities).toEqual({
      extraMetadata: true,
      passiveLyrics: true,
      playbackControl: false,
      search: false,
      lookup: false
    })
  })

  it('skips undefined fields in meta decoding/patching, resolves passive canvas by string URI, and parses dotted users & multi-segment stations', () => {
    const uri = 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'

    // 1. JS objects with explicit `undefined` fields must NOT become `null` (confirmed 404)
    const parsedMsg = parseSpotilocalMessage({
      command: 'state',
      value: {
        ...makeTrackState(),
        meta: {
          tracks: {
            [uri]: {
              waveform: undefined,
              colors: {
                accent: '#123456',
                minContrast: null,
                highContrast: null,
                higherContrast: null
              }
            }
          },
          albums: {},
          artists: {},
          contexts: {}
        }
      }
    })
    expect(parsedMsg.ok).toBe(true)
    if (parsedMsg.ok && parsedMsg.message.command === 'state') {
      expect('waveform' in parsedMsg.message.value.meta!.tracks[uri]).toBe(false)
      expect(parsedMsg.message.value.meta!.tracks[uri].colors?.accent).toBe('#123456')

      // applySpotilocalMetaPatch ignores undefined field patches without overwriting existing fields
      const patched = applySpotilocalMetaPatch(parsedMsg.message.value.meta, {
        tracks: { [uri]: { colors: undefined } }
      })
      expect(patched).toBe(parsedMsg.message.value.meta)
    }

    // 2. getCanvasUrl(state, uriString) falls back to passive item.canvas when meta.canvas is absent
    const passiveState = makeTrackState({
      current: {
        ...makeTrackState().current!,
        ...(makeTrackState().current?.type === 'track'
          ? { canvas: 'https://canvaz.scdn.co/passive-loop.mp4' }
          : {})
      } as SpotilocalCurrent
    })
    expect(getCanvasUrl(passiveState, uri)).toBe('https://canvaz.scdn.co/passive-loop.mp4')

    // 3. parseSpotifyUri & getSpotifyUrl handle dotted usernames and multi-segment station URIs
    expect(parseSpotifyUri('spotify:user:john.doe')).toEqual({
      type: 'user',
      id: 'john.doe',
      uri: 'spotify:user:john.doe'
    })
    expect(getSpotifyUrl('spotify:user:john.doe')).toBe('https://open.spotify.com/user/john.doe')
    expect(parseSpotifyUri('spotify:station:track:4cOdK2wGLETKBW3PvgPWqT')).toEqual({
      type: 'station',
      id: 'track:4cOdK2wGLETKBW3PvgPWqT',
      uri: 'spotify:station:track:4cOdK2wGLETKBW3PvgPWqT'
    })
    expect(getSpotifyUrl('spotify:station:track:4cOdK2wGLETKBW3PvgPWqT')).toBeNull()
  })

  it('supports applySpotilocalMessage, getWaveformWindow, downsampleWaveform, and fixed Spotify URI/URL rules', () => {
    // 1. applySpotilocalMessage handles 'state' and 'patch' (including null baseline & lossless metaPatch)
    const baseState = makeTrackState({
      positionMs: 1_000,
      meta: {
        tracks: {
          'spotify:track:4cOdK2wGLETKBW3PvgPWqT': {
            audio: {
              bpm: 113,
              key: 'Bb',
              mode: 'minor',
              keyLabel: 'Bb Minor',
              camelot: '3A',
              camelotColor: null
            }
          }
        },
        albums: {},
        artists: {},
        contexts: {}
      }
    })
    expect(
      applySpotilocalMessage(null, { command: 'patch', value: { positionMs: 5_000 } })
    ).toBeNull()
    const initialized = applySpotilocalMessage(null, { command: 'state', value: baseState })
    expect(initialized).toBe(baseState)
    const patched = applySpotilocalMessage(initialized, {
      command: 'patch',
      value: {
        positionMs: 2_500,
        metaPatch: {
          tracks: {
            'spotify:track:4cOdK2wGLETKBW3PvgPWqT': { stats: { playCount: 42 } }
          }
        }
      }
    })
    expect(patched?.positionMs).toBe(2_500)
    expect(patched?.meta?.tracks['spotify:track:4cOdK2wGLETKBW3PvgPWqT']?.audio?.bpm).toBe(113)
    expect(patched?.meta?.tracks['spotify:track:4cOdK2wGLETKBW3PvgPWqT']?.stats?.playCount).toBe(42)
    expect(patched?.meta?.albums).toBe(baseState.meta?.albums)

    // 2. getWaveformWindow extracts zero-copy subarrays across center, start, end, out-of-range, and invalid inputs
    const wf = {
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 10,
      durationMs: 200,
      peaks: new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]),
      lows: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      mids: new Uint8Array([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]),
      highs: new Uint8Array([21, 22, 23, 24, 25, 26, 27, 28, 29, 30])
    }
    const midWin = getWaveformWindow(wf, 100, 80)
    expect(midWin).not.toBeNull()
    expect(midWin?.windowStartMs).toBe(60)
    expect(midWin?.windowEndMs).toBe(140)
    expect(midWin?.startIndex).toBe(3)
    expect(midWin?.endIndex).toBe(7)
    expect(midWin?.sampleCount).toBe(4)
    expect(midWin?.startTimeMs).toBe(60)
    expect(midWin?.sampleWindowSizeMs).toBe(20)
    expect([...(midWin?.peaks ?? [])]).toEqual([40, 50, 60, 70])
    expect([...(midWin?.lows ?? [])]).toEqual([4, 5, 6, 7])
    expect(midWin?.peaks.buffer).toBe(wf.peaks.buffer) // zero-copy subarray

    const startWin = getWaveformWindow(wf, 0, 100)
    expect(startWin?.windowStartMs).toBe(-50)
    expect(startWin?.windowEndMs).toBe(50)
    expect(startWin?.startIndex).toBe(0)
    expect(startWin?.endIndex).toBe(3)
    expect([...(startWin?.peaks ?? [])]).toEqual([10, 20, 30])

    const endWin = getWaveformWindow(wf, 200, 100)
    expect(endWin?.windowStartMs).toBe(150)
    expect(endWin?.windowEndMs).toBe(250)
    expect(endWin?.startIndex).toBe(7)
    expect(endWin?.endIndex).toBe(10)
    expect([...(endWin?.peaks ?? [])]).toEqual([80, 90, 100])

    const outBefore = getWaveformWindow(wf, -200, 40)
    expect(outBefore?.sampleCount).toBe(0)
    expect(outBefore?.peaks.length).toBe(0)
    const outAfter = getWaveformWindow(wf, 500, 40)
    expect(outAfter?.sampleCount).toBe(0)

    expect(getWaveformWindow(null, 100, 80)).toBeNull()
    expect(getWaveformWindow(wf, 100, 0)).toBeNull()
    expect(getWaveformWindow(wf, Number.NaN, 80)).toBeNull()

    // 3. downsampleWaveform max-pools with sampleWindowSizeMs = durationMs / outCount
    const ds5 = downsampleWaveform(wf, 5)
    expect(ds5).not.toBeNull()
    expect(ds5?.sampleCount).toBe(5)
    expect(ds5?.durationMs).toBe(200)
    expect(ds5?.sampleWindowSizeMs).toBe(40)
    expect([...(ds5?.peaks ?? [])]).toEqual([20, 40, 60, 80, 100])
    expect([...(ds5?.lows ?? [])]).toEqual([2, 4, 6, 8, 10])
    expect([...(ds5?.mids ?? [])]).toEqual([12, 14, 16, 18, 20])
    expect([...(ds5?.highs ?? [])]).toEqual([22, 24, 26, 28, 30])
    expect(sampleWaveformAt(ds5, 45)?.peak).toBeCloseTo(40 / 255)

    // Non-divisible bins (10 -> 3) and single bin (10 -> 1)
    const ds3 = downsampleWaveform(wf, 3)
    expect(ds3?.sampleCount).toBe(3)
    expect(ds3?.sampleWindowSizeMs).toBeCloseTo(200 / 3)
    expect([...(ds3?.peaks ?? [])]).toEqual([30, 60, 100])

    const ds1 = downsampleWaveform(wf, 1)
    expect(ds1?.sampleCount).toBe(1)
    expect(ds1?.sampleWindowSizeMs).toBe(200)
    expect([...(ds1?.peaks ?? [])]).toEqual([100])

    // bins >= sampleCount returns original reference; invalid inputs return null
    expect(downsampleWaveform(wf, 10)).toBe(wf)
    expect(downsampleWaveform(wf, 50)).toBe(wf)
    expect(downsampleWaveform(null, 5)).toBeNull()
    expect(downsampleWaveform(wf, 0)).toBeNull()
    expect(downsampleWaveform(wf, Number.NaN)).toBeNull()

    // 4. getSpotifyUrl & parseSpotifyUri fixes:
    //    chapter -> /episode/, audiobook -> /show/, genre, search, local_files, user regex & %XX handling
    expect(getSpotifyUrl('spotify:chapter:ch42')).toBe('https://open.spotify.com/episode/ch42')
    expect(getSpotifyUrl('spotify:chapter:ch42', { shareableOnly: true })).toBe(
      'https://open.spotify.com/episode/ch42'
    )
    expect(getSpotifyUrl('spotify:audiobook:ab42')).toBe('https://open.spotify.com/show/ab42')
    expect(getSpotifyUrl('spotify:audiobook:ab42', { shareableOnly: true })).toBe(
      'https://open.spotify.com/show/ab42'
    )
    expect(getSpotifyUrl('spotify:genre:0JQ5DAqbMKFEC4WFtoNRpw')).toBe(
      'https://open.spotify.com/genre/0JQ5DAqbMKFEC4WFtoNRpw'
    )
    expect(getSpotifyUrl('spotify:genre:hip-hop', { shareableOnly: true })).toBe(
      'https://open.spotify.com/genre/hip-hop'
    )

    // Non-shareable routes: search & local_files
    expect(parseSpotifyUri('spotify:search:daft punk')).toEqual({
      type: 'search',
      id: 'daft punk',
      uri: 'spotify:search:daft punk'
    })
    expect(getSpotifyUrl('spotify:search:daft punk')).toBe(
      'https://open.spotify.com/search/daft%20punk'
    )
    expect(getSpotifyUrl('spotify:search:daft%20punk')).toBe(
      'https://open.spotify.com/search/daft%20punk'
    )
    expect(getSpotifyUrl('spotify:search:daft punk', { shareableOnly: true })).toBeNull()
    expect(parseSpotifyUri('spotify:search:')).toBeNull()

    expect(getSpotifyUrl('spotify:local-files')).toBe(
      'https://open.spotify.com/collection/local-files'
    )
    expect(getSpotifyUrl('spotify:user:alice:local')).toBe(
      'https://open.spotify.com/collection/local-files'
    )
    expect(getSpotifyUrl('spotify:local-files', { shareableOnly: true })).toBeNull()
    expect(getSpotifyUrl('spotify:user:alice:local', { shareableOnly: true })).toBeNull()

    // Tightened USER_PROFILE_URI_RE and non-double-encoding of %XX
    expect(getSpotifyUrl('spotify:user:alice%20bob')).toBe(
      'https://open.spotify.com/user/alice%20bob'
    )
    expect(getSpotifyUrl('spotify:user:alice+bob_~1.2-3')).toBe(
      'https://open.spotify.com/user/alice%2Bbob_~1.2-3'
    )
    expect(getSpotifyUrl('spotify:user:100%+fun')).toBe(
      'https://open.spotify.com/user/100%25%2Bfun'
    )
    expect(parseSpotifyUri('spotify:user:alice?foo=bar')).toBeNull()
    expect(parseSpotifyUri('spotify:user:alice#hash')).toBeNull()
    expect(parseSpotifyUri('spotify:user:alice/evil')).toBeNull()
    expect(parseSpotifyUri('spotify:user:..')).toBeNull()
    expect(parseSpotifyUri('spotify:user:%2e%2e')).toBeNull()
    expect(parseSpotifyUri('spotify:user:%2E')).toBeNull()
    expect(parseSpotifyUri('spotify:user:.%2e')).toBeNull()
    expect(getSpotifyUrl('spotify:user:%2e%2e')).toBeNull()
    expect(getSpotifyUrl('spotify:user:alice?foo=bar')).toBeNull()
    expect(getSpotifyUrl('spotify:search:..')).toBeNull()
    expect(getSpotifyUrl('spotify:search:%2e%2e')).toBeNull()
    expect(getSpotifyUrl('spotify:search:\uD800')).toBeNull()
    expect(getSpotifyUrl('spotify:constructor:123')).toBeNull()

    // 5. Robustness edge cases: unknown command in applySpotilocalMessage, NaN counts, mismatched arrays, durationMs === 0
    expect(
      applySpotilocalMessage(baseState, {
        command: 'unknown',
        value: { isPlaying: false }
      } as unknown as Parameters<typeof applySpotilocalMessage>[1])
    ).toBe(baseState)

    expect(downsampleWaveform({ ...wf, sampleCount: Number.NaN }, 5)).toBeNull()
    expect(getWaveformWindow({ ...wf, sampleCount: Number.NaN }, 100, 80)).toBeNull()
    expect(sampleWaveformAt({ ...wf, sampleCount: Number.NaN }, 100)).toBeNull()
    expect(
      sampleVocalsAt(
        {
          sampleRate: 22050,
          sampleWindowSizeMs: 20,
          sampleCount: Number.NaN,
          durationMs: 200,
          peak: 100,
          activity: new Uint8Array([50, 100])
        },
        10
      )
    ).toBeNull()
    expect(
      getBeatStateAt(
        {
          beatsPerBar: 4,
          count: Number.NaN,
          timesMs: new Float32Array([0, 500]),
          beatInBar: new Uint8Array([1, 2]),
          barIndices: new Uint16Array([0, 0])
        },
        100
      )
    ).toBeNull()

    // durationMs === 0 with valid sampleWindowSizeMs falls back cleanly; durationMs === 0 & sampleWindowSizeMs === 0 returns null
    const zeroDurDs = downsampleWaveform({ ...wf, durationMs: 0 }, 5)
    expect(zeroDurDs?.durationMs).toBe(200)
    expect(zeroDurDs?.sampleWindowSizeMs).toBe(40)
    expect(downsampleWaveform({ ...wf, durationMs: 0, sampleWindowSizeMs: 0 }, 5)).toBeNull()
    expect(
      downsampleWaveform({ ...wf, durationMs: 0, sampleWindowSizeMs: Number.NaN }, 5)
    ).toBeNull()

    // Mismatched TypedArray length (peaks shorter than sampleCount) clamps safely in both getWaveformWindow & downsampleWaveform
    const mismatchedWf = { ...wf, durationMs: 0, peaks: new Uint8Array([10, 20, 30, 40, 50, 60]) }
    const mismatchedWin = getWaveformWindow(mismatchedWf, 100, 120)
    expect(mismatchedWin?.endIndex).toBe(6)
    expect([...(mismatchedWin?.peaks ?? [])]).toEqual([30, 40, 50, 60])
    const mismatchedTrimmed = downsampleWaveform(mismatchedWf, 8)
    expect(mismatchedTrimmed?.sampleCount).toBe(6)
    expect(mismatchedTrimmed?.durationMs).toBe(120)
    expect(mismatchedTrimmed?.lows.length).toBe(6)
    const mismatchedPooled = downsampleWaveform(mismatchedWf, 3)
    expect(mismatchedPooled?.sampleCount).toBe(3)
    expect(mismatchedPooled?.durationMs).toBe(120)
    expect(mismatchedPooled?.sampleWindowSizeMs).toBe(40)
    expect([...(mismatchedPooled?.peaks ?? [])]).toEqual([20, 40, 60])
  })

  it('supports max, mean, and rms pooling modes in downsampleWaveform across exact, non-divisible, and boundary inputs', () => {
    const wf = {
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 4,
      durationMs: 80,
      // Bin 0: samples [0, 1]; Bin 1: samples [2, 3]
      // Sample 0: low-heavy (200, 0, 0 -> peak 200)
      // Sample 1: high-heavy (0, 0, 200 -> peak 200)
      // Sample 2: quiet (0, 60, 0 -> peak 60)
      // Sample 3: full-scale (255, 255, 255 -> peak 255)
      peaks: new Uint8Array([200, 200, 60, 255]),
      lows: new Uint8Array([200, 0, 0, 255]),
      mids: new Uint8Array([0, 0, 60, 255]),
      highs: new Uint8Array([0, 200, 0, 255])
    }

    const modes: SpotilocalWaveformPoolMode[] = ['max', 'mean', 'rms']
    expect(modes).toHaveLength(3)

    // Default and explicit 'max' match identically
    const dsDefault = downsampleWaveform(wf, 2)!
    const dsMax = downsampleWaveform(wf, 2, 'max')!
    expect(dsMax.sampleWindowSizeMs).toBe(40)
    expect([...dsMax.peaks]).toEqual([200, 255])
    expect([...dsMax.lows]).toEqual([200, 255])
    expect([...dsMax.mids]).toEqual([0, 255])
    expect([...dsMax.highs]).toEqual([200, 255])
    expect([...dsDefault.peaks]).toEqual([...dsMax.peaks])
    expect([...dsDefault.lows]).toEqual([...dsMax.lows])

    // 'mean' preserves band energy ratios instead of saturating both bands to 200
    const dsMean = downsampleWaveform(wf, 2, 'mean')!
    expect(dsMean.sampleCount).toBe(2)
    expect(dsMean.sampleWindowSizeMs).toBe(40)
    expect([...dsMean.peaks]).toEqual([200, Math.round((60 + 255) / 2)]) // [200, 158]
    expect([...dsMean.lows]).toEqual([100, Math.round(255 / 2)]) // [100, 128]
    expect([...dsMean.mids]).toEqual([0, Math.round((60 + 255) / 2)]) // [0, 158]
    expect([...dsMean.highs]).toEqual([100, Math.round(255 / 2)]) // [100, 128]

    // 'rms' computes Math.round(Math.sqrt(sum(v^2) / count))
    const dsRms = downsampleWaveform(wf, 2, 'rms')!
    expect(dsRms.sampleCount).toBe(2)
    expect(dsRms.sampleWindowSizeMs).toBe(40)
    expect([...dsRms.peaks]).toEqual([
      200,
      Math.round(Math.sqrt((60 * 60 + 255 * 255) / 2)) // 185
    ])
    expect([...dsRms.lows]).toEqual([
      Math.round(Math.sqrt((200 * 200) / 2)), // 141
      Math.round(Math.sqrt((255 * 255) / 2)) // 180
    ])
    expect([...dsRms.mids]).toEqual([0, Math.round(Math.sqrt((60 * 60 + 255 * 255) / 2))])
    expect([...dsRms.highs]).toEqual([
      Math.round(Math.sqrt((200 * 200) / 2)),
      Math.round(Math.sqrt((255 * 255) / 2))
    ])

    // Boundary values: all-zero and all-255 stay exact in every mode (no 256 overflow)
    const extremes = {
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 4,
      durationMs: 80,
      peaks: new Uint8Array([0, 0, 255, 255]),
      lows: new Uint8Array([0, 0, 255, 255]),
      mids: new Uint8Array([0, 0, 255, 255]),
      highs: new Uint8Array([0, 0, 255, 255])
    }
    for (const mode of modes) {
      const pooled = downsampleWaveform(extremes, 2, mode)!
      expect([...pooled.peaks]).toEqual([0, 255])
      expect([...pooled.lows]).toEqual([0, 255])
    }

    // Non-divisible bin count (5 -> 2: bin 0 = [0, 1], bin 1 = [2, 3, 4])
    const oddWf = {
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 5,
      durationMs: 100,
      peaks: new Uint8Array([10, 30, 60, 90, 120]),
      lows: new Uint8Array([10, 30, 60, 90, 120]),
      mids: new Uint8Array([0, 0, 0, 0, 0]),
      highs: new Uint8Array([0, 0, 0, 0, 0])
    }
    expect([...downsampleWaveform(oddWf, 2, 'mean')!.peaks]).toEqual([20, 90])
    expect([...downsampleWaveform(oddWf, 2, 'rms')!.peaks]).toEqual([
      Math.round(Math.sqrt((100 + 900) / 2)), // 22
      Math.round(Math.sqrt((3600 + 8100 + 14400) / 3)) // 93
    ])

    // Short track (bins >= sampleCount) returns original reference for all modes, including MAX_SAFE_INTEGER and fractional bins
    expect(downsampleWaveform(wf, 4, 'mean')).toBe(wf)
    expect(downsampleWaveform(wf, 10, 'rms')).toBe(wf)
    expect(downsampleWaveform(wf, 4.9, 'mean')).toBe(wf)
    expect(downsampleWaveform(wf, Number.MAX_SAFE_INTEGER, 'rms')).toBe(wf)

    // Fractional bins < sampleCount floors cleanly to Math.floor(bins)
    const fracMean = downsampleWaveform(wf, 2.9, 'mean')!
    expect(fracMean.sampleCount).toBe(2)
    expect(fracMean.sampleWindowSizeMs).toBe(40)
    expect([...fracMean.peaks]).toEqual([...dsMean.peaks])

    // durationMs === 0 fallback works identically under 'mean' and 'rms'
    const zeroDurMean = downsampleWaveform({ ...wf, durationMs: 0 }, 2, 'mean')!
    expect(zeroDurMean.durationMs).toBe(80)
    expect(zeroDurMean.sampleWindowSizeMs).toBe(40)
    expect([...zeroDurMean.peaks]).toEqual([...dsMean.peaks])
    const zeroDurRms = downsampleWaveform({ ...wf, durationMs: 0 }, 2, 'rms')!
    expect(zeroDurRms.durationMs).toBe(80)
    expect(zeroDurRms.sampleWindowSizeMs).toBe(40)
    expect([...zeroDurRms.peaks]).toEqual([...dsRms.peaks])

    // Short track with invalid sampleWindowSizeMs (<= 0 / NaN) and valid durationMs repairs sampleWindowSizeMs
    const repairedShort = downsampleWaveform({ ...wf, sampleWindowSizeMs: 0 }, 10, 'mean')!
    expect(repairedShort).not.toBe(wf)
    expect(repairedShort.sampleWindowSizeMs).toBe(20)
    expect(repairedShort.durationMs).toBe(80)
    expect(sampleWaveformAt(repairedShort, 0)?.peak).toBeCloseTo(200 / 255)

    // Invariant: peaks[b] >= Math.max(lows[b], mids[b], highs[b]) across every pooling mode
    for (const mode of modes) {
      const pooled = downsampleWaveform(wf, 2, mode)!
      for (let b = 0; b < pooled.sampleCount; b++) {
        expect(pooled.peaks[b]).toBeGreaterThanOrEqual(
          Math.max(pooled.lows[b], pooled.mids[b], pooled.highs[b])
        )
      }
    }

    // Unknown runtime mode falls back safely to 'max'
    const fallback = downsampleWaveform(wf, 2, 'invalid' as unknown as SpotilocalWaveformPoolMode)!
    expect([...fallback.peaks]).toEqual([...dsMax.peaks])
    expect([...fallback.lows]).toEqual([...dsMax.lows])
  })

  it('applies bounded reconnect jitter, resets attempt only on valid state, and recovers wedged sockets via connectTimeoutMs', () => {
    vi.useFakeTimers()
    const randomSpy = vi.spyOn(Math, 'random')
    try {
      const sockets: Array<{
        readyState: number
        closed: boolean
        emit: (type: string, arg?: unknown) => void
      }> = []
      class FakeWS implements SpotilocalWebSocketLike {
        readyState = 0
        closed = false
        private listeners = new Map<string, FakeWsListener[]>()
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
          if (type === 'open') this.readyState = 1
          if (type === 'close') this.readyState = 3
          for (const fn of this.listeners.get(type) ?? []) {
            ;(fn as (event?: unknown) => void)(arg)
          }
        }
      }

      const errors: SpotilocalClientError[] = []
      const statuses: string[] = []
      const client = createSpotilocalClient({
        WebSocket: FakeWS as SpotilocalWebSocketConstructor,
        reconnect: true,
        reconnectMinDelayMs: 500,
        reconnectMaxDelayMs: 2000,
        connectTimeoutMs: 250,
        onError: (e) => errors.push(e),
        onStatusChange: (s) => statuses.push(s)
      })

      // 1. Socket opens WITHOUT emitting 'state' -> 'open' must NOT reset attempt = 0, and
      //    connectTimeoutMs must close the wedged socket and schedule jittered backoff.
      randomSpy.mockReturnValue(0) // minimum equal-jitter bound: 0.5 * baseDelay
      client.connect()
      expect(sockets).toHaveLength(1)
      sockets[0].emit('open')
      expect(client.getStatus()).toBe('connected')

      // Advance past connectTimeoutMs (250ms) without sending 'state'
      vi.advanceTimersByTime(250)
      expect(sockets[0].closed).toBe(true)
      expect(client.getStatus()).toBe('disconnected')
      expect(errors.at(-1)?.code).toBe('socket_error')

      // Attempt 0: baseDelay = 500ms, random = 0 -> fires at 250ms (not before!)
      vi.advanceTimersByTime(249)
      expect(sockets).toHaveLength(1)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(2)

      // 2. Socket #2 stays stuck in CONNECTING (no 'open' or 'close'): connectTimeoutMs triggers
      //    attempt 1 backoff (baseDelay = 1000ms). With random = 0.9999 -> fires at 1000ms.
      randomSpy.mockReturnValue(0.9999)
      vi.advanceTimersByTime(250)
      expect(sockets[1].closed).toBe(true)
      expect(sockets).toHaveLength(2)
      vi.advanceTimersByTime(999)
      expect(sockets).toHaveLength(2)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(3)

      // 3. Socket #3 opens and closes BEFORE 'state' -> attempt still NOT reset (baseDelay = 2000ms)
      sockets[2].emit('open')
      sockets[2].emit('close')
      vi.advanceTimersByTime(1999)
      expect(sockets).toHaveLength(3)
      vi.advanceTimersByTime(1)
      expect(sockets).toHaveLength(4)

      // 4. Socket #4 opens AND receives valid 'state': clears connect timer and resets attempt = 0!
      sockets[3].emit('open')
      sockets[3].emit('message', {
        data: JSON.stringify({ command: 'state', value: makeTrackState() })
      })
      // Advancing well past connectTimeoutMs does NOT close healthy socket #4
      vi.advanceTimersByTime(1000)
      expect(sockets[3].closed).toBe(false)
      expect(client.getStatus()).toBe('connected')

      // Closing after valid 'state' uses attempt = 0 again (baseDelay = 500ms, not 2000ms)
      randomSpy.mockReturnValue(0)
      sockets[3].emit('close')
      vi.advanceTimersByTime(250)
      expect(sockets).toHaveLength(5)

      // 5. disconnect() before connectTimeoutMs clears the connect timer cleanly
      const errCountBeforeDisconnect = errors.length
      client.disconnect()
      vi.advanceTimersByTime(5000)
      expect(sockets).toHaveLength(5)
      expect(errors).toHaveLength(errCountBeforeDisconnect)
    } finally {
      randomSpy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('guards missing fromTiming/toTiming in getPlaybackFrame and validates baseline SpotilocalState fields in parseSpotilocalMessage and fetchSpotilocalState', async () => {
    const base = makeTrackState()
    const trackA = base.current as SpotilocalCurrentPlayable
    const trackB: SpotilocalCurrentPlayable = {
      ...trackA,
      uri: 'spotify:track:missing-timing-b',
      name: 'Track B'
    }

    const partialTransitionState = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 1_000,
      current: trackB,
      transition: {
        status: 'active',
        kind: 'crossfade',
        elapsedMs: 1_000,
        durationMs: 5_000,
        handoffMs: 2_500,
        from: trackA,
        to: trackB,
        fromTiming: undefined as unknown as SpotilocalState['transition'] extends infer T
          ? T extends { fromTiming: infer F }
            ? F
            : never
          : never,
        toTiming: null as unknown as SpotilocalState['transition'] extends infer T
          ? T extends { toTiming: infer F }
            ? F
            : never
          : never,
        curves: null,
        effects: null
      }
    })

    const frame = getPlaybackFrame(partialTransitionState, { switchAt: 0.5, now: 2_000 })
    expect(frame.transition).not.toBeNull()
    expect(frame.transition!.fromPositionMs).toBe(1_000)
    expect(frame.transition!.fromDurationMs).toBe(0)
    expect(frame.transition!.fromProgress).toBe(0)
    expect(frame.transition!.toPositionMs).toBe(1_000)
    expect(frame.transition!.toDurationMs).toBe(0)
    expect(frame.transition!.toProgress).toBe(0)
    expect(frame.positionMs).toBe(1_000)

    const pausedFrame = getPlaybackFrame(
      { ...partialTransitionState, isPlaying: false },
      { switchAt: 0.5, now: 2_000 }
    )
    expect(pausedFrame.transition!.fromPositionMs).toBe(0)
    expect(pausedFrame.transition!.toPositionMs).toBe(0)

    // parseSpotilocalMessage rejects incomplete schemaVersion=3 state payloads
    const incompletePayloads = [
      { schemaVersion: SPOTILOCAL_SCHEMA_VERSION },
      { schemaVersion: SPOTILOCAL_SCHEMA_VERSION, isPlaying: 'yes', queue: [], previous: [] },
      { schemaVersion: SPOTILOCAL_SCHEMA_VERSION, isPlaying: true, queue: 'bad', previous: [] },
      { schemaVersion: SPOTILOCAL_SCHEMA_VERSION, isPlaying: true, queue: [], previous: null }
    ]

    for (const payload of incompletePayloads) {
      const parsed = parseSpotilocalMessage(JSON.stringify({ command: 'state', value: payload }))
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) {
        expect(parsed.reason).toBe('invalid_message')
      }

      const badStateFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => payload
      })) as unknown as typeof globalThis.fetch
      await expect(fetchSpotilocalState({ fetch: badStateFetch })).rejects.toMatchObject({
        name: 'SpotilocalClientError',
        code: 'invalid_message'
      })
    }
  })

  it('guards malformed state/transition/lyrics in getCanvasUrl, getDisplaySubtitle, getLyricLineAt, getPlaybackFrame, and openSocket error re-entrancy', () => {
    // 1. C2-M1: getCanvasUrl, getDisplaySubtitle, and getLyricLineAt on malformed partial inputs
    const malformedState = {
      schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
      isPlaying: true,
      current: null,
      transition: {
        status: 'active',
        kind: 'mix',
        from: null,
        to: undefined
      },
      queue: [
        null,
        { type: 'track', uri: 'spotify:track:q-ok', canvas: 'https://canvaz.scdn.co/q.mp4' }
      ],
      previous: undefined
    } as unknown as SpotilocalState

    expect(getCanvasUrl(malformedState, 'spotify:track:missing')).toBeNull()
    expect(getCanvasUrl(malformedState, 'spotify:track:q-ok')).toBe('https://canvaz.scdn.co/q.mp4')
    expect(
      getCanvasUrl(
        { ...malformedState, queue: null as unknown as SpotilocalState['queue'] },
        'spotify:track:q-ok'
      )
    ).toBeNull()

    expect(
      getDisplaySubtitle({
        type: 'track',
        artists: undefined
      } as unknown as SpotilocalCurrent)
    ).toBe('')
    expect(
      getDisplaySubtitle({
        type: 'track',
        artists: [null, { name: 'Valid Artist' }, undefined]
      } as unknown as SpotilocalCurrent)
    ).toBe('Valid Artist')
    expect(getDisplaySubtitle({ type: 'other' } as unknown as SpotilocalCurrent)).toBe('')

    expect(
      getLyricLineAt(
        {
          syncType: 'line',
          language: 'en',
          isRtl: false,
          provider: null,
          isCapped: false,
          lines: undefined as unknown as []
        },
        1_000
      )
    ).toBeNull()
    expect(
      getLyricLineAt(
        {
          syncType: 'line',
          language: 'en',
          isRtl: false,
          provider: null,
          isCapped: false,
          lines: [
            null as unknown as { startTimeMs: number | null; words: string },
            { startTimeMs: 500, words: 'Line' },
            null as unknown as { startTimeMs: number | null; words: string }
          ]
        },
        1_000
      )
    ).toEqual({
      index: 1,
      line: { startTimeMs: 500, words: 'Line' },
      nextLine: null,
      progress: null
    })

    // 2. C2-M2: getPlaybackFrame normalizes missing current to null and rejects active transitions missing from/to
    const missingCurrentFrame = getPlaybackFrame(
      {
        ...makeTrackState(),
        current: undefined as unknown as SpotilocalCurrent | null,
        transition: {
          status: 'active',
          kind: 'crossfade',
          elapsedMs: 500,
          durationMs: 5_000,
          handoffMs: 2_500,
          from: undefined as unknown as SpotilocalCurrentPlayable,
          to: makeTrackState().current as SpotilocalCurrentPlayable,
          fromTiming: { positionMs: 0, durationMs: 1_000, playbackSpeed: 1 },
          toTiming: { positionMs: 0, durationMs: 1_000, playbackSpeed: 1 },
          curves: null,
          effects: null
        }
      },
      { switchAt: 0.5, now: 1_000_000 }
    )
    expect(missingCurrentFrame.item).toBeNull()
    expect(missingCurrentFrame.transition).toBeNull()

    // 3. C2-M3: openSocket catch block preserves 'connecting' when onError synchronously calls client.connect()
    vi.useFakeTimers()
    try {
      let ctorCount = 0
      const sockets: SpotilocalWebSocketLike[] = []
      class FlakyOnceWS implements SpotilocalWebSocketLike {
        readyState = 0
        constructor() {
          ctorCount += 1
          if (ctorCount === 1) {
            throw new Error('sync WS constructor failure')
          }
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener() {
          // Intentionally unused for connecting-state verification
        }
      }

      const statuses: string[] = []
      const client = createSpotilocalClient({
        WebSocket: FlakyOnceWS as unknown as SpotilocalWebSocketConstructor,
        reconnect: true,
        reconnectMinDelayMs: 100,
        connectTimeoutMs: 0,
        onStatusChange: (s) => statuses.push(s),
        onError: () => {
          if (ctorCount === 1) {
            client.connect()
          }
        }
      })

      client.connect()
      expect(ctorCount).toBe(2)
      expect(sockets).toHaveLength(1)
      expect(client.getStatus()).toBe('connecting')
      expect(statuses).toEqual(['connecting', 'disconnected', 'connecting'])

      // No duplicate reconnect timer should fire and create a 3rd WS attempt
      vi.advanceTimersByTime(1_000)
      expect(ctorCount).toBe(2)

      client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('[S4-L3] sets ws.binaryType = "arraybuffer" and tolerates read-only binaryType', () => {
    const created: Array<{ binaryType?: string }> = []
    class RecordingWS implements SpotilocalWebSocketLike {
      readyState = 0
      binaryType = 'blob'
      constructor() {
        created.push(this)
      }
      close() {
        this.readyState = 3
      }
      addEventListener() {
        // Intentionally unused
      }
    }

    const client = createSpotilocalClient({
      WebSocket: RecordingWS as unknown as SpotilocalWebSocketConstructor,
      reconnect: false,
      connectTimeoutMs: 0
    })
    client.connect()
    expect(created).toHaveLength(1)
    expect(created[0].binaryType).toBe('arraybuffer')
    client.disconnect()

    // Read-only binaryType getter must not fail socket construction
    class ReadOnlyBinaryTypeWS implements SpotilocalWebSocketLike {
      readyState = 0
      get binaryType() {
        return 'blob'
      }
      close() {
        this.readyState = 3
      }
      addEventListener() {
        // Intentionally unused
      }
    }
    const errors: SpotilocalClientError[] = []
    const client2 = createSpotilocalClient({
      WebSocket: ReadOnlyBinaryTypeWS as unknown as SpotilocalWebSocketConstructor,
      reconnect: false,
      connectTimeoutMs: 0,
      onError: (err) => errors.push(err)
    })
    client2.connect()
    expect(client2.getStatus()).toBe('connecting')
    expect(errors).toEqual([])
    client2.disconnect()
  })

  it('[M4] clears connectTimeoutMs on incompatible_version before emitting onError so no timeout reconnect loop occurs', () => {
    vi.useFakeTimers()
    try {
      const makeTrackedWsClass = () => {
        const created: Array<{
          readyState: number
          closed: boolean
          emit: (type: string, arg?: unknown) => void
        }> = []
        class TrackedFakeWS implements SpotilocalWebSocketLike {
          readyState = 0
          closed = false
          private listeners = new Map<string, FakeWsListener[]>()
          constructor(public url: string) {
            created.push(this)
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
            if (type === 'open') this.readyState = 1
            if (type === 'close') this.readyState = 3
            for (const fn of this.listeners.get(type) ?? []) {
              ;(fn as (event?: unknown) => void)(arg)
            }
          }
        }
        return { TrackedFakeWS, created }
      }

      const { TrackedFakeWS, created: sockets } = makeTrackedWsClass()
      const errors: SpotilocalClientError[] = []
      const client = createSpotilocalClient({
        WebSocket: TrackedFakeWS as SpotilocalWebSocketConstructor,
        reconnect: true,
        connectTimeoutMs: 500,
        reconnectMinDelayMs: 200,
        onError: (err) => errors.push(err)
      })

      client.connect()
      expect(sockets).toHaveLength(1)
      sockets[0].emit('open')
      sockets[0].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: { schemaVersion: 2, isPlaying: false, queue: [], previous: [] }
        })
      })

      expect(errors).toHaveLength(1)
      expect(errors[0].code).toBe('incompatible_version')

      // Advancing well past connectTimeoutMs must NOT close socket, emit timeout socket_error, or reconnect
      vi.advanceTimersByTime(5_000)
      expect(sockets[0].closed).toBe(false)
      expect(sockets).toHaveLength(1)
      expect(errors).toHaveLength(1)
      client.disconnect()

      // Re-entrant disconnect() + connect() inside onError keeps the NEW socket's connect timer armed
      const { TrackedFakeWS: ReentrantWS, created: reentrantSockets } = makeTrackedWsClass()
      const reentrantErrors: SpotilocalClientError[] = []
      let retried = false
      const client2 = createSpotilocalClient({
        WebSocket: ReentrantWS as SpotilocalWebSocketConstructor,
        reconnect: false,
        connectTimeoutMs: 500,
        onError: (err) => {
          reentrantErrors.push(err)
          if (err.code === 'incompatible_version' && !retried) {
            retried = true
            client2.disconnect()
            client2.connect()
          }
        }
      })

      client2.connect()
      expect(reentrantSockets).toHaveLength(1)
      reentrantSockets[0].emit('open')
      reentrantSockets[0].emit('message', {
        data: JSON.stringify({
          command: 'state',
          value: { schemaVersion: 2, isPlaying: false, queue: [], previous: [] }
        })
      })
      expect(reentrantSockets).toHaveLength(2)

      // The second socket never receives state -> its own connectTimeoutMs MUST still fire
      vi.advanceTimersByTime(500)
      expect(reentrantSockets[1].closed).toBe(true)
      expect(reentrantErrors.map((e) => e.code)).toEqual(['incompatible_version', 'socket_error'])
      client2.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('converts Spotify share links and URIs cleanly via toSpotifyUri', async () => {
    const { toSpotifyUri } = await import('./helpers.js')

    expect(toSpotifyUri('  spotify:track:4cOdK2wGLETKBW3PvgPWqT  ')).toBe(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(toSpotifyUri({ uri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M' })).toBe(
      'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'
    )
    expect(toSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abcdef')).toBe(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(toSpotifyUri('https://open.spotify.com/intl-pt-BR/album/3m39bSRvyw7FH8twwZPJ6F/')).toBe(
      'spotify:album:3m39bSRvyw7FH8twwZPJ6F'
    )
    expect(
      toSpotifyUri('https://open.spotify.com/embed/episode/1234567890abcDEF?utm_source=oembed')
    ).toBe('spotify:episode:1234567890abcDEF')
    expect(
      toSpotifyUri('https://open.spotify.com/user/spotify/playlist/37i9dQZF1DXcBWIGoYBM5M')
    ).toBe('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')
    expect(toSpotifyUri('https://open.spotify.com/collection/tracks')).toBe(
      'spotify:collection:tracks'
    )
    expect(toSpotifyUri('https://open.spotify.com/collection/your-episodes')).toBe(
      'spotify:collection:your-episodes'
    )

    // Invalid / unsupported inputs
    expect(toSpotifyUri('https://spotify.link/abc123')).toBeNull()
    expect(toSpotifyUri('https://evil.example/track/4cOdK2wGLETKBW3PvgPWqT')).toBeNull()
    expect(toSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT/extra')).toBeNull()
    expect(toSpotifyUri('https://open.spotify.com/user/../playlist/abc')).toBeNull()
    expect(toSpotifyUri('')).toBeNull()
    expect(toSpotifyUri(null)).toBeNull()
  })

  it('supports playback commands, queue methods, search, bidirectional url/baseUrl, and structured errors without connecting WS', async () => {
    const { sendSpotilocalCommand, searchSpotilocal } = await import('./client.js')
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.endsWith('/health')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            ok: true,
            version: '1.0.0',
            schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
            isLoggedIn: true,
            isPlaying: true,
            capabilities: {
              extraMetadata: true,
              passiveLyrics: true,
              playbackControl: true,
              search: true
            }
          })
        } as unknown as Response
      }
      if (url.includes('/api/state')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => makeTrackState()
        } as unknown as Response
      }
      if (url.includes('/api/search')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            query: 'daft punk',
            offset: 0,
            limit: 5,
            total: 1,
            hasMore: false,
            items: []
          })
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true })
      } as unknown as Response
    }) as unknown as typeof globalThis.fetch

    // Derive HTTP baseUrl from ws:// url (stripping query string)
    const wsErrors: SpotilocalClientError[] = []
    const client = createSpotilocalClient({
      url: 'ws://127.0.0.1:25555/?queue=10&curves=true',
      queue: 10,
      curves: true,
      fetch: mockFetch,
      onError: (err) => wsErrors.push(err)
    })

    await client.play(toSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')!, {
      contextUri: toSpotifyUri('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M')!,
      positionMs: 12000
    })
    await client.resume()
    await client.pause()
    await client.togglePlay()
    await client.skipNext()
    await client.skipPrevious({ allowSeeking: false })
    await client.skipTo('uid-3')
    await client.seek(30000)
    await client.setVolume(0.4)
    await client.setShuffle(true)
    await client.setShuffle('smart')
    await client.setRepeat('context')
    const { add, move, remove, clear } = client.queue
    await add({ uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' }, { afterUid: 'q1' })
    await move('q2', { position: 'front' })
    await remove('q2')
    await clear()
    const searchRes = await client.search('daft punk', { limit: 5 })
    expect(searchRes.total).toBe(1)
    const healthRes = await client.fetchHealth()
    expect(healthRes.capabilities.playbackControl).toBe(true)
    await client.fetchState()

    expect(calls[0].url).toBe('http://127.0.0.1:25555/api/command')
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      command: 'play',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      contextUri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
      positionMs: 12000
    })
    expect(JSON.parse(String(calls[9].init?.body))).toEqual({
      command: 'set_shuffle',
      mode: 'on'
    })
    expect(JSON.parse(String(calls[10].init?.body))).toEqual({
      command: 'set_shuffle',
      mode: 'smart'
    })
    expect(JSON.parse(String(calls[12].init?.body))).toEqual({
      command: 'queue_add',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      afterUid: 'q1'
    })
    // fetchState inherits client's queue & curves query options
    const stateCall = calls.find((c) => c.url.includes('/api/state'))
    expect(stateCall?.url).toContain('queue=10')
    expect(stateCall?.url).toContain('curves=true')

    // Reverse derivation: baseUrl derives ws:// URL for connect()
    const openedUrls: string[] = []
    class FakeWs {
      readyState = 0
      constructor(wsUrl: string) {
        openedUrls.push(wsUrl)
      }
      addEventListener() {
        return undefined
      }
      close() {
        this.readyState = 3
      }
    }
    const clientFromBase = createSpotilocalClient({
      baseUrl: 'http://127.0.0.1:26666/',
      queue: 5,
      WebSocket: FakeWs as unknown as SpotilocalWebSocketConstructor,
      reconnect: false
    })
    clientFromBase.connect()
    expect(openedUrls[0]).toBe('ws://127.0.0.1:26666/?queue=5')
    clientFromBase.disconnect()

    // Structured API error parsing + plain-text 404 fallback + onError isolation
    const errFetch = vi.fn(async (input: string | URL | Request) => {
      if (String(input).includes('/api/search')) {
        return {
          ok: false,
          status: 404,
          headers: new Headers(),
          json: async () => {
            throw new SyntaxError('Not JSON')
          }
        } as unknown as Response
      }
      return {
        ok: false,
        status: 429,
        headers: new Headers({ 'retry-after': '5' }),
        json: async () => ({
          ok: false,
          error: {
            code: 'rate_limited',
            message: 'Too fast',
            retryAfterMs: 4200,
            upstreamStatus: 429
          }
        })
      } as unknown as Response
    }) as unknown as typeof globalThis.fetch

    await expect(
      sendSpotilocalCommand({ command: 'pause' }, { fetch: errFetch })
    ).rejects.toMatchObject({
      code: 'http_error',
      status: 429,
      apiCode: 'rate_limited',
      retryAfterMs: 4200,
      upstreamStatus: 429,
      message: 'Too fast'
    })

    // Plain-text 404 from an older Spotilocal server yields http_error (not invalid_message)
    await expect(searchSpotilocal('test', { fetch: errFetch })).rejects.toMatchObject({
      code: 'http_error',
      status: 404,
      apiCode: undefined
    })

    // HTTP errors never emit to WS client.onError
    const errClient = createSpotilocalClient({
      fetch: errFetch,
      onError: (err) => wsErrors.push(err)
    })
    await expect(errClient.pause()).rejects.toBeInstanceOf(SpotilocalClientError)
    expect(wsErrors).toHaveLength(0)
  })

  it('supports opt-in devices query param, SpotilocalConnectDevice parsing/patching, transfer, and optional deviceId commands', async () => {
    const devA = {
      id: 'dev-a',
      name: 'MacBook Pro',
      type: 'computer',
      volume: 0.75,
      supportsVolume: true,
      isActive: true,
      isRestricted: false
    }
    const devB = {
      id: 'dev-b',
      name: 'Living Room Speaker',
      type: 'speaker',
      volume: 0.5,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }

    // 1. parseSpotilocalMessage validates devices array on both state and patch messages
    const validState = makeTrackState({ devices: [devA, devB] })
    const parsedState = parseSpotilocalMessage(
      JSON.stringify({ command: 'state', value: validState })
    )
    expect(parsedState.ok).toBe(true)
    if (parsedState.ok && parsedState.message.command === 'state') {
      expect(parsedState.message.value.devices).toEqual([devA, devB])
    }

    expect(
      parseSpotilocalMessage(
        JSON.stringify({ command: 'state', value: { ...makeTrackState(), devices: 'bad' } })
      ).ok
    ).toBe(false)
    expect(
      parseSpotilocalMessage(
        JSON.stringify({ command: 'patch', value: { devices: { bad: true } } })
      ).ok
    ).toBe(false)

    // 2. applySpotilocalPatch preserves devices reference on unrelated or undefined-devices patches and updates on devices patches
    const afterUnrelated = applySpotilocalPatch(validState, { positionMs: 25_000 })
    expect(afterUnrelated.devices).toBe(validState.devices)
    const afterUndefinedDevices = applySpotilocalPatch(validState, { devices: undefined })
    expect(afterUndefinedDevices.devices).toBe(validState.devices)
    const afterClear = applySpotilocalPatch(validState, { devices: [] })
    expect(afterClear.devices).toEqual([])

    // 3. WS URL & fetchState include ?devices=true when opted in, and fetchState can override devices: false
    const openedUrls: string[] = []
    class RecordingWs {
      readyState = 0
      constructor(wsUrl: string) {
        openedUrls.push(wsUrl)
      }
      addEventListener() {
        return undefined
      }
      close() {
        this.readyState = 3
      }
    }

    const calls: Array<{ url: string; init?: RequestInit }> = []
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({ url, init })
      if (url.includes('/api/state')) {
        return new Response(
          JSON.stringify(
            url.includes('devices=true')
              ? makeTrackState({ devices: [devA, devB] })
              : makeTrackState()
          ),
          { status: 200 }
        )
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof globalThis.fetch

    const client = createSpotilocalClient({
      port: 24901,
      devices: true,
      WebSocket: RecordingWs as unknown as SpotilocalWebSocketConstructor,
      fetch: mockFetch,
      reconnect: false
    })
    client.connect()
    expect(openedUrls[0]).toBe('ws://127.0.0.1:24901/?devices=true')
    client.disconnect()

    const stateWithDevices = await client.fetchState()
    expect(stateWithDevices.devices).toEqual([devA, devB])
    expect(calls[0].url).toBe('http://127.0.0.1:24901/api/state?devices=true')

    const stateWithoutDevices = await client.fetchState({ devices: false })
    expect(stateWithoutDevices.devices).toBeUndefined()
    expect(calls[1].url).toBe('http://127.0.0.1:24901/api/state')

    // Standalone fetchSpotilocalState also forwards devices: true and rejects invalid devices payloads
    const standalone = await fetchSpotilocalState({
      port: 24901,
      devices: true,
      fetch: mockFetch
    })
    expect(standalone.devices).toEqual([devA, devB])

    await expect(
      fetchSpotilocalState({
        fetch: vi.fn(
          async () =>
            new Response(JSON.stringify({ ...makeTrackState(), devices: 'not-an-array' }), {
              status: 200
            })
        ) as unknown as typeof globalThis.fetch
      })
    ).rejects.toMatchObject({ code: 'invalid_message' })

    // 4. transfer() and optional deviceId on play, resume, togglePlay, setVolume
    calls.length = 0
    await client.transfer('dev-b')
    await client.transfer('dev-b', { play: true })
    await client.transfer('dev-b', { play: false })
    await client.play('spotify:track:4cOdK2wGLETKBW3PvgPWqT', {
      contextUri: 'spotify:album:123',
      positionMs: 5000,
      deviceId: 'dev-b'
    })
    await client.resume({ deviceId: 'dev-b' })
    await client.togglePlay({ deviceId: 'dev-b' })
    await client.setVolume(0.35, { deviceId: 'dev-b' })

    expect(calls.map((c) => JSON.parse(String(c.init?.body)))).toEqual([
      { command: 'transfer', deviceId: 'dev-b' },
      { command: 'transfer', deviceId: 'dev-b', play: true },
      { command: 'transfer', deviceId: 'dev-b', play: false },
      {
        command: 'play',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        contextUri: 'spotify:album:123',
        positionMs: 5000,
        deviceId: 'dev-b'
      },
      { command: 'resume', deviceId: 'dev-b' },
      { command: 'toggle_play', deviceId: 'dev-b' },
      { command: 'set_volume', volume: 0.35, deviceId: 'dev-b' }
    ])

    // 5. Low ergonomics: genre URL round-trip, baseUrl query/hash stripping, JS-safe queue.move, conflicting placement forwarding
    expect(toSpotifyUri('https://open.spotify.com/genre/hip-hop_90s?si=abc')).toBe(
      'spotify:genre:hip-hop_90s'
    )
    expect(getSpotifyUrl('spotify:genre:hip-hop_90s')).toBe(
      'https://open.spotify.com/genre/hip-hop_90s'
    )
    expect(toSpotifyUri('https://open.spotify.com/track/not-valid-slug')).toBeNull()

    calls.length = 0
    openedUrls.length = 0
    const dirtyBaseClient = createSpotilocalClient({
      baseUrl: 'http://127.0.0.1:24902/?foo=1#bar',
      queue: 5,
      WebSocket: RecordingWs as unknown as SpotilocalWebSocketConstructor,
      fetch: mockFetch,
      reconnect: false
    })
    dirtyBaseClient.connect()
    expect(openedUrls[0]).toBe('ws://127.0.0.1:24902/?queue=5')
    dirtyBaseClient.disconnect()
    await dirtyBaseClient.pause()
    expect(calls[0].url).toBe('http://127.0.0.1:24902/api/command')
    await sendSpotilocalCommand(
      { command: 'pause' },
      { baseUrl: 'http://127.0.0.1:24902/?x=1#y', fetch: mockFetch }
    )
    expect(calls[1].url).toBe('http://127.0.0.1:24902/api/command')

    // Plain JS omitting moveOptions does not throw TypeError; conflicting placement keys are forwarded for server validation
    calls.length = 0
    await (dirtyBaseClient.queue.move as (uid: string, opts?: unknown) => Promise<void>)('q1')
    await (dirtyBaseClient.queue.add as (uri: string, opts?: unknown) => Promise<void>)(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { position: 'front', beforeUid: 'q1' }
    )
    await (dirtyBaseClient.queue.move as (uid: string, opts?: unknown) => Promise<void>)('q2', {
      position: 'end',
      afterUid: 'q1'
    })
    expect(calls.map((c) => JSON.parse(String(c.init?.body)))).toEqual([
      { command: 'queue_move', uid: 'q1' },
      {
        command: 'queue_add',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        beforeUid: 'q1',
        position: 'front'
      },
      { command: 'queue_move', uid: 'q2', afterUid: 'q1', position: 'end' }
    ])
  })

  it('provides strict URI-only canPlaySpotifyUri/canQueueSpotifyUri, lookupSpotilocal/client.lookup with metadata decoding, widened get*Meta on lookup responses, and overloaded queue.add / sendCommand return types', async () => {
    // 1. Tightened URI parsing & strict URI-only helpers (no silent URL coercion)
    expect(parseSpotifyUri('  SPOTIFY:TRACK:4cOdK2wGLETKBW3PvgPWqT  ')).toEqual({
      type: 'track',
      id: '4cOdK2wGLETKBW3PvgPWqT',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    })
    expect(parseSpotifyUri('spotify:track:not-base62!')).toBeNull()
    expect(parseSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toBeNull()

    expect(canPlaySpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT')).toBe(true)
    expect(canPlaySpotifyUri('spotify:album:2noRn2Aes5aoNVsU6iWThc')).toBe(true)
    expect(canPlaySpotifyUri('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toBe(true)
    expect(canPlaySpotifyUri('spotify:user:spotify:collection')).toBe(true)
    expect(canPlaySpotifyUri('spotify:user:spotify')).toBe(false)
    expect(canPlaySpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(false)

    expect(canQueueSpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT')).toBe(true)
    expect(canQueueSpotifyUri('spotify:episode:512ojhOuo1ktJprKbVcKyQ')).toBe(true)
    expect(canQueueSpotifyUri('spotify:chapter:4cOdK2wGLETKBW3PvgPWqT')).toBe(true)
    expect(canQueueSpotifyUri({ uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' })).toBe(true)
    expect(canQueueSpotifyUri('spotify:album:2noRn2Aes5aoNVsU6iWThc')).toBe(false)
    expect(canQueueSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(false)

    // 2. lookupSpotilocal & client.lookup serialize params, auto-decode Base64 waveforms, and work with widened get*Meta/getCanvasUrl
    const peakBytes = new Uint8Array([10, 128, 255])
    const b64Peaks = Buffer.from(peakBytes).toString('base64')
    const wireLookupPayload = {
      item: {
        type: 'track',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        name: 'Never Gonna Give You Up',
        durationMs: 213_573,
        isLocal: false,
        isExplicit: false,
        canvas: 'https://canvaz.scdn.co/passive.mp4',
        images: null,
        album: {
          uri: 'spotify:album:2noRn2Aes5aoNVsU6iWThc',
          name: 'Whenever You Need Somebody',
          images: null
        },
        artists: [{ uri: 'spotify:artist:0gxyHStUsqpMadRV0Di1Qt', name: 'Rick Astley' }],
        isPlayable: true
      },
      meta: {
        tracks: {
          'spotify:track:4cOdK2wGLETKBW3PvgPWqT': {
            catalog: {
              isrc: 'GBARL9300135',
              label: 'RCA',
              releaseDate: '1987-11-16',
              releaseDatePrecision: 'day',
              popularity: 84,
              discNumber: 1,
              trackNumber: 1,
              durationMs: 213_573,
              languages: ['en'],
              canonicalUri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
              originalTitle: 'Never Gonna Give You Up',
              versionTitle: '2022 Remaster'
            },
            waveform: {
              sampleRate: 44100,
              sampleWindowSizeMs: 20,
              sampleCount: 3,
              durationMs: 60,
              peaks: b64Peaks,
              lows: b64Peaks,
              mids: b64Peaks,
              highs: b64Peaks
            }
          }
        },
        albums: {
          'spotify:album:2noRn2Aes5aoNVsU6iWThc': {
            releaseType: 'ALBUM',
            releaseDate: '1987-11-16',
            releaseDatePrecision: 'day',
            label: 'RCA',
            upc: '0078635682229',
            copyrights: [],
            trackCount: 10,
            discCount: 2,
            totalDurationMs: 2_000_000,
            originalTitle: 'Whenever You Need Somebody',
            versionTitle: 'Deluxe Edition'
          }
        },
        artists: {
          'spotify:artist:0gxyHStUsqpMadRV0Di1Qt': {
            name: 'Rick Astley',
            description: null,
            images: null,
            banner: null,
            colors: null,
            followers: 5_000_000,
            monthlyListeners: 10_000_000,
            isVerified: true,
            aiPersona: null
          }
        },
        contexts: {}
      }
    }

    const calls: Array<{ url: string; init?: RequestInit }> = []
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      if (url.includes('/api/lookup')) {
        if (url.includes('missing')) {
          return {
            ok: false,
            status: 404,
            headers: new Headers(),
            json: async () => ({
              ok: false,
              error: { code: 'not_found', message: 'Track was not found on Spotify' }
            })
          } as unknown as Response
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => wireLookupPayload
        } as unknown as Response
      }
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : {}
      if (parsedBody.command === 'queue_add') {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({ ok: true, uid: parsedBody.waitForUid === false ? null : 'q-uid-42' })
        } as unknown as Response
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ ok: true })
      } as unknown as Response
    }) as unknown as typeof globalThis.fetch

    const lookedUp: SpotilocalLookupResponse = await lookupSpotilocal(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      { meta: ['catalog', 'album', 'artist', 'waveform'], waveformBins: 128, fetch: mockFetch }
    )
    expect(calls[0].url).toBe(
      'http://127.0.0.1:24872/api/lookup?uri=spotify%3Atrack%3A4cOdK2wGLETKBW3PvgPWqT&meta=catalog%2Calbum%2Cartist%2Cwaveform&waveformBins=128'
    )
    expect(getTrackMeta(lookedUp)?.catalog?.versionTitle).toBe('2022 Remaster')
    expect(getTrackMeta(lookedUp)?.waveform?.peaks).toBeInstanceOf(Uint8Array)
    expect(Array.from(getTrackMeta(lookedUp)!.waveform!.peaks)).toEqual([10, 128, 255])
    expect(getAlbumMeta(lookedUp)?.discCount).toBe(2)
    expect(getArtistMeta(lookedUp)?.name).toBe('Rick Astley')
    expect(getCanvasMeta(lookedUp)).toBeNull()
    expect(getCanvasUrl(lookedUp)).toBe('https://canvaz.scdn.co/passive.mp4')

    await expect(
      lookupSpotilocal('spotify:track:missing000000000000000', { fetch: mockFetch })
    ).rejects.toMatchObject({
      code: 'http_error',
      status: 404,
      apiCode: 'not_found'
    })

    // 3. Overloaded queue.add & sendCommand / sendSpotilocalCommand return { uid } vs void
    const client = createSpotilocalClient({ fetch: mockFetch })
    const resObj = await client.lookup(lookedUp.item, { meta: true })
    expect(resObj.item.uri).toBe('spotify:track:4cOdK2wGLETKBW3PvgPWqT')

    const addResult: SpotilocalQueueAddResult = await client.queue.add(lookedUp.item)
    expect(addResult).toEqual({ uid: 'q-uid-42' })

    const fireForgetResult: void = await client.queue.add(lookedUp.item, { waitForUid: false })
    expect(fireForgetResult).toBeUndefined()

    const cmdAddResult: SpotilocalQueueAddResult = await sendSpotilocalCommand(
      { command: 'queue_add', uri: lookedUp.item.uri },
      { fetch: mockFetch }
    )
    expect(cmdAddResult).toEqual({ uid: 'q-uid-42' })

    const cmdFireForget: void = await sendSpotilocalCommand(
      { command: 'queue_add', uri: lookedUp.item.uri, waitForUid: false },
      { fetch: mockFetch }
    )
    expect(cmdFireForget).toBeUndefined()

    const pauseResult: void = await client.sendCommand({ command: 'pause' })
    expect(pauseResult).toBeUndefined()

    // 4. BCP-47 numeric/script region codes convert via toSpotifyUri; backslash/dot-segment bypasses rejected
    expect(
      toSpotifyUri('https://open.spotify.com/intl-es-419/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
    ).toBe('spotify:track:4cOdK2wGLETKBW3PvgPWqT')
    expect(
      toSpotifyUri('https://open.spotify.com/intl-zh-Hans-CN/track/4cOdK2wGLETKBW3PvgPWqT')
    ).toBe('spotify:track:4cOdK2wGLETKBW3PvgPWqT')
    expect(toSpotifyUri('https://open.spotify.com/intl-fil/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(
      'spotify:track:4cOdK2wGLETKBW3PvgPWqT'
    )
    expect(toSpotifyUri('https://open.spotify.com\\..\\track/4cOdK2wGLETKBW3PvgPWqT')).toBeNull()
    expect(toSpotifyUri('https://open.spotify.com\\track/4cOdK2wGLETKBW3PvgPWqT')).toBeNull()

    // 5. Dynamic boolean waitForUid & optional options wrapper narrow cleanly to SpotilocalQueueAddResult | void
    const dynamicWait = false as boolean
    const dynamicQueueAdd = await client.queue.add(lookedUp.item, { waitForUid: dynamicWait })
    const forwardQueueAdd = (opts?: SpotilocalQueueAddOptions) =>
      client.queue.add(lookedUp.item, opts)
    const forwardedResult = await forwardQueueAdd(undefined)
    expect(forwardedResult).toEqual({ uid: 'q-uid-42' })
    const dynamicSendCmd = await client.sendCommand({
      command: 'queue_add',
      uri: lookedUp.item.uri,
      waitForUid: dynamicWait
    })
    const dynamicStandalone = await sendSpotilocalCommand(
      { command: 'queue_add', uri: lookedUp.item.uri, waitForUid: dynamicWait },
      { fetch: mockFetch }
    )
    expect(dynamicQueueAdd).toBeUndefined()
    expect(dynamicSendCmd).toBeUndefined()
    expect(dynamicStandalone).toBeUndefined()
    // Compile-time check: accessing .uid directly on dynamic boolean result must be rejected by TS
    type IsExactUnion<T, Expected> = [T] extends [Expected]
      ? [Expected] extends [T]
        ? true
        : false
      : false
    const assertQueueAddUnion: IsExactUnion<
      typeof dynamicQueueAdd,
      SpotilocalQueueAddResult | void
    > = true
    const assertForwardedUnion: IsExactUnion<
      typeof forwardedResult,
      SpotilocalQueueAddResult | void
    > = true
    const assertSendCmdUnion: IsExactUnion<typeof dynamicSendCmd, SpotilocalQueueAddResult | void> =
      true
    const assertStandaloneUnion: IsExactUnion<
      typeof dynamicStandalone,
      SpotilocalQueueAddResult | void
    > = true
    expect(
      assertQueueAddUnion && assertForwardedUnion && assertSendCmdUnion && assertStandaloneUnion
    ).toBe(true)
  })
})

describe('getArtistsMeta, canLookupSpotifyUri, and getPlaybackCapabilities', () => {
  const makeArtistMeta = (
    name: string,
    overrides: Partial<SpotilocalArtistMeta> = {}
  ): SpotilocalArtistMeta => ({
    name,
    description: null,
    images: null,
    banner: null,
    colors: null,
    followers: 10_000,
    monthlyListeners: 50_000,
    isVerified: true,
    aiPersona: null,
    ...overrides
  })

  it('resolves all non-null artist metadata entries in order, deduplicates URIs, supports queue/lookup items, and guards unsafe keys', () => {
    const artistA = makeArtistMeta('Primary Artist', { aiPersona: null })
    const artistB = makeArtistMeta('Featured AI Artist', { aiPersona: 'confirmed' })
    const artistC = makeArtistMeta('Queue Artist', { aiPersona: 'likely' })
    const artistProto = makeArtistMeta('Prototype Polluted')

    const protoArtists = Object.create({ 'spotify:artist:inherited': artistProto }) as Record<
      string,
      SpotilocalArtistMeta | null
    >
    protoArtists['spotify:artist:a'] = artistA
    protoArtists['spotify:artist:b'] = artistB
    protoArtists['spotify:artist:c'] = artistC
    protoArtists['spotify:artist:nullMeta'] = null

    const currentTrack: SpotilocalCurrentPlayable = {
      type: 'track',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      name: 'Collab Track',
      durationMs: 200_000,
      uid: 'uid-cur',
      source: 'context',
      playbackId: 'pb-cur',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:alb1', name: 'Alb', images: null },
      artists: [
        { uri: 'spotify:artist:a', name: 'Primary Artist' },
        { uri: 'spotify:artist:nullMeta', name: 'Null Meta Artist' },
        { uri: null, name: 'No URI Artist' },
        { uri: 'spotify:artist:missing', name: 'Pending Artist' },
        { uri: 'spotify:artist:b', name: 'Featured AI Artist' },
        { uri: 'spotify:artist:a', name: 'Primary Artist Duplicate' },
        { uri: 'spotify:artist:b', name: 'Featured AI Duplicate' },
        { uri: '__proto__', name: 'Proto' },
        { uri: 'constructor', name: 'Constructor' },
        { uri: 'prototype', name: 'Prototype' },
        { uri: 'toString', name: 'Inherited toString' },
        { uri: 'spotify:artist:inherited', name: 'Inherited Proto Key' },
        { uri: '', name: 'Empty URI' }
      ]
    }

    const queueTrack: SpotilocalQueueItem = {
      type: 'track',
      uri: 'spotify:track:queuedTrack123456789012',
      name: 'Queued Track',
      durationMs: 180_000,
      uid: 'uid-q1',
      source: 'queue',
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: 'spotify:album:alb2', name: 'Alb 2', images: null },
      artists: [
        { uri: 'spotify:artist:c', name: 'Queue Artist' },
        { uri: 'spotify:artist:a', name: 'Primary Artist' }
      ],
      transitionIn: null
    }

    const state = makeTrackState({
      current: currentTrack,
      queue: [queueTrack],
      meta: {
        tracks: {},
        albums: {},
        artists: protoArtists,
        contexts: {}
      }
    })

    // 1. Default to state.current: preserves order, deduplicates, skips null/missing/unsafe/inherited
    expect(getArtistsMeta(state)).toEqual([artistA, artistB])
    expect(getArtistsMeta(state).some((a) => a.aiPersona != null)).toBe(true)
    // Singular getArtistMeta still works unchanged
    expect(getArtistMeta(state)).toBe(artistA)
    expect(getArtistMeta(state, 'spotify:artist:b')).toBe(artistB)
    expect(getArtistMeta(state, queueTrack)).toBe(artistC)

    // 2. Explicit queue item & lookup response support
    expect(getArtistsMeta(state, queueTrack)).toEqual([artistC, artistA])

    const lookupRes: SpotilocalLookupResponse = {
      item: {
        type: 'track',
        uri: currentTrack.uri,
        name: currentTrack.name,
        durationMs: currentTrack.durationMs,
        isLocal: false,
        isExplicit: false,
        canvas: null,
        images: null,
        album: currentTrack.album,
        artists: [
          { uri: 'spotify:artist:a', name: 'Primary Artist' },
          { uri: 'spotify:artist:b', name: 'Featured AI Artist' }
        ],
        isPlayable: true
      },
      meta: {
        tracks: {},
        albums: {},
        artists: {
          'spotify:artist:a': artistA,
          'spotify:artist:b': artistB
        },
        contexts: {}
      }
    }
    expect(getArtistsMeta(lookupRes)).toEqual([artistA, artistB])
    expect(getArtistsMeta(lookupRes).some((a) => a.aiPersona != null)).toBe(true)

    // 3. Single-artist fast path and duplicate-first-artist ordering ([A, A], [A, A, B])
    const makeItemWithArtists = (artists: SpotilocalTrack['artists']): SpotilocalTrack => ({
      type: 'track',
      uri: 'spotify:track:single1234567890123456',
      name: 'Track',
      durationMs: 100_000,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: null, name: 'Alb', images: null },
      artists
    })
    expect(
      getArtistsMeta(state, makeItemWithArtists([{ uri: 'spotify:artist:a', name: 'A' }]))
    ).toEqual([artistA])
    expect(
      getArtistsMeta(
        state,
        makeItemWithArtists([
          { uri: 'spotify:artist:a', name: 'A1' },
          { uri: 'spotify:artist:a', name: 'A2' }
        ])
      )
    ).toEqual([artistA])
    expect(
      getArtistsMeta(
        state,
        makeItemWithArtists([
          { uri: 'spotify:artist:a', name: 'A1' },
          { uri: 'spotify:artist:a', name: 'A2' },
          { uri: 'spotify:artist:c', name: 'C' }
        ])
      )
    ).toEqual([artistA, artistC])

    // 4. Explicit null item does NOT fall back to state.current; non-tracks & unavailable return fresh []
    expect(getArtistsMeta(state, null)).toEqual([])
    expect(getArtistsMeta(null)).toEqual([])
    expect(getArtistsMeta(undefined)).toEqual([])
    expect(getArtistsMeta(makeTrackState())).toEqual([]) // no state.meta
    expect(getArtistsMeta(makeTrackState({ current: null, meta: state.meta }))).toEqual([])
    expect(getArtistsMeta(state, makeItemWithArtists([]))).toEqual([])
    expect(
      getArtistsMeta(state, {
        type: 'episode',
        uri: 'spotify:episode:512ojhOuo1ktJprKbVcKyQ',
        name: 'Ep',
        durationMs: 60_000,
        isExplicit: false,
        images: null,
        show: { uri: 'spotify:show:1', name: 'Show', publisher: null, images: null }
      })
    ).toEqual([])
    expect(
      getArtistsMeta(state, {
        type: 'chapter',
        uri: 'spotify:chapter:4cOdK2wGLETKBW3PvgPWqT',
        name: 'Ch',
        durationMs: 60_000,
        isExplicit: false,
        images: null,
        audiobook: { uri: 'spotify:audiobook:1', name: 'Book', authors: [], images: null }
      })
    ).toEqual([])
    expect(
      getArtistsMeta(state, {
        type: 'ad',
        uri: 'spotify:ad:1',
        name: 'Ad',
        images: null,
        playbackId: null,
        uid: null
      })
    ).toEqual([])
    expect(
      getArtistsMeta(state, {
        type: 'unknown',
        uri: 'spotify:unknown:1',
        name: null,
        subtitle: null,
        durationMs: null,
        images: null
      })
    ).toEqual([])

    // Mutating returned empty or populated array does not affect subsequent calls
    const emptyA = getArtistsMeta(null)
    emptyA.push(artistA)
    expect(getArtistsMeta(null)).toEqual([])
    const populatedA = getArtistsMeta(lookupRes)
    populatedA.pop()
    expect(getArtistsMeta(lookupRes)).toEqual([artistA, artistB])

    // 5. Defensive single-read handling for getters (TOCTOU), sparse arrays, null-proto maps,
    // non-record meta values, non-record stateOrLookup, and non-track items with stray `artists`
    let uriReads = 0
    const flakyUriArtist = {
      name: 'Flaky URI',
      get uri() {
        uriReads += 1
        return uriReads === 1 ? 'spotify:artist:a' : null
      }
    }
    expect(
      getArtistsMeta(state, {
        ...makeItemWithArtists([]),
        artists: [flakyUriArtist] as unknown as SpotilocalTrack['artists']
      })
    ).toEqual([artistA])
    expect(uriReads).toBe(1)

    let artistsPropReads = 0
    const flakyArtistsTrack = {
      type: 'track' as const,
      uri: 'spotify:track:flaky1234567890123456',
      name: 'Flaky Track',
      durationMs: 100_000,
      isLocal: false,
      isExplicit: false,
      canvas: null,
      images: null,
      album: { uri: null, name: 'Alb', images: null },
      get artists() {
        artistsPropReads += 1
        return artistsPropReads === 1 ? [{ uri: 'spotify:artist:a', name: 'A' }] : null
      }
    }
    expect(getArtistsMeta(state, flakyArtistsTrack as unknown as SpotilocalTrack)).toEqual([
      artistA
    ])
    expect(artistsPropReads).toBe(1)

    let mapReads = 0
    const flakyMapState = makeTrackState({
      current: currentTrack,
      meta: {
        tracks: {},
        albums: {},
        get artists() {
          mapReads += 1
          return mapReads === 1 ? { 'spotify:artist:a': artistA } : null
        },
        contexts: {}
      } as unknown as SpotilocalMeta
    })
    expect(getArtistsMeta(flakyMapState)).toEqual([artistA])
    expect(mapReads).toBe(1)

    const nullProtoArtists = Object.create(null) as Record<string, SpotilocalArtistMeta | null>
    nullProtoArtists['spotify:artist:a'] = artistA
    ;(nullProtoArtists as Record<string, unknown>)['spotify:artist:badPrim'] = 'invalid'
    ;(nullProtoArtists as Record<string, unknown>)['spotify:artist:badArr'] = []
    const sparseArtists: SpotilocalTrack['artists'] = []
    sparseArtists[2] = { uri: 'spotify:artist:badPrim', name: 'Bad Prim' }
    sparseArtists[4] = { uri: 'spotify:artist:badArr', name: 'Bad Arr' }
    sparseArtists[6] = { uri: 'spotify:artist:a', name: 'A' }
    expect(
      getArtistsMeta(
        makeTrackState({
          current: null,
          meta: { tracks: {}, albums: {}, artists: nullProtoArtists, contexts: {} }
        }),
        makeItemWithArtists(sparseArtists)
      )
    ).toEqual([artistA])

    // Non-track object with stray `artists` field and non-record `stateOrLookup` return []
    expect(
      getArtistsMeta(state, {
        type: 'episode',
        uri: 'spotify:episode:512ojhOuo1ktJprKbVcKyQ',
        name: 'Ep',
        durationMs: 60_000,
        isExplicit: false,
        images: null,
        show: { uri: 'spotify:show:1', name: 'Show', publisher: null, images: null },
        artists: [{ uri: 'spotify:artist:a', name: 'Stray' }]
      } as unknown as SpotilocalPlayableItem)
    ).toEqual([])
    const fnSource = Object.assign(() => undefined, {
      current: currentTrack,
      meta: state.meta
    })
    expect(getArtistsMeta(fnSource as unknown as SpotilocalState)).toEqual([])
  })

  it('strictly validates lookupable track URIs via canLookupSpotifyUri without accepting links or non-tracks', () => {
    // Valid track URIs and { uri } objects
    expect(canLookupSpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT')).toBe(true)
    expect(canLookupSpotifyUri('  SPOTIFY:TRACK:4cOdK2wGLETKBW3PvgPWqT  ')).toBe(true)
    expect(canLookupSpotifyUri({ uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT' })).toBe(true)
    expect(canLookupSpotifyUri(makeTrackState().current)).toBe(true)

    // Rejects open.spotify.com links (must normalize via toSpotifyUri first)
    expect(canLookupSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(false)
    expect(
      canLookupSpotifyUri('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
    ).toBe(false)
    expect(canLookupSpotifyUri('https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT')).toBe(
      false
    )
    expect(
      canLookupSpotifyUri(
        toSpotifyUri('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
      )
    ).toBe(true)

    // Rejects non-track Spotify URIs (including episode/chapter accepted by canQueueSpotifyUri)
    expect(canLookupSpotifyUri('spotify:episode:512ojhOuo1ktJprKbVcKyQ')).toBe(false)
    expect(canLookupSpotifyUri('spotify:chapter:4cOdK2wGLETKBW3PvgPWqT')).toBe(false)
    expect(canLookupSpotifyUri('spotify:album:2noRn2Aes5aoNVsU6iWThc')).toBe(false)
    expect(canLookupSpotifyUri('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toBe(false)
    expect(canLookupSpotifyUri('spotify:user:spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')).toBe(false)
    expect(canLookupSpotifyUri('spotify:artist:0gxyHStUsqpMadRV0Di1Qt')).toBe(false)
    expect(canLookupSpotifyUri('spotify:show:4rOoJ6Egrf8K2IrywzwOMk')).toBe(false)
    expect(canLookupSpotifyUri('spotify:audiobook:7iHfbu1YPACw6oZPAFJtqe')).toBe(false)
    expect(canLookupSpotifyUri('spotify:genre:hip-hop')).toBe(false)
    expect(canLookupSpotifyUri('spotify:station:track:4cOdK2wGLETKBW3PvgPWqT')).toBe(false)
    expect(canLookupSpotifyUri('spotify:collection:tracks')).toBe(false)
    expect(canLookupSpotifyUri('spotify:local:Artist:Album:Track:180')).toBe(false)
    expect(canLookupSpotifyUri('spotify:ad:12345')).toBe(false)

    // Rejects malformed / empty / non-base62 inputs
    expect(canLookupSpotifyUri('spotify:track:')).toBe(false)
    expect(canLookupSpotifyUri('spotify:track:not-base62')).toBe(false)
    expect(canLookupSpotifyUri('spotify:track:bad_id')).toBe(false)
    expect(canLookupSpotifyUri('spotify:track:bad!')).toBe(false)
    expect(canLookupSpotifyUri({ uri: null })).toBe(false)
    expect(
      canLookupSpotifyUri({ uri: 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT' })
    ).toBe(false)
    expect(
      canLookupSpotifyUri({
        ...(makeTrackState().current as SpotilocalCurrentPlayable),
        uri: 'spotify:local:Artist:Album:Title:180',
        isLocal: true
      } as SpotilocalCurrentPlayable)
    ).toBe(false)
    expect(canLookupSpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT:extra')).toBe(false)
    expect(canLookupSpotifyUri(123 as unknown as string)).toBe(false)
    expect(canLookupSpotifyUri('' as string)).toBe(false)
    expect(canLookupSpotifyUri(null)).toBe(false)
    expect(canLookupSpotifyUri(undefined)).toBe(false)
  })

  it('derives frozen, bitmask-cached playback capabilities matching server commands.ts 1:1', () => {
    const unrestrictedDevice: SpotilocalDevice = {
      name: 'Studio Speakers',
      type: 'speaker',
      volume: 0.65,
      supportsVolume: true,
      isRestricted: false
    }
    const allAllowedRestrictions: SpotilocalPlaybackRestrictions = {
      disallowSeeking: false,
      disallowTogglingShuffle: false,
      disallowSmartShuffle: false,
      disallowTogglingRepeatContext: false,
      disallowTogglingRepeatTrack: false,
      disallowAddToQueue: false,
      disallowSetQueue: false
    }

    const expectedAllFalse: SpotilocalPlaybackCapabilities = {
      control: false,
      seek: false,
      volume: false,
      shuffle: { toggle: false, smart: false },
      repeat: { off: false, context: false, track: false },
      queue: { append: false, insert: false, move: false, remove: false, clear: false }
    }

    // 1. Disabled / missing / restricted states share a single deeply frozen all-false constant
    const capsNull = getPlaybackCapabilities(null)
    const capsUndef = getPlaybackCapabilities(undefined)
    const capsNoDevice = getPlaybackCapabilities(makeTrackState({ device: null }))
    const capsRestricted = getPlaybackCapabilities(
      makeTrackState({
        device: { ...unrestrictedDevice, isRestricted: true, supportsVolume: true },
        restrictions: allAllowedRestrictions
      })
    )
    expect(capsNull).toEqual(expectedAllFalse)
    expect(capsUndef).toBe(capsNull)
    expect(capsNoDevice).toBe(capsNull)
    expect(capsRestricted).toBe(capsNull)
    expect(Object.isFrozen(capsNull)).toBe(true)
    expect(Object.isFrozen(capsNull.shuffle)).toBe(true)
    expect(Object.isFrozen(capsNull.repeat)).toBe(true)
    expect(Object.isFrozen(capsNull.queue)).toBe(true)
    expect(() => {
      ;(capsNull as { control: boolean }).control = true
    }).toThrow(TypeError)

    // 2. Full unrestricted active device -> all true
    const fullState = makeTrackState({
      device: unrestrictedDevice,
      restrictions: allAllowedRestrictions
    })
    const capsFull = getPlaybackCapabilities(fullState)
    expect(capsFull).toEqual({
      control: true,
      seek: true,
      volume: true,
      shuffle: { toggle: true, smart: true },
      repeat: { off: true, context: true, track: true },
      queue: { append: true, insert: true, move: true, remove: true, clear: true }
    })
    expect(Object.isFrozen(capsFull)).toBe(true)
    expect(Object.isFrozen(capsFull.shuffle)).toBe(true)
    expect(Object.isFrozen(capsFull.repeat)).toBe(true)
    expect(Object.isFrozen(capsFull.queue)).toBe(true)

    // 3. Reference stability across different state snapshots (60fps onFrame & WS patches)
    const patchedState = applySpotilocalPatch(fullState, { positionMs: 45_000 })
    expect(patchedState).not.toBe(fullState)
    expect(getPlaybackCapabilities(patchedState)).toBe(capsFull)
    expect(
      getPlaybackCapabilities({ device: unrestrictedDevice, restrictions: allAllowedRestrictions })
    ).toBe(capsFull)

    // 4. Shuffle coupling: disallowTogglingShuffle blocks BOTH toggle and smart even when disallowSmartShuffle is false
    const noShuffle = getPlaybackCapabilities(
      makeTrackState({
        device: unrestrictedDevice,
        restrictions: {
          ...allAllowedRestrictions,
          disallowTogglingShuffle: true,
          disallowSmartShuffle: false
        }
      })
    )
    expect(noShuffle.shuffle).toEqual({ toggle: false, smart: false })

    const noSmartOnly = getPlaybackCapabilities(
      makeTrackState({
        device: unrestrictedDevice,
        restrictions: {
          ...allAllowedRestrictions,
          disallowTogglingShuffle: false,
          disallowSmartShuffle: true
        }
      })
    )
    expect(noSmartOnly.shuffle).toEqual({ toggle: true, smart: false })

    // 5. Queue append vs set_queue nuance (add_to_queue vs set_queue commands)
    const appendOnly = getPlaybackCapabilities(
      makeTrackState({
        device: unrestrictedDevice,
        restrictions: {
          ...allAllowedRestrictions,
          disallowAddToQueue: false,
          disallowSetQueue: true
        }
      })
    )
    expect(appendOnly.queue).toEqual({
      append: true,
      insert: false,
      move: false,
      remove: false,
      clear: false
    })

    const setQueueOnly = getPlaybackCapabilities(
      makeTrackState({
        device: unrestrictedDevice,
        restrictions: {
          ...allAllowedRestrictions,
          disallowAddToQueue: true,
          disallowSetQueue: false
        }
      })
    )
    expect(setQueueOnly.queue).toEqual({
      append: false,
      insert: true,
      move: true,
      remove: true,
      clear: true
    })

    // 6. Repeat off stays true whenever control is true, even if both context & track repeat are disallowed
    const noRepeat = getPlaybackCapabilities(
      makeTrackState({
        device: { ...unrestrictedDevice, supportsVolume: false },
        restrictions: {
          disallowSeeking: true,
          disallowTogglingShuffle: true,
          disallowSmartShuffle: true,
          disallowTogglingRepeatContext: true,
          disallowTogglingRepeatTrack: true,
          disallowAddToQueue: true,
          disallowSetQueue: true
        }
      })
    )
    expect(noRepeat).toEqual({
      control: true,
      seek: false,
      volume: false,
      shuffle: { toggle: false, smart: false },
      repeat: { off: true, context: false, track: false },
      queue: { append: false, insert: false, move: false, remove: false, clear: false }
    })
    expect(noRepeat).not.toBe(capsNull)

    // Shuffle cache collapse: when disallowTogglingShuffle is true, disallowSmartShuffle true/false
    // resolve to the exact same frozen cached instance
    const noShuffleBoth = getPlaybackCapabilities(
      makeTrackState({
        device: unrestrictedDevice,
        restrictions: {
          ...allAllowedRestrictions,
          disallowTogglingShuffle: true,
          disallowSmartShuffle: true
        }
      })
    )
    expect(noShuffleBoth).toBe(noShuffle)

    // 7. Defensive handling for malformed/partial JS objects and getter TOCTOU
    expect(
      getPlaybackCapabilities({
        device: unrestrictedDevice,
        restrictions: undefined
      } as unknown as SpotilocalState)
    ).toBe(capsFull)
    expect(getPlaybackCapabilities('invalid' as unknown as SpotilocalState)).toBe(capsNull)
    expect(getPlaybackCapabilities({ device: 'invalid' } as unknown as SpotilocalState)).toBe(
      capsNull
    )
    expect(
      getPlaybackCapabilities({
        device: { ...unrestrictedDevice, supportsVolume: 1 as unknown as boolean },
        restrictions: allAllowedRestrictions
      }).volume
    ).toBe(false)

    let restrictionsReads = 0
    const flakyRestrictionsState = {
      device: unrestrictedDevice,
      get restrictions() {
        restrictionsReads += 1
        return restrictionsReads === 1
          ? { ...allAllowedRestrictions, disallowSeeking: true }
          : ('invalid' as unknown as SpotilocalPlaybackRestrictions)
      }
    }
    expect(getPlaybackCapabilities(flakyRestrictionsState).seek).toBe(false)
    expect(restrictionsReads).toBe(1)

    // 8. Exhaustive check across all 256 combinations of (supportsVolume + 7 restriction flags)
    for (let bits = 0; bits < 256; bits++) {
      const supportsVolume = Boolean(bits & 1)
      const disallowSeeking = Boolean(bits & 2)
      const disallowTogglingShuffle = Boolean(bits & 4)
      const disallowSmartShuffle = Boolean(bits & 8)
      const disallowTogglingRepeatContext = Boolean(bits & 16)
      const disallowTogglingRepeatTrack = Boolean(bits & 32)
      const disallowAddToQueue = Boolean(bits & 64)
      const disallowSetQueue = Boolean(bits & 128)

      const snapshot = {
        device: { ...unrestrictedDevice, supportsVolume },
        restrictions: {
          disallowSeeking,
          disallowTogglingShuffle,
          disallowSmartShuffle,
          disallowTogglingRepeatContext,
          disallowTogglingRepeatTrack,
          disallowAddToQueue,
          disallowSetQueue
        }
      }
      const caps = getPlaybackCapabilities(snapshot)

      expect(caps).toEqual({
        control: true,
        seek: !disallowSeeking,
        volume: supportsVolume,
        shuffle: {
          toggle: !disallowTogglingShuffle,
          smart: !disallowTogglingShuffle && !disallowSmartShuffle
        },
        repeat: {
          off: true,
          context: !disallowTogglingRepeatContext,
          track: !disallowTogglingRepeatTrack
        },
        queue: {
          append: !disallowAddToQueue,
          insert: !disallowSetQueue,
          move: !disallowSetQueue,
          remove: !disallowSetQueue,
          clear: !disallowSetQueue
        }
      })
      expect(getPlaybackCapabilities({ ...snapshot })).toBe(caps)
      expect(Object.isFrozen(caps)).toBe(true)
      expect(Object.isFrozen(caps.shuffle)).toBe(true)
      expect(Object.isFrozen(caps.repeat)).toBe(true)
      expect(Object.isFrozen(caps.queue)).toBe(true)
    }
  })

  it('re-exports getArtistsMeta, canLookupSpotifyUri, and getPlaybackCapabilities from ./helpers subpath', async () => {
    const helpers = await import('./helpers.js')
    expect(helpers.getArtistsMeta).toBe(getArtistsMeta)
    expect(helpers.canLookupSpotifyUri).toBe(canLookupSpotifyUri)
    expect(helpers.getPlaybackCapabilities).toBe(getPlaybackCapabilities)
  })
})

describe('health serverTime, WeakMap meta cache, upcoming gap, switchAt handoff, meta container overloads, and beat jitter hysteresis', () => {
  it('validates and preserves optional serverTime in fetchSpotilocalHealth while staying backward compatible', async () => {
    const mockHealth = (body: Record<string, unknown>) =>
      fetchSpotilocalHealth({
        fetch: (async () =>
          new Response(JSON.stringify(body), {
            status: 200
          })) as unknown as typeof globalThis.fetch
      })

    const base = {
      ok: true,
      version: '1.0.0-beta.6',
      schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
      isLoggedIn: true,
      isPlaying: true,
      capabilities: { extraMetadata: false, passiveLyrics: true }
    }

    const withServerTime = await mockHealth({ ...base, serverTime: 1_766_304_000_123 })
    expect(withServerTime.serverTime).toBe(1_766_304_000_123)

    const legacy = await mockHealth(base)
    expect('serverTime' in legacy).toBe(false)
    expect(legacy.serverTime).toBeUndefined()

    await expect(mockHealth({ ...base, serverTime: '1766304000123' })).rejects.toMatchObject({
      code: 'invalid_message'
    })
    await expect(mockHealth({ ...base, serverTime: null })).rejects.toMatchObject({
      code: 'invalid_message'
    })
  })

  it('caches decoded waveform, beats, vocals, and track entries in WeakMaps so mid-song meta updates keep === references', () => {
    const bytesToBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
    const float32ToBase64 = (values: number[]): string => {
      const buf = new ArrayBuffer(values.length * 4)
      const view = new DataView(buf)
      values.forEach((v, i) => view.setFloat32(i * 4, v, true))
      return Buffer.from(buf).toString('base64')
    }
    const uint16ToBase64 = (values: number[]): string => {
      const buf = new ArrayBuffer(values.length * 2)
      const view = new DataView(buf)
      values.forEach((v, i) => view.setUint16(i * 2, v, true))
      return Buffer.from(buf).toString('base64')
    }

    const uri = 'spotify:track:cacheTrack1'
    const rawBeats = {
      beatsPerBar: 4,
      count: 4,
      timesMs: float32ToBase64([500, 1000, 1500, 2000]),
      beatInBar: bytesToBase64(new Uint8Array([1, 2, 3, 4])),
      barIndices: uint16ToBase64([0, 0, 0, 0])
    }
    const rawWaveform = {
      sampleRate: 44100,
      sampleWindowSizeMs: 20,
      sampleCount: 2,
      durationMs: 40,
      peaks: bytesToBase64(new Uint8Array([100, 200])),
      lows: bytesToBase64(new Uint8Array([80, 160])),
      mids: bytesToBase64(new Uint8Array([60, 120])),
      highs: bytesToBase64(new Uint8Array([40, 80]))
    }
    const rawVocals = {
      sampleRate: 22050,
      sampleWindowSizeMs: 20,
      sampleCount: 2,
      durationMs: 40,
      peak: 90,
      activity: bytesToBase64(new Uint8Array([10, 90]))
    }
    const rawTrackEntry = { beats: rawBeats, waveform: rawWaveform, vocals: rawVocals }

    const decoded1 = decodeSpotilocalMeta({
      tracks: { [uri]: rawTrackEntry },
      albums: {},
      artists: {},
      contexts: {}
    })
    const decoded2 = decodeSpotilocalMeta({
      tracks: { [uri]: rawTrackEntry },
      albums: {},
      artists: {},
      contexts: {}
    })
    const decodedFromAlreadyDecoded = decodeSpotilocalMeta(decoded1)

    expect(decoded2.tracks[uri]).toBe(decoded1.tracks[uri])
    expect(decoded2.tracks[uri].beats).toBe(decoded1.tracks[uri].beats)
    expect(decoded2.tracks[uri].waveform).toBe(decoded1.tracks[uri].waveform)
    expect(decoded2.tracks[uri].vocals).toBe(decoded1.tracks[uri].vocals)
    expect(decodedFromAlreadyDecoded.tracks[uri]).toBe(decoded1.tracks[uri])
    expect(decodedFromAlreadyDecoded.tracks[uri].beats).toBe(decoded1.tracks[uri].beats)

    // Mid-song patch adding lyrics leaves beats === identical so createBeatTracker does not reset
    const tracker = createBeatTracker()
    const baseCurrent = makeTrackState().current as Extract<
      SpotilocalCurrentPlayable,
      { type: 'track' }
    >
    const baseState = makeTrackState({
      current: { ...baseCurrent, uri },
      meta: decoded1
    })
    expect(tracker.update(getTrackMeta(baseState)?.beats, 600).triggered).toBe(false)

    const patched = applySpotilocalPatch(baseState, {
      metaPatch: {
        tracks: {
          [uri]: {
            colors: {
              accent: '#1ed760',
              minContrast: null,
              highContrast: null,
              higherContrast: null
            }
          }
        }
      }
    })
    expect(getTrackMeta(patched)?.beats).toBe(decoded1.tracks[uri].beats)
    const nextTick = tracker.update(getTrackMeta(patched)?.beats, 1100)
    expect(nextTick.triggered).toBe(true)
    expect(nextTick.beat?.index).toBe(1)
  })

  it('extrapolates smoothly past transition.startsAtMs during upcoming -> active gaps without stalling', () => {
    const trackA = makeTrackState().current as Extract<SpotilocalCurrentPlayable, { type: 'track' }>
    const trackB: SpotilocalCurrentPlayable = {
      ...trackA,
      uri: 'spotify:track:upcomingB',
      name: 'Upcoming B',
      durationMs: 210_000,
      uid: 'uid-b',
      playbackId: 'pb-b'
    }
    const upcomingState = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 10_000,
      positionMs: 84_500,
      durationMs: 85_000, // cropped to startsAtMs
      playbackSpeed: 1,
      current: { ...trackA, durationMs: 100_000 },
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 85_000,
        durationMs: 12_000,
        fromFadeDurationMs: 12_000,
        handoffMs: 6_000,
        from: { ...trackA, durationMs: 100_000 },
        to: trackB,
        curves: null,
        effects: null
      }
    })

    // Extrapolates past cropped 85_000ms up to startsAtMs + fromFadeDurationMs (97_000ms),
    // while progress stays clamped to 1
    expect(getPositionMs(upcomingState, 11_200)).toBe(85_700)
    expect(getProgress(upcomingState, 11_200)).toBe(1)
    const gapFrame = getPlaybackFrame(upcomingState, 11_200)
    expect(gapFrame.positionMs).toBe(85_700)
    expect(gapFrame.durationMs).toBe(85_000)
    expect(gapFrame.progress).toBe(1)
    expect(gapFrame.transition).toBeNull()

    // Caps at startsAtMs + fromFadeDurationMs (97_000ms <= uncropped 100_000ms)
    expect(getPositionMs(upcomingState, 30_000)).toBe(97_000)

    // Caps at uncropped track duration when startsAtMs + fade exceeds track length
    const shortTail = {
      ...upcomingState,
      current: { ...trackA, durationMs: 90_000 },
      transition: { ...upcomingState.transition!, from: { ...trackA, durationMs: 90_000 } }
    }
    expect(getPositionMs(shortTail, 30_000)).toBe(90_000)

    // Paused freezes cleanly at base positionMs
    expect(getPositionMs({ ...upcomingState, isPlaying: false }, 15_000)).toBe(84_500)
  })

  it('supports switchAt: "handoff" on getPlaybackFrame, client.getFrame, and client.onFrame (including handoffMs === 0)', () => {
    const trackA = makeTrackState().current as Extract<SpotilocalCurrentPlayable, { type: 'track' }>
    const trackB: SpotilocalCurrentPlayable = {
      ...trackA,
      uri: 'spotify:track:handoffB',
      name: 'Handoff B',
      durationMs: 220_000,
      uid: 'uid-hb',
      playbackId: 'pb-hb'
    }
    const activeState = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 100_000,
      positionMs: 5_000,
      durationMs: 220_000,
      playbackSpeed: 1,
      current: trackB,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 0,
        durationMs: 10_000,
        handoffMs: 7_000,
        from: trackA,
        to: trackB,
        fromTiming: { positionMs: 90_000, durationMs: 100_000, playbackSpeed: 1 },
        toTiming: { positionMs: 5_000, durationMs: 220_000, playbackSpeed: 1 },
        curves: null,
        effects: null
      }
    })

    const before = getPlaybackFrame(activeState, { switchAt: 'handoff', now: 106_999 })
    expect(before.item?.uri).toBe(trackA.uri)
    expect(before.positionMs).toBe(96_999)
    expect(before.transition?.handoffProgress).toBeCloseTo(0.7, 6)

    const atHandoff = getPlaybackFrame(activeState, { switchAt: 'handoff', now: 107_000 })
    expect(atHandoff.item?.uri).toBe(trackB.uri)
    expect(atHandoff.positionMs).toBe(12_000)

    // handoffMs === 0 switches immediately to track B
    const zeroHandoff = {
      ...activeState,
      transition: { ...activeState.transition!, handoffMs: 0 }
    }
    expect(getPlaybackFrame(zeroHandoff, { switchAt: 'handoff', now: 100_000 }).item?.uri).toBe(
      trackB.uri
    )

    // Works through createSpotilocalClient().getFrame and .onFrame
    const listeners = new Map<string, FakeWsListener[]>()
    class MockWs implements SpotilocalWebSocketLike {
      readyState = 1
      close() {
        this.readyState = 3
      }
      addEventListener(type: string, listener: FakeWsListener) {
        listeners.set(type, [...(listeners.get(type) ?? []), listener])
      }
    }
    const client = createSpotilocalClient({
      WebSocket: MockWs as unknown as SpotilocalWebSocketConstructor,
      reconnect: false
    })
    const seenUris: Array<string | undefined> = []
    vi.useFakeTimers()
    try {
      vi.setSystemTime(102_000)
      client.connect()
      const unsub = client.onFrame(
        (frame) => {
          seenUris.push(frame.item?.uri)
        },
        { switchAt: 'handoff' }
      )
      for (const l of listeners.get('open') ?? []) (l as () => void)()
      for (const l of listeners.get('message') ?? []) {
        ;(l as (e: { data: string }) => void)({
          data: JSON.stringify({ command: 'state', value: activeState })
        })
      }
      expect(seenUris).toEqual([trackA.uri])
      expect(client.getFrame({ switchAt: 'handoff', now: 107_500 })?.item?.uri).toBe(trackB.uri)
      unsub()
      client.disconnect()
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts { meta } containers on metadata helpers when an explicit target is passed', () => {
    const track = {
      ...(makeTrackState().current as SpotilocalTrack),
      canvas: 'https://canvaz.scdn.co/passive.mp4',
      artists: [
        { uri: 'spotify:artist:ar1', name: 'Artist 1' },
        { uri: 'spotify:artist:ar2', name: 'Artist 2' }
      ]
    }
    const meta: SpotilocalMeta = {
      tracks: {
        [track.uri]: {
          audio: {
            bpm: 124,
            key: 'C',
            mode: 'minor',
            keyLabel: 'C minor',
            camelot: '5A',
            camelotColor: '#38bdf8'
          },
          canvas: {
            url: 'https://canvaz.scdn.co/active.mp4',
            poster: null,
            type: 'video_looping',
            artist: null,
            uploadedBy: null
          }
        }
      },
      albums: {
        [track.album.uri!]: {
          releaseType: 'album',
          releaseDate: '2026-01-01',
          releaseDatePrecision: 'day',
          label: 'Test Label',
          upc: null,
          copyrights: [],
          trackCount: 10,
          totalDurationMs: 2_400_000,
          discCount: 1,
          originalTitle: null,
          versionTitle: null
        }
      },
      artists: {
        'spotify:artist:ar1': {
          name: 'Artist 1',
          description: null,
          images: null,
          colors: null,
          banner: null,
          followers: 1000,
          monthlyListeners: 5000,
          isVerified: true,
          aiPersona: null
        },
        'spotify:artist:ar2': {
          name: 'Artist 2',
          description: null,
          images: null,
          colors: null,
          banner: null,
          followers: 2000,
          monthlyListeners: 8000,
          isVerified: false,
          aiPersona: null
        }
      },
      contexts: {
        'spotify:playlist:pl1': {
          type: 'playlist',
          name: 'Mix Playlist',
          description: 'Mix playlist',
          owner: { name: 'DJ', uri: null },
          contributors: [],
          images: null,
          colors: null,
          banner: null,
          followers: 42,
          trackCount: 20,
          format: null,
          isMixed: true
        }
      }
    }

    const container: SpotilocalMetaContainer = { meta }
    expect(getTrackMeta(container, track)?.audio?.bpm).toBe(124)
    expect(getTrackMeta(container, track.uri)?.audio?.bpm).toBe(124)
    expect(getAlbumMeta(container, track)?.label).toBe('Test Label')
    expect(getArtistMeta(container, track)?.followers).toBe(1000)
    expect(getArtistsMeta(container, track).map((a) => a.followers)).toEqual([1000, 2000])
    expect(getContextMeta(container, 'spotify:playlist:pl1')?.isMixed).toBe(true)
    expect(getCanvasMeta(container, track)?.url).toBe('https://canvaz.scdn.co/active.mp4')
    expect(getCanvasUrl(container, track)).toBe('https://canvaz.scdn.co/active.mp4')
    expect(getCanvasUrl({ meta: null }, track)).toBe('https://canvaz.scdn.co/passive.mp4')
    expect(getCanvasUrl({ meta: null }, track.uri)).toBeNull()

    // Passing undefined as target against a bare { meta } container safely returns null / []
    expect(getTrackMeta(container, undefined)).toBeNull()
    expect(getAlbumMeta(container, undefined)).toBeNull()
    expect(getArtistMeta(container, undefined)).toBeNull()
    expect(getArtistsMeta(container, undefined)).toEqual([])
    expect(getContextMeta(container, undefined)).toBeNull()
    expect(getCanvasMeta(container, undefined)).toBeNull()
    expect(getCanvasUrl(container, undefined)).toBeNull()
  })

  it('prevents createBeatTracker from double-firing on small backward WS clock jitter while preserving real backward seeks', () => {
    const beats = {
      beatsPerBar: 4,
      count: 6,
      timesMs: new Float32Array([500, 1000, 1500, 2000, 2500, 3000]),
      beatInBar: new Uint8Array([1, 2, 3, 4, 1, 2]),
      barIndices: new Uint16Array([0, 0, 0, 0, 1, 1])
    }
    const tracker = createBeatTracker()

    // Join in lead-in and cross beat 0
    expect(tracker.update(beats, 200).triggered).toBe(false)
    expect(tracker.update(beats, 505)).toMatchObject({
      triggered: true,
      isDownbeatTriggered: true,
      beat: { index: 0 }
    })

    // Small backward jitter across beat 0 boundary (15ms before 500ms) does NOT double-fire beat 0
    expect(tracker.update(beats, 485).triggered).toBe(false)
    expect(tracker.update(beats, 505).triggered).toBe(false)

    // Real seek deep into lead-in rewinds and DOES re-trigger beat 0
    expect(tracker.update(beats, 100).triggered).toBe(false)
    expect(tracker.update(beats, 510)).toMatchObject({
      triggered: true,
      isDownbeatTriggered: true,
      beat: { index: 0 }
    })

    // Cross beat 1 (1000ms)
    expect(tracker.update(beats, 1005)).toMatchObject({ triggered: true, beat: { index: 1 } })

    // Tiny backward WS jitter to 985ms (beat 0, progress = 0.97 >= 0.85) does NOT double-fire beat 1
    const jitter = tracker.update(beats, 985)
    expect(jitter.triggered).toBe(false)
    expect(jitter.beat?.index).toBe(0)
    expect(tracker.update(beats, 1010).triggered).toBe(false)

    // Normal advance to beat 2 still fires cleanly
    expect(tracker.update(beats, 1505)).toMatchObject({ triggered: true, beat: { index: 2 } })

    // Real backward seek within preceding beat (progress = 0.5 < 0.85) DOES rewind and re-trigger beat 2
    expect(tracker.update(beats, 1250).triggered).toBe(false)
    expect(tracker.update(beats, 1510)).toMatchObject({ triggered: true, beat: { index: 2 } })

    // Real backward seek > 1 beat back (beat 2 -> beat 0 even at high progress 0.96) DOES rewind
    expect(tracker.update(beats, 980).triggered).toBe(false)
    expect(tracker.update(beats, 1010)).toMatchObject({ triggered: true, beat: { index: 1 } })
  })
})
