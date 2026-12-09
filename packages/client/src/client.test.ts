import { describe, expect, it, vi } from 'vitest'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalClientError,
  applySpotilocalPatch,
  createPlaybackFrameLoop,
  createSpotilocalClient,
  evaluateCurve,
  fetchSpotilocalHealth,
  fetchSpotilocalState,
  formatArtists,
  getArtworkUrl,
  getDisplaySubtitle,
  getDisplayedItem,
  getPositionMs,
  getProgress,
  getQueueTimeline,
  getSpotifyUrl,
  getTimeUntilTransitionMs,
  getTransitionDeckPositionMs,
  getTransitionDeckProgress,
  getTransitionElapsedMs,
  getTransitionMixWeights,
  getTransitionPhase,
  getTransitionProgress,
  isTransitioning,
  parseSpotilocalMessage,
  type SpotilocalCurrent,
  type SpotilocalState,
  type SpotilocalWebSocketLike
} from './index'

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

  it('formats artists and subtitles across current variants', () => {
    expect(formatArtists([{ name: 'Artist A' }, 'Artist B', null])).toBe('Artist A, Artist B')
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
      listeners = new Map<string, Array<(arg?: any) => void>>()
      constructor(public url: string) {
        sockets.push(this)
      }
      close() {
        this.readyState = 3
        this.emit('close')
      }
      addEventListener(type: string, listener: (arg?: any) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(listener)
        this.listeners.set(type, list)
      }
      emit(type: string, arg?: any) {
        for (const fn of this.listeners.get(type) ?? []) {
          fn(arg)
        }
      }
    }

    const states: SpotilocalState[] = []
    const errors: SpotilocalClientError[] = []
    const client = createSpotilocalClient({
      WebSocket: FakeSocket as any,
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

    const health = await fetchSpotilocalHealth({ fetch: mockFetch as any })
    expect(health.schemaVersion).toBe(2)

    const state = await fetchSpotilocalState({ fetch: mockFetch as any })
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

  it('computes upcoming countdowns, active progress, deck timing, mix weights, and display switches', () => {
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
        curves: null
      }
    })

    expect(isTransitioning(upcoming, 1_002_000)).toBe(false)
    expect(getTransitionProgress(upcoming, 1_002_000)).toBeNull()
    expect(getTransitionPhase(upcoming, 1_002_000)).toBe('upcoming')
    expect(getTimeUntilTransitionMs(upcoming, 1_002_000)).toBe(5_120)

    const active = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 2_000_000,
      positionMs: 227_120,
      durationMs: 242_120,
      playbackSpeed: 1,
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
        curves: null
      }
    })

    // 3s in (before handoff)
    expect(isTransitioning(active, 2_003_000)).toBe(true)
    expect(getTransitionElapsedMs(active, 2_003_000)).toBe(3_000)
    expect(getTransitionProgress(active, 2_003_000)).toBeCloseTo(0.2)
    expect(getTransitionPhase(active, 2_003_000)).toBe('incoming')
    expect(getTransitionDeckPositionMs(active, 'from', 2_003_000)).toBe(230_120)
    expect(getTransitionDeckPositionMs(active, 'to', 2_003_000)).toBeCloseTo(21_330 + 3_000 * 0.948)
    expect(getTransitionDeckProgress(active, 'from', 2_003_000)).toBeCloseTo(230_120 / 242_120)
    expect(getDisplayedItem(active, { switchAt: 'handoff' }, 2_003_000)?.uri).toBe(
      base.current!.uri
    )
    expect(getDisplayedItem(active, { switchAt: 'start' }, 2_003_000)?.uri).toBe(trackB.uri)
    expect(getDisplayedItem(active, { switchAt: 0.15 }, 2_003_000)?.uri).toBe(trackB.uri)

    // 7.5s in (at handoff)
    expect(getTransitionPhase(active, 2_007_500)).toBe('outgoing')
    const midWeights = getTransitionMixWeights(active, 2_007_500)
    expect(midWeights?.from).toBeCloseTo(0.5)
    expect(midWeights?.to).toBeCloseTo(0.5)
    expect(getDisplayedItem(active, { switchAt: 'handoff' }, 2_007_500)?.uri).toBe(trackB.uri)
    expect(getDisplayedItem(active, { switchAt: 'end' }, 2_007_500)?.uri).toBe(base.current!.uri)

    // Paused mid-fade freezes progress
    const paused = { ...active, isPlaying: false }
    expect(getTransitionElapsedMs(paused, 2_999_000)).toBe(0)
    expect(getTransitionProgress(paused, 2_999_000)).toBe(0)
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
    const sockets: any[] = []
    class FakeWS implements SpotilocalWebSocketLike {
      readyState = 1
      listeners = new Map<string, Array<(arg?: any) => void>>()
      constructor(public url: string) {
        sockets.push(this)
      }
      close() {
        this.readyState = 3
      }
      addEventListener(type: string, fn: (arg?: any) => void) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      emit(type: string, arg?: any) {
        for (const fn of this.listeners.get(type) ?? []) fn(arg)
      }
    }

    const errors: SpotilocalClientError[] = []
    const client = createSpotilocalClient({
      WebSocket: FakeWS as any,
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

    // createPlaybackFrameLoop emits synchronously on wake and stops cleanly
    const frames: number[] = []
    const loop = createPlaybackFrameLoop(client, (frame) => frames.push(frame.positionMs))
    expect(frames).toEqual([77_000])
    loop.stop()
  })

  it('projects current, active/upcoming transitions, and queued transitionIn into a timeline', () => {
    const queueB = {
      type: 'track' as const,
      uri: trackB.uri,
      name: trackB.name,
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: trackB.album,
      artists: trackB.artists,
      transitionIn: {
        kind: 'mix' as const,
        startsAtMs: 227_120,
        durationMs: 15_000,
        handoffMs: 7_500
      }
    }
    const queueC = {
      ...queueB,
      uri: 'spotify:track:trackC',
      name: 'Track C',
      transitionIn: {
        kind: 'mix' as const,
        startsAtMs: 280_890,
        durationMs: 7_110,
        handoffMs: 3_555
      }
    }

    const upcomingState = makeTrackState({
      queue: [queueB, queueC],
      transition: {
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 227_120,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: makeTrackState().current!,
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
        curves: null
      }
    })

    const beforeMix = getQueueTimeline(upcomingState)
    expect(
      beforeMix.map((e) => (e.kind === 'item' ? `${e.role}:${e.item.name}` : `t:${e.status}`))
    ).toEqual([
      'current:Never Gonna Give You Up',
      't:upcoming',
      'queue:Track B',
      't:queued',
      'queue:Track C'
    ])

    const activeState = makeTrackState({
      current: trackB,
      queue: [queueC],
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 3_000,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: makeTrackState().current!,
        to: trackB,
        fromTiming: { positionMs: 230_120, durationMs: 242_120, playbackSpeed: 1 },
        toTiming: { positionMs: 24_174, durationMs: 280_890, playbackSpeed: 0.948 },
        curves: null
      }
    })

    const duringMix = getQueueTimeline(activeState)
    expect(
      duringMix.map((e) => (e.kind === 'item' ? `${e.role}:${e.item.name}` : `t:${e.status}`))
    ).toEqual(['t:active', 'current:Track B', 't:queued', 'queue:Track C'])

    const withoutActive = getQueueTimeline(activeState, { includeActiveTransition: false })
    expect(
      withoutActive.map((e) => (e.kind === 'item' ? `${e.role}:${e.item.name}` : `t:${e.status}`))
    ).toEqual(['current:Track B', 't:queued', 'queue:Track C'])
  })

  it('evaluates step discontinuities right-to-left and falls back to smooth cosine weights on Spotify Blend curves', () => {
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

    const blendState = makeTrackState({
      isPlaying: true,
      lastUpdatedAt: 10_000,
      transition: {
        status: 'active',
        kind: 'mix',
        elapsedMs: 0,
        durationMs: 15_000,
        handoffMs: 7_500,
        from: makeTrackState().current!,
        to: trackB,
        fromTiming: { positionMs: 227_120, durationMs: 242_120, playbackSpeed: 1 },
        toTiming: { positionMs: 21_330, durationMs: 280_890, playbackSpeed: 0.948 },
        curves: {
          volume: {
            from: [
              { x: 0, y: 1 },
              { x: 0.9998, y: 1 },
              { x: 0.9998, y: 0 },
              { x: 1, y: 0 }
            ],
            to: [
              { x: 0, y: 0 },
              { x: 0.0003, y: 0 },
              { x: 0.0003, y: 1 },
              { x: 1, y: 1 }
            ]
          },
          eqLow: null,
          filter: null
        }
      }
    })
    // Blend curves are flat (1.0) across the interior -> smooth raised-cosine fallback (0.5 / 0.5 at midpoint)
    const mid = getTransitionMixWeights(blendState, 17_500)
    expect(mid?.from).toBeCloseTo(0.5, 4)
    expect(mid?.to).toBeCloseTo(0.5, 4)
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
      const sockets: any[] = []
      class FakeWS implements SpotilocalWebSocketLike {
        readyState = 1
        listeners = new Map<string, Array<(arg?: any) => void>>()
        constructor(public url: string) {
          sockets.push(this)
        }
        close() {
          this.readyState = 3
        }
        addEventListener(type: string, fn: (arg?: any) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(fn)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: any) {
          for (const fn of this.listeners.get(type) ?? []) fn(arg)
        }
      }

      const received: number[] = []
      const errors: SpotilocalClientError[] = []
      const client = createSpotilocalClient({
        WebSocket: FakeWS as any,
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
      const sockets: Array<{ closed: boolean; emit: (type: string, arg?: any) => void }> = []
      class FakeWS implements SpotilocalWebSocketLike {
        readyState = 1
        closed = false
        listeners = new Map<string, Array<(arg?: any) => void>>()
        constructor(public url: string) {
          sockets.push(this)
        }
        close() {
          this.closed = true
          this.readyState = 3
        }
        addEventListener(type: string, fn: (arg?: any) => void) {
          const list = this.listeners.get(type) ?? []
          list.push(fn)
          this.listeners.set(type, list)
        }
        emit(type: string, arg?: any) {
          for (const fn of this.listeners.get(type) ?? []) fn(arg)
        }
      }

      const clientA = createSpotilocalClient({
        WebSocket: FakeWS as any,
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
        WebSocket: FakeWS as any,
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

      // 3. createPlaybackFrameLoop isolates throwing onFrame, avoids duplicate rAF on re-entrant wake, and deduplicates stop()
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

      const unsubscribeSpy = vi.fn()
      const state = makeTrackState({ isPlaying: true })
      let frameCount = 0
      const loop = createPlaybackFrameLoop(
        {
          getState: () => state,
          subscribe: () => unsubscribeSpy
        },
        () => {
          frameCount += 1
          if (frameCount === 1) {
            throw new Error('transient consumer error')
          }
          if (frameCount === 2) {
            loop.wake()
          }
        }
      )
      expect(frameCount).toBe(1)
      expect(rafCallbacks.size).toBe(1)
      const [firstId, firstCb] = [...rafCallbacks.entries()][0]
      rafCallbacks.delete(firstId)
      firstCb()
      // Frame 2 called wake() -> ran frame 3 synchronously; only ONE rAF must remain scheduled
      expect(frameCount).toBe(3)
      expect(rafCallbacks.size).toBe(1)
      loop.stop()
      loop.stop()
      expect(unsubscribeSpy).toHaveBeenCalledTimes(1)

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
      expect(
        getTransitionElapsedMs(
          makeTrackState({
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
              curves: null
            }
          }),
          Number.NaN
        )
      ).toBeNull()
      const nanHandoffWeights = getTransitionMixWeights(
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
            curves: null
          }
        }),
        Number.NaN
      )
      expect(nanHandoffWeights).not.toBeNull()
      expect(Number.isFinite(nanHandoffWeights!.from)).toBe(true)
      expect(Number.isFinite(nanHandoffWeights!.to)).toBe(true)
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

  it('supports displayedItem handoff, Node intervalMs polling, rAF-less single emission, and post-stop wake guard in createPlaybackFrameLoop', () => {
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
      let state = makeTrackState({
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
          curves: null
        }
      })

      // 1. Without intervalMs in Node.js: emits once on start/wake, no continuous loop
      const singleFrames: string[] = []
      const singleLoop = createPlaybackFrameLoop(
        () => state,
        (frame) => {
          singleFrames.push(frame.displayedItem?.uri ?? 'none')
        }
      )
      expect(singleFrames).toEqual([trackA.uri])
      vi.advanceTimersByTime(5000)
      expect(singleFrames).toHaveLength(1)
      singleLoop.stop()
      singleLoop.wake()
      expect(singleFrames).toHaveLength(1)

      // 2. With intervalMs in Node.js: ticks periodically and switches displayedItem at handoffMs
      vi.setSystemTime(1_000_000)
      const intervalItems: Array<{ at: number; uri: string | null }> = []
      const intervalLoop = createPlaybackFrameLoop(
        () => state,
        (frame) => {
          intervalItems.push({ at: frame.now - 1_000_000, uri: frame.displayedItem?.uri ?? null })
        },
        { intervalMs: 1000 }
      )
      expect(intervalItems[0]).toEqual({ at: 0, uri: trackA.uri })

      vi.advanceTimersByTime(1000)
      expect(intervalItems[1]).toEqual({ at: 1000, uri: trackA.uri })

      // At t=2000ms (handoffMs), displayedItem automatically flips to trackB
      vi.advanceTimersByTime(1000)
      expect(intervalItems[2]).toEqual({ at: 2000, uri: trackB.uri })

      // Pausing stops the interval loop at 0% CPU
      state = makeTrackState({ isPlaying: false, lastUpdatedAt: 1_002_500 })
      vi.advanceTimersByTime(1000)
      const countAfterPause = intervalItems.length
      vi.advanceTimersByTime(5000)
      expect(intervalItems.length).toBe(countAfterPause)

      intervalLoop.stop()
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
      expect(typeof mod.createPlaybackFrameLoop).toBe('function')
      expect(typeof mod.fetchSpotilocalHealth).toBe('function')
      expect(typeof mod.fetchSpotilocalState).toBe('function')
      expect(typeof mod.getDisplayedItem).toBe('function')
      expect(typeof mod.getQueueTimeline).toBe('function')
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
      client.disconnect()
    }
  })
})
