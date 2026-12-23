import { spotiTest } from '../test/custom-test'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'
import { estimateHandoffRatio, parseSpotifyCurve, parseTransitionCurves } from './transition'
import { getPlaybackFrame, getPositionMs } from '@spotilocal/client/helpers'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

const BLEND_OUT_META = {
  'audio.fade_out_start_time': '227120',
  'audio.fade_out_duration': '15000',
  'audio.fade_out_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.9995,
      fade_curve: [
        { x: 0, y: 1 },
        { x: 1, y: 1 }
      ]
    },
    {
      start_point: 0.9995,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 1 },
        { x: 0.5, y: 1 },
        { x: 0.5, y: 0 },
        { x: 1, y: 0 }
      ]
    }
  ]),
  'audio.fade_out_eq_low_gain_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.4921875,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 }
      ]
    },
    {
      start_point: 0.4921875,
      end_point: 0.5,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 0.5, y: 0.5 },
        { x: 0.5, y: 0 },
        { x: 1, y: 0 }
      ]
    },
    {
      start_point: 0.5,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 0 },
        { x: 1, y: 0 }
      ]
    }
  ]),
  'audio.fade_out_filter_cutoff_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.5,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 }
      ]
    },
    {
      start_point: 0.5,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0 }
      ]
    }
  ])
}

const BLEND_IN_META = {
  'audio.fade_overlap': '15000',
  'audio.fade_in_start_time': '21330',
  'audio.fade_in_duration': '14220',
  'audio.fade_in_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.0005,
      fade_curve: [
        { x: 0, y: 0 },
        { x: 0.5, y: 0 },
        { x: 0.5, y: 1 },
        { x: 1, y: 1 }
      ]
    },
    {
      start_point: 0.0005,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 1 },
        { x: 1, y: 1 }
      ]
    }
  ]),
  'audio.fade_in_eq_low_gain_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.4921875,
      fade_curve: [
        { x: 0, y: 0 },
        { x: 1, y: 0 }
      ]
    },
    {
      start_point: 0.4921875,
      end_point: 0.5,
      fade_curve: [
        { x: 0, y: 0 },
        { x: 0.5, y: 0 },
        { x: 0.5, y: 0.5 },
        { x: 1, y: 0.5 }
      ]
    },
    {
      start_point: 0.5,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 }
      ]
    }
  ]),
  'audio.fade_in_filter_cutoff_curves': JSON.stringify([
    {
      start_point: 0,
      end_point: 0.5,
      fade_curve: [
        { x: 0, y: 0 },
        { x: 1, y: 0.5 }
      ]
    },
    {
      start_point: 0.5,
      end_point: 1,
      fade_curve: [
        { x: 0, y: 0.5 },
        { x: 1, y: 0.5 }
      ]
    }
  ])
}

describe('Mix curve parsing & handoff estimation', () => {
  spotiTest('flattens Spotify segment curves and preserves step discontinuities', async () => {
    const eqIn = parseSpotifyCurve(BLEND_IN_META['audio.fade_in_eq_low_gain_curves'])
    expect(eqIn).toEqual([
      { x: 0, y: 0 },
      { x: 0.4961, y: 0 },
      { x: 0.4961, y: 0.5 },
      { x: 1, y: 0.5 }
    ])

    const curves = parseTransitionCurves(BLEND_OUT_META, BLEND_IN_META)
    expect(curves?.volume?.from).toBeTruthy()
    expect(curves?.volume?.to).toBeTruthy()
    expect(curves?.eqLow?.from).toBeTruthy()
    expect(curves?.filter?.to).toEqual([
      { x: 0, y: 0 },
      { x: 0.5, y: 0.5 },
      { x: 1, y: 0.5 }
    ])
    expect(estimateHandoffRatio(curves)).toBe(0.5)
  })

  spotiTest('tracks asymmetric custom Slam (0.8) and Early Drop (0.2) presets', async () => {
    const slamCurves = parseTransitionCurves(
      {
        'audio.fade_out_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 1 },
              { x: 0.8, y: 1 },
              { x: 0.8, y: 0 },
              { x: 1, y: 0 }
            ]
          }
        ])
      },
      {
        'audio.fade_in_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 0.8, y: 0 },
              { x: 0.8, y: 1 },
              { x: 1, y: 1 }
            ]
          }
        ])
      }
    )
    expect(estimateHandoffRatio(slamCurves)).toBeCloseTo(0.8, 2)

    const earlyCurves = parseTransitionCurves(
      {
        'audio.fade_out_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 1 },
              { x: 0.2, y: 1 },
              { x: 0.2, y: 0 },
              { x: 1, y: 0 }
            ]
          }
        ])
      },
      {
        'audio.fade_in_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 0.2, y: 0 },
              { x: 0.2, y: 1 },
              { x: 1, y: 1 }
            ]
          }
        ])
      }
    )
    expect(estimateHandoffRatio(earlyCurves)).toBeCloseTo(0.2, 2)
  })

  spotiTest('rejects non-finite curve segment bounds cleanly', () => {
    expect(
      parseSpotifyCurve(
        JSON.stringify([
          {
            start_point: Number.NaN,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 1, y: 1 }
            ]
          }
        ])
      )
    ).toBeNull()
    expect(
      parseSpotifyCurve(
        '[{"start_point":null,"end_point":1,"fade_curve":[{"x":0,"y":0},{"x":1,"y":1}]}]'
      )
    ).toBeNull()
  })
})

describe('Mix & Crossfade transition lifecycle', () => {
  spotiTest(
    'runs full Mix upcoming -> atomic 0% flip with active transition -> canvas update -> clock sync -> completion',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyCanvasData, handleSpotifyPlayerState } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // Track every healthy state transition to guarantee `current` NEVER flips to Track B without `transition.status === 'active'`.
      const healthySnapshots: Array<{
        currentUri: string | null
        transitionStatus: string | null
      }> = []
      applicationStore.subscribe((s) => {
        if (s.isStateHealthy) {
          healthySnapshots.push({
            currentUri: s.current?.uri ?? null,
            transitionStatus: s.transition?.status ?? null
          })
        }
      })

      handleSpotifyTrackDataV1(trackData)

      // 1. Track A playing -> upcoming Mix transition immediately exposed
      handleSpotifyPlayerState({
        timestamp: '1000000',
        is_paused: false,
        position_as_of_timestamp: '220000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'pb-A',
        track: { uri: 'spotify:track:1337', metadata: { ...BLEND_OUT_META, duration: '266923' } },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })

      let state = applicationStore.getState()
      expect(state.current?.uri).toBe('spotify:track:1337')
      expect(state.transition).toMatchObject({
        status: 'upcoming',
        kind: 'mix',
        startsAtMs: 227120,
        durationMs: 15000,
        handoffMs: 7500,
        from: { uri: 'spotify:track:1337' },
        to: { uri: 'spotify:track:888' }
      })
      expect(state.transition?.curves?.eqLow?.to).toBeTruthy()

      // 2. At T0 = 1007120, Spotify switches to Track B at pos=21330, speed=0.948
      // `current` flips atomically to Track B in the EXACT same frame `transition.status` becomes `'active'`.
      handleSpotifyPlayerState({
        timestamp: '1007120',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '280890',
        playback_speed: 0.948,
        playback_id: 'pb-B',
        track: { uri: 'spotify:track:888', metadata: { ...BLEND_IN_META, duration: '291556' } },
        next_tracks: []
      })

      state = applicationStore.getState()
      expect(state.current?.uri).toBe('spotify:track:888')
      expect(state.previous).toHaveLength(1)
      expect(state.previous[0].uri).toBe('spotify:track:1337')
      expect(state.transition?.status).toBe('active')
      if (state.transition?.status === 'active') {
        expect(state.transition.kind).toBe('mix')
        expect(state.transition.elapsedMs).toBe(0)
        expect(state.transition.durationMs).toBe(15000)
        expect(state.transition.handoffMs).toBe(7500)
        expect(state.transition.from.uri).toBe('spotify:track:1337')
        expect(state.transition.to.uri).toBe('spotify:track:888')
        expect(state.transition.fromTiming).toEqual({
          positionMs: 227120,
          durationMs: 242120,
          playbackSpeed: 1
        })
        expect(state.transition.toTiming).toEqual({
          positionMs: 21330,
          durationMs: 280890,
          playbackSpeed: 0.948
        })
      }

      // First healthy snapshot containing Track B MUST already have `transitionStatus === 'active'`
      const firstTrackB = healthySnapshots.find((s) => s.currentUri === 'spotify:track:888')
      expect(firstTrackB).toEqual({ currentUri: 'spotify:track:888', transitionStatus: 'active' })

      // 3. Canvas for Track B arrives 100ms in -> updates both `current.canvas` and `transition.to.canvas`
      vi.advanceTimersByTime(100)
      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: 'spotify:track:888',
        canvas: {
          fileId: 'c888',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:888',
          url: 'https://canvaz.scdn.co/888.mp4'
        }
      })
      state = applicationStore.getState()
      expect(state.current?.type === 'track' && state.current.canvas).toBe(
        'https://canvaz.scdn.co/888.mp4'
      )
      expect(
        state.transition?.status === 'active' &&
          state.transition.to.type === 'track' &&
          state.transition.to.canvas
      ).toBe('https://canvaz.scdn.co/888.mp4')

      // 4. At T0 + 7500ms (handoff), both decks & transition progress stay exact to the ms
      const atHandoff = 1007120 + 7500
      const handoffFrame = getPlaybackFrame(state, atHandoff)
      expect(getPositionMs(state, atHandoff)).toBeCloseTo(21330 + 7500 * 0.948, 3)
      expect(handoffFrame.transition?.fromPositionMs).toBeCloseTo(227120 + 7500, 3)
      expect(handoffFrame.transition?.toPositionMs).toBeCloseTo(21330 + 7500 * 0.948, 3)
      expect(handoffFrame.transition?.progress).toBeCloseTo(0.5, 4)

      // 5. Mid-transition /melody/v1/time clock offset adjustment shifts cleanly with ZERO jump
      applicationStore.setState({ systemClockOffset: 20 })
      state = applicationStore.getState()
      expect(state.lastUpdatedAt).toBe(1007140)
      expect(getPlaybackFrame(state, 1007140 + 7500).transition?.progress).toBeCloseTo(0.5, 4)

      // 6. Advance remaining 14900ms -> active transition finishes cleanly
      vi.advanceTimersByTime(14900)
      state = applicationStore.getState()
      expect(state.current?.uri).toBe('spotify:track:888')
      expect(state.transition).toBeNull()
    }
  )

  spotiTest(
    'handles mid-fade pause/resume and cancels active transition on manual scrub or skip',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        timestamp: '1000000',
        is_paused: false,
        position_as_of_timestamp: '226000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'pb-A',
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })

      // Start 15s fade -> current flips atomically to Track B with active transition
      handleSpotifyPlayerState({
        timestamp: '1001120',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '280890',
        playback_speed: 0.948,
        playback_id: 'pb-B',
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META },
        next_tracks: []
      })
      expect(applicationStore.getState().current?.uri).toBe('spotify:track:888')
      expect(applicationStore.getState().transition?.status).toBe('active')

      // Pause 3s into fade -> freezes elapsedMs at 3000ms and clears end timer
      handleSpotifyPlayerState({
        timestamp: '1004120',
        is_paused: true,
        position_as_of_timestamp: '24174',
        duration: '280890',
        playback_speed: 0,
        playback_id: 'pb-B',
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META }
      })
      const pausedState = applicationStore.getState()
      expect(pausedState.isPlaying).toBe(false)
      expect(pausedState.transition?.status === 'active' && pausedState.transition.elapsedMs).toBe(
        3000
      )

      // Advancing 20s while paused must NOT clear the active transition
      vi.advanceTimersByTime(20_000)
      expect(applicationStore.getState().transition?.status).toBe('active')

      // Resume -> needs 12000ms remaining to complete
      handleSpotifyPlayerState({
        timestamp: '1024120',
        is_paused: false,
        position_as_of_timestamp: '24174',
        duration: '280890',
        playback_speed: 0.948,
        playback_id: 'pb-B',
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META }
      })
      vi.advanceTimersByTime(5_000)
      expect(applicationStore.getState().transition?.status).toBe('active')

      // Manual scrub to 0ms inside Track B -> immediately cancels active transition
      handleSpotifyPlayerState({
        timestamp: '1029120',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '280890',
        playback_speed: 1,
        playback_id: 'pb-B',
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META }
      })
      expect(applicationStore.getState().transition).toBeNull()
      expect(applicationStore.getState().positionMs).toBe(0)
    }
  )

  spotiTest(
    'supports regular Crossfade (upcoming -> atomic active -> next upcoming) and rejects mid-song skips & tiny codec diffs',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // 1. Track A with 5000ms Crossfade (meta.duration=174880, duration=169880)
      handleSpotifyPlayerState({
        timestamp: '2000000',
        is_paused: false,
        position_as_of_timestamp: '168880',
        duration: '169880',
        playback_speed: 1,
        playback_id: 'cf-A',
        track: { uri: 'spotify:track:1337', metadata: { duration: '174880' } },
        next_tracks: [{ uri: 'spotify:track:888' }]
      })
      let state = applicationStore.getState()
      expect(state.transition).toMatchObject({
        status: 'upcoming',
        kind: 'crossfade',
        startsAtMs: 169880,
        durationMs: 5000,
        handoffMs: 2500,
        curves: null
      })

      // 2. Natural crossfade 1s later into Track B at pos=0 -> flips atomically to Track B with active transition
      handleSpotifyPlayerState({
        timestamp: '2001000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '165093',
        playback_speed: 1,
        playback_id: 'cf-B',
        track: { uri: 'spotify:track:888', metadata: { duration: '170093' } },
        next_tracks: [{ uri: 'spotify:track:1337' }]
      })
      state = applicationStore.getState()
      expect(state.current?.uri).toBe('spotify:track:888')
      expect(state.transition).toMatchObject({
        status: 'active',
        kind: 'crossfade',
        durationMs: 5000,
        handoffMs: 2500,
        from: { uri: 'spotify:track:1337' },
        to: { uri: 'spotify:track:888' },
        curves: null
      })

      // 3. End at 5000ms -> immediately schedules upcoming crossfade into Track A
      vi.advanceTimersByTime(5000)
      expect(applicationStore.getState().transition).toMatchObject({
        status: 'upcoming',
        kind: 'crossfade',
        startsAtMs: 165093,
        durationMs: 5000,
        to: { uri: 'spotify:track:1337' }
      })

      // 4. Mid-song manual skip (pos=5000 << 165093) must NOT trigger a fake crossfade
      handleSpotifyPlayerState({
        timestamp: '2010000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '169880',
        playback_speed: 1,
        playback_id: 'cf-skip',
        track: { uri: 'spotify:track:1337', metadata: { duration: '170000' } }, // 120ms rounding diff (< 500ms)
        next_tracks: [{ uri: 'spotify:track:888' }]
      })
      expect(applicationStore.getState().current?.uri).toBe('spotify:track:1337')
      expect(applicationStore.getState().transition).toBeNull()
    }
  )

  spotiTest(
    'guarantees current does not flip until Track B resolves alongside active transition (even 90ms late)',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const healthyEvents: Array<{ currentUri: string | null; transitionStatus: string | null }> =
        []
      applicationStore.subscribe((s) => {
        if (s.isStateHealthy) {
          healthyEvents.push({
            currentUri: s.current?.uri ?? null,
            transitionStatus: s.transition?.status ?? null
          })
        }
      })

      // Load ONLY track 1337 first (888 is NOT in trackMap yet!)
      handleSpotifyTrackDataV1([trackData[0]])
      handleSpotifyPlayerState({
        timestamp: '3000000',
        is_paused: false,
        position_as_of_timestamp: '10000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'late-A',
        options: { shuffling_context: false, repeating_context: false, repeating_track: true },
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })
      // repeatMode === 'track' suppresses upcoming transition
      expect(applicationStore.getState().transition).toBeNull()

      const eventsBeforeFade = healthyEvents.length

      // Track B starts Mix fade BEFORE its track metadata has arrived
      handleSpotifyPlayerState({
        timestamp: '3217120',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '280890',
        playback_speed: 0.948,
        playback_id: 'late-B',
        options: { shuffling_context: false, repeating_context: false, repeating_track: false },
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META }
      })
      // Held silently: `isStateHealthy === false`, `current` still Track A, ZERO healthy events emitted!
      expect(applicationStore.getState().isStateHealthy).toBe(false)
      expect(applicationStore.getState().current?.uri).toBe('spotify:track:1337')
      expect(healthyEvents.length).toBe(eventsBeforeFade)

      // 90ms later Track B metadata arrives -> publishes `current = Track B` AND `transition = active` atomically!
      vi.advanceTimersByTime(90)
      handleSpotifyTrackDataV1([trackData[1]])
      const state = applicationStore.getState()
      expect(state.isStateHealthy).toBe(true)
      expect(state.current?.uri).toBe('spotify:track:888')
      expect(state.transition).toMatchObject({
        status: 'active',
        kind: 'mix',
        from: { uri: 'spotify:track:1337' },
        to: { uri: 'spotify:track:888', name: '888 Track' }
      })
      expect(healthyEvents.at(-1)).toEqual({
        currentUri: 'spotify:track:888',
        transitionStatus: 'active'
      })
    }
  )

  spotiTest('diffUserState returns minimal top-level patch and null when unchanged', async () => {
    const { diffUserState } = await import('../web-widget')
    const base = {
      schemaVersion: 3 as const,
      isPlaying: true,
      isTransitionPreview: false,
      shuffleMode: 'off' as const,
      repeatMode: 'off' as const,
      restrictions: {
        disallowSeeking: false,
        disallowTogglingShuffle: false,
        disallowSmartShuffle: false,
        disallowTogglingRepeatContext: false,
        disallowTogglingRepeatTrack: false,
        disallowAddToQueue: false,
        disallowSetQueue: false
      },
      positionMs: 1000,
      durationMs: 200000,
      playbackSpeed: 1,
      lastUpdatedAt: 5000,
      context: null,
      device: null,
      current: null,
      transition: null,
      queue: [],
      previous: []
    }
    expect(diffUserState(base, { ...base })).toBeNull()
    expect(
      diffUserState(base, { ...base, positionMs: 2000, playbackSpeed: 0.973, lastUpdatedAt: 6000 })
    ).toEqual({
      positionMs: 2000,
      playbackSpeed: 0.973,
      lastUpdatedAt: 6000
    })
  })

  spotiTest(
    'populates queue[].transitionIn across Mix chains and inferred Crossfade queues',
    async ({ trackData }) => {
      await import('./index')
      const { applicationStore } = await import('../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('./api-handlers')

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyTrackDataV1([
        {
          uri: 'spotify:track:999',
          name: '999 Track',
          album: { uri: 'spotify:album:888', name: '888 Album', images: [] },
          artists: [{ uri: 'spotify:artist:888', name: '888 Artist' }]
        },
        {
          uri: 'spotify:track:1000',
          name: '1000 Track',
          album: { uri: 'spotify:album:1000', name: '1000 Album', images: [] },
          artists: [{ uri: 'spotify:artist:1000', name: '1000 Artist' }]
        }
      ])

      // 1. Mix mode: per-track exact transitionIn down the whole queue
      handleSpotifyPlayerState({
        timestamp: '5000000',
        is_paused: false,
        position_as_of_timestamp: '10000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'mix-chain-A',
        options: { shuffling_context: false, repeating_context: false, repeating_track: false },
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [
          {
            uri: 'spotify:track:888',
            metadata: {
              ...BLEND_IN_META,
              'audio.fade_out_start_time': '280890',
              'audio.fade_out_duration': '7110'
            }
          },
          {
            uri: 'spotify:track:999',
            metadata: {
              'audio.fade_overlap': '7110',
              'audio.fade_in_start_time': '2593',
              'audio.fade_in_duration': '7499'
            }
          }
        ]
      })

      const mixQueue = applicationStore.getState().queue
      expect(mixQueue).toHaveLength(2)
      expect(mixQueue[0].transitionIn).toEqual({
        kind: 'mix',
        startsAtMs: 227120,
        durationMs: 15000,
        handoffMs: 7500
      })
      expect(mixQueue[1].transitionIn).toEqual({
        kind: 'mix',
        startsAtMs: 280890,
        durationMs: 7110,
        handoffMs: 3555
      })

      // 2. Regular Crossfade: exact queue[0], skips consecutive same-album (888 -> 999),
      //    infers crossfade for different-album (999 -> 1000).
      handleSpotifyPlayerState({
        timestamp: '5100000',
        is_paused: false,
        position_as_of_timestamp: '10000',
        duration: '169880',
        playback_speed: 1,
        playback_id: 'xfade-chain-A',
        options: { shuffling_context: false, repeating_context: false, repeating_track: false },
        track: { uri: 'spotify:track:1337', metadata: { duration: '174880' } },
        next_tracks: [
          { uri: 'spotify:track:888', metadata: {} },
          { uri: 'spotify:track:999', metadata: {} },
          { uri: 'spotify:track:1000', metadata: {} }
        ]
      })

      const xfadeQueue = applicationStore.getState().queue
      expect(xfadeQueue).toHaveLength(3)
      expect(xfadeQueue[0].transitionIn).toEqual({
        kind: 'crossfade',
        startsAtMs: 169880,
        durationMs: 5000,
        handoffMs: 2500
      })
      // 888 and 999 share spotify:album:888 -> Spotify gapless playback (no crossfade)
      expect(xfadeQueue[1].transitionIn).toBeNull()
      // 999 -> 1000 are different albums -> inferred 5s crossfade
      expect(xfadeQueue[2].transitionIn).toEqual({
        kind: 'crossfade',
        startsAtMs: null,
        durationMs: 5000,
        handoffMs: 2500
      })
    }
  )

  spotiTest(
    'advances elapsedMs and fromTiming smoothly on mid-transition player_state updates and survives >2.5s clock offset shifts',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        timestamp: '1000000',
        is_paused: false,
        position_as_of_timestamp: '220000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'ramp-A',
        track: { uri: 'spotify:track:1337', metadata: { ...BLEND_OUT_META, duration: '266923' } },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })

      // Start 15s Mix at T0 = 1007120
      handleSpotifyPlayerState({
        timestamp: '1007120',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '280890',
        playback_speed: 0.948,
        playback_id: 'ramp-B',
        track: { uri: 'spotify:track:888', metadata: { ...BLEND_IN_META, duration: '291556' } },
        next_tracks: []
      })

      // T1 = +5000ms: Spotify sends a beatmatch speed ramp player_state update
      handleSpotifyPlayerState({
        timestamp: '1012120',
        is_paused: false,
        position_as_of_timestamp: '26070',
        duration: '280890',
        playback_speed: 0.973,
        playback_id: 'ramp-B',
        track: { uri: 'spotify:track:888', metadata: { ...BLEND_IN_META, duration: '291556' } },
        next_tracks: []
      })

      let state = applicationStore.getState()
      expect(state.transition?.status).toBe('active')
      if (state.transition?.status === 'active') {
        expect(state.transition.elapsedMs).toBe(5000)
        expect(state.transition.fromTiming.positionMs).toBe(232120)
        expect(state.transition.toTiming.positionMs).toBe(26070)
        expect(state.transition.toTiming.playbackSpeed).toBe(0.973)
      }

      // Large +4000ms systemClockOffset jump mid-transition must NOT cancel the transition
      applicationStore.setState({ systemClockOffset: 4000 })
      expect(applicationStore.getState().transition?.status).toBe('active')

      // T2 = +9000ms (+4000ms after T1): must stay active (not falsely cancelled as scrub)
      handleSpotifyPlayerState({
        timestamp: '1016120',
        is_paused: false,
        position_as_of_timestamp: '29962',
        duration: '280890',
        playback_speed: 1,
        playback_id: 'ramp-B',
        track: { uri: 'spotify:track:888', metadata: { ...BLEND_IN_META, duration: '291556' } },
        next_tracks: []
      })

      state = applicationStore.getState()
      expect(state.transition?.status).toBe('active')
      if (state.transition?.status === 'active') {
        expect(state.transition.elapsedMs).toBe(9000)
        expect(state.transition.fromTiming.positionMs).toBe(236120)
      }
    }
  )

  spotiTest(
    'suppresses false Mix/Crossfade transitions on manual skips, podcasts, ads, repeatMode=track, preview, and Mix outro trims; drops stale HTTP packets',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // 1. Track A at 0:10 (far from 227120 fade-out) manually skipped to Track B with fade_in_start_time=0 -> NO fake Mix
      handleSpotifyPlayerState({
        timestamp: '4000000',
        is_paused: false,
        position_as_of_timestamp: '10000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'skip-A',
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })
      handleSpotifyPlayerState({
        timestamp: '4001000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '280890',
        playback_speed: 1,
        playback_id: 'skip-B',
        track: {
          uri: 'spotify:track:888',
          metadata: {
            'audio.fade_overlap': '15000',
            'audio.fade_in_start_time': '0',
            duration: '291556'
          }
        },
        next_tracks: [{ uri: 'spotify:track:1337', metadata: {} }]
      })
      // Neither a fake active Mix nor a fake Crossfade from the 10666ms Mix outro trim!
      expect(applicationStore.getState().transition).toBeNull()

      // 2. Stale out-of-order HTTP /connect-state/v1 packet (older timestamp) is dropped
      handleSpotifyPlayerState(
        {
          timestamp: '4000000',
          is_paused: false,
          position_as_of_timestamp: '10000',
          duration: '227120',
          playback_speed: 1,
          playback_id: 'skip-A',
          track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META }
        },
        undefined,
        'http'
      )
      expect(applicationStore.getState().current?.uri).toBe('spotify:track:888')

      // 3. Podcast episode with DAI duration drift must NOT infer crossfade
      handleSpotifyPlayerState({
        timestamp: '4010000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '170000',
        playback_speed: 1,
        playback_id: 'ep-1',
        track: {
          uri: 'spotify:episode:ep1',
          metadata: { title: 'Ep 1', album_title: 'Podcast', duration: '175000' }
        },
        next_tracks: [{ uri: 'spotify:episode:ep2', metadata: { title: 'Ep 2' } }]
      })
      expect(applicationStore.getState().transition).toBeNull()

      // 4. playback_speed: null while playing must NOT freeze speed to 0
      handleSpotifyPlayerState({
        timestamp: '4011000',
        is_paused: false,
        position_as_of_timestamp: '1000',
        duration: '170000',
        playback_speed: null,
        playback_id: 'ep-1',
        context_uri: 'spotify:show:pod1',
        context_metadata: { title: 'Podcast' },
        track: {
          uri: 'spotify:episode:ep1',
          metadata: { title: 'Ep 1', album_title: 'Podcast' }
        }
      })
      expect(applicationStore.getState().playbackSpeed).toBe(1)

      // 5. Unchanged context preserves object reference across updates
      const ctxBefore = applicationStore.getState().context
      handleSpotifyPlayerState({
        timestamp: '4012000',
        is_paused: false,
        position_as_of_timestamp: '2000',
        duration: '170000',
        playback_speed: 1,
        playback_id: 'ep-1',
        context_uri: 'spotify:show:pod1',
        context_metadata: { title: 'Podcast' },
        track: {
          uri: 'spotify:episode:ep1',
          metadata: { title: 'Ep 1', album_title: 'Podcast' }
        }
      })
      expect(applicationStore.getState().context).toBe(ctxBefore)
    }
  )

  spotiTest(
    'resetPlaybackState clears active/upcoming transitions, playback fields, and previous tracker cleanly on logout',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { resetPlaybackState } = await import('./resolver')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        timestamp: '6000000',
        is_paused: false,
        position_as_of_timestamp: '10000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'logout-A',
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })
      expect(applicationStore.getState().transition?.status).toBe('upcoming')

      resetPlaybackState()
      const after = applicationStore.getState()
      expect(after.isLoggedIn).toBe(false)
      expect(after.isPlaying).toBe(false)
      expect(after.current).toBeNull()
      expect(after.transition).toBeNull()
      expect(after.queue).toEqual([])
      expect(after.context).toBeNull()
      expect(after.device).toBeNull()
      expect(after.positionMs).toBe(0)
      expect(after.durationMs).toBe(0)
    }
  )

  spotiTest(
    'does not push ghost previous[0] on late relinked track resolution and does not target next_tracks[1] when next_tracks[0] is unresolved',
    async ({ trackData }) => {
      vi.useFakeTimers()
      try {
        await import('./index')
        const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } =
          await import('./api-handlers')
        const { applicationStore } = await import('../state')

        // Play relinked track with fallback title BEFORE trackMap populates -> holds for V2 playing-id
        handleSpotifyPlayerState({
          timestamp: '7000000',
          is_paused: false,
          position_as_of_timestamp: '5000',
          duration: '169880',
          playback_speed: 1,
          playback_id: 'relink-1',
          track: {
            uri: 'spotify:track:playing-id',
            metadata: {
              title: '888 Track',
              requested_uri: 'spotify:track:888',
              duration: '174880'
            }
          },
          // next_tracks[0] is an unresolved delimiter, next_tracks[1] is track 1337
          next_tracks: [
            { uri: 'spotify:delimiter', metadata: {} },
            { uri: 'spotify:track:1337', metadata: { title: '1337 Track' } }
          ]
        })
        // Unresolved next_tracks[0] must NOT cause upcoming transition to target next_tracks[1]
        expect(applicationStore.getState().transition).toBeNull()
        expect(applicationStore.getState().isStateHealthy).toBe(false)

        // If V2 for playing-id never arrives within 2s, falls back cleanly to trackMap[requested_uri]
        // without pushing a ghost entry into previous[]
        handleSpotifyTrackDataV1(trackData)
        await vi.advanceTimersByTimeAsync(2_100)
        const state = applicationStore.getState()
        expect(state.isStateHealthy).toBe(true)
        expect(state.current?.uri).toBe('spotify:track:888')
        expect(state.previous).toHaveLength(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  spotiTest(
    'cancels active transition on combined scrub+resume, prevents short-crossfade re-detection loop, clears outgoing on bare pause, and preserves 0.5 handoff on flat curves',
    async ({ trackData }) => {
      vi.useFakeTimers()
      try {
        await import('./index')
        const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } =
          await import('./api-handlers')
        const { estimateHandoffRatio } = await import('./transition')
        const { resetPlaybackState } = await import('./resolver')
        const { applicationStore } = await import('../state')

        // Flat-plateau volume curves (e.g. Blend without EQ/filter) must return 0.5, not 0.01
        expect(
          estimateHandoffRatio({
            volume: {
              from: [
                { x: 0, y: 1 },
                { x: 0.99, y: 1 },
                { x: 1, y: 0 }
              ],
              to: [
                { x: 0, y: 0 },
                { x: 0.01, y: 1 },
                { x: 1, y: 1 }
              ]
            }
          })
        ).toBe(0.5)

        handleSpotifyTrackDataV1([trackData[0]]) // only Track A cached initially

        // Track A with short 1000ms crossfade
        handleSpotifyPlayerState({
          timestamp: '8000000',
          is_paused: false,
          position_as_of_timestamp: '168000',
          duration: '169000',
          playback_speed: 1,
          playback_id: 'pb-short-a',
          track: { uri: 'spotify:track:1337', metadata: { duration: '170000' } }
        })

        // Track B starts uncached (waitingForIncomingTrack = true) at 0ms
        handleSpotifyPlayerState({
          timestamp: '8001000',
          is_paused: false,
          position_as_of_timestamp: '0',
          duration: '200000',
          playback_speed: 1,
          playback_id: 'pb-short-b',
          track: { uri: 'spotify:track:888' }
        })

        // Advance past the 1000ms crossfade end BEFORE UNHEALTHY_FALLBACK_MS (2000ms)
        await vi.advanceTimersByTimeAsync(1100)
        // Now Track B metadata arrives at t + 1100ms -> must NOT re-detect an expired active transition
        handleSpotifyTrackDataV1([trackData[1]])
        expect(applicationStore.getState().transition).toBeNull()

        // Test combined scrub + resume during an active paused crossfade
        handleSpotifyPlayerState({
          timestamp: '8010000',
          is_paused: false,
          position_as_of_timestamp: '164000',
          duration: '165000',
          playback_speed: 1,
          playback_id: 'pb-scrub-a',
          track: { uri: 'spotify:track:1337', metadata: { duration: '170000' } }
        })
        handleSpotifyPlayerState({
          timestamp: '8011000',
          is_paused: false,
          position_as_of_timestamp: '1000', // late track start -> initialElapsedMs = 1000
          duration: '200000',
          playback_speed: 1,
          playback_id: 'pb-scrub-b',
          track: { uri: 'spotify:track:888' }
        })
        const activeStart = applicationStore.getState().transition
        expect(activeStart?.status).toBe('active')
        if (activeStart?.status === 'active') {
          expect(activeStart.elapsedMs).toBe(1000)
          expect(activeStart.fromTiming.positionMs).toBe(166000)
        }

        // Pause mid-transition
        handleSpotifyPlayerState({
          timestamp: '8012000',
          is_paused: true,
          position_as_of_timestamp: '2000',
          duration: '200000',
          playback_speed: 0,
          playback_id: 'pb-scrub-b',
          track: { uri: 'spotify:track:888' }
        })
        expect(applicationStore.getState().transition?.status).toBe('active')

        // Scrub + resume in a single packet -> MUST cancel active transition
        handleSpotifyPlayerState({
          timestamp: '8013000',
          is_paused: false,
          position_as_of_timestamp: '90000',
          duration: '200000',
          playback_speed: 1,
          playback_id: 'pb-scrub-b',
          track: { uri: 'spotify:track:888' }
        })
        expect(applicationStore.getState().transition).toBeNull()

        // Bare pause must clear lastCommittedOutgoing so a track started minutes later does not falsely crossfade
        handleSpotifyPlayerState({
          timestamp: '8020000',
          is_paused: false,
          position_as_of_timestamp: '50000',
          duration: '165000',
          playback_speed: 1,
          playback_id: 'pb-bare-a',
          track: { uri: 'spotify:track:1337', metadata: { duration: '170000' } }
        })
        handleSpotifyPlayerState({
          timestamp: '8021000',
          is_paused: true
        })
        handleSpotifyPlayerState({
          timestamp: '8200000',
          is_paused: false,
          position_as_of_timestamp: '0',
          duration: '200000',
          playback_speed: 1,
          playback_id: 'pb-bare-b',
          track: { uri: 'spotify:track:888' }
        })
        expect(applicationStore.getState().transition).toBeNull()

        // resetPlaybackState clears options, previous, and metadata caches
        applicationStore.setState({
          shuffleMode: 'smart',
          repeatMode: 'track',
          systemClockOffset: 250
        })
        resetPlaybackState()
        const afterReset = applicationStore.getState()
        expect(afterReset.shuffleMode).toBe('off')
        expect(afterReset.repeatMode).toBe('off')
        expect(afterReset.playbackSpeed).toBe(0)
        expect(afterReset.previous).toEqual([])
        expect(afterReset.trackMap).toEqual({})
        expect(afterReset.systemClockOffset).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    }
  )

  spotiTest(
    'parses expanded 0..1 Mix curves (eqMid, eqHigh, filterResonance, noise) and structured effects (echo, delay, reverb, roll) with unclamped ms values',
    async () => {
      const { parseTransitionCurves, parseTransitionEffects } = await import('./transition')
      const outMeta: Record<string, string> = {
        'audio.fade_out_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 1 },
              { x: 1, y: 0 }
            ]
          }
        ]),
        'audio.fade_out_eq_mid_gain_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.2 }
            ]
          }
        ]),
        'audio.fade_out_eq_high_gain_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.2 }
            ]
          }
        ]),
        'audio.fade_out_filter_resonance_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.5 }
            ]
          }
        ]),
        'audio.fade_out_noise_color_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0.5 },
              { x: 1, y: 0.83 }
            ]
          }
        ]),
        'audio.fade_out_echo_dry_wet_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 1, y: 0.5 }
            ]
          }
        ]),
        'audio.fade_out_echo_feedback_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0.67 },
              { x: 1, y: 0.67 }
            ]
          }
        ]),
        'audio.fade_out_echo_delay_time_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 236.09375 },
              { x: 1, y: 236.09375 }
            ]
          }
        ]),
        'audio.fade_out_delay_dry_wet_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 1, y: 0.5 }
            ]
          }
        ]),
        'audio.fade_out_delay_delay_time_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 172.41 },
              { x: 1, y: 172.41 }
            ]
          }
        ]),
        'audio.fade_out_reverb_dry_wet_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 0 },
              { x: 1, y: 0.5 }
            ]
          }
        ]),
        'audio.fade_out_reverb_decay_time_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 7260 },
              { x: 1, y: 7260 }
            ]
          }
        ]),
        'audio.fade_out_roll_time_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 5517 },
              { x: 1, y: 5517 }
            ]
          }
        ])
      }

      const curves = parseTransitionCurves(outMeta, {})
      expect(curves).not.toBeNull()
      expect(curves?.eqLow).toBeUndefined()
      expect(curves?.eqMid?.from?.[1]?.y).toBe(0.2)
      expect(curves?.eqHigh?.from?.[1]?.y).toBe(0.2)
      expect(curves?.filterResonance?.from?.[0]?.y).toBe(0.5)
      expect(curves?.noise?.from?.[1]?.y).toBe(0.83)

      const effects = parseTransitionEffects(outMeta, {})
      expect(effects?.echo?.dryWet?.from?.[1]?.y).toBe(0.5)
      expect(effects?.echo?.feedback?.from?.[0]?.y).toBe(0.67)
      expect(effects?.echo?.delayTimeMs?.from?.[0]?.y).toBe(236.0938)
      expect(effects?.delay?.delayTimeMs?.from?.[0]?.y).toBe(172.41)
      expect(effects?.reverb?.decayTimeMs?.from?.[0]?.y).toBe(7260)
      expect(effects?.roll?.timeMs?.from?.[0]?.y).toBe(5517)
    }
  )

  spotiTest(
    'supports Mix Editor preview -> preview transitions with live effects while isolating normal playback and suppressing previous[]',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // 1. Normal Track A playing first
      handleSpotifyPlayerState({
        timestamp: '9000000',
        is_paused: false,
        position_as_of_timestamp: '226000',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'norm-A',
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [{ uri: 'spotify:track:888', metadata: BLEND_IN_META }]
      })
      expect(applicationStore.getState().transition?.status).toBe('upcoming')

      // 2. Enter Mix Editor preview on Track A (3s before fade_out_start_time) -> must NOT trigger active from norm-A,
      //    publishes upcoming preview transition, and does NOT push norm-A into previous[]
      const previewOutMeta = {
        ...BLEND_OUT_META,
        is_transition_preview: 'true',
        'audio.fade_out_roll_time_curves': JSON.stringify([
          {
            start_point: 0,
            end_point: 1,
            fade_curve: [
              { x: 0, y: 5517 },
              { x: 1, y: 5517 }
            ]
          }
        ])
      }
      const previewInMeta = {
        ...BLEND_IN_META,
        is_transition_preview: 'true'
      }
      handleSpotifyPlayerState({
        timestamp: '9001000',
        is_paused: false,
        position_as_of_timestamp: '224120',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'prev-A-1',
        track: { uri: 'spotify:track:1337', metadata: previewOutMeta },
        next_tracks: [{ uri: 'spotify:track:888', metadata: previewInMeta }]
      })
      const previewUpcoming = applicationStore.getState().transition
      expect(previewUpcoming?.status).toBe('upcoming')
      expect(previewUpcoming?.effects?.roll?.timeMs?.from?.[0]?.y).toBe(5517)
      expect(applicationStore.getState().previous).toHaveLength(0)

      // 3. 3s later, preview Track B enters at fade_in_start_time -> triggers active Mix transition!
      handleSpotifyPlayerState({
        timestamp: '9004000',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '244600',
        playback_speed: 1.008,
        playback_id: 'prev-B-1',
        track: { uri: 'spotify:track:888', metadata: previewInMeta },
        // Spotify puts a non-preview playlist track in next_tracks[0] for preview Track B
        next_tracks: [{ uri: 'spotify:track:1337', metadata: { 'audio.fade_overlap': '30720' } }]
      })
      const previewActive = applicationStore.getState().transition
      expect(previewActive?.status).toBe('active')
      expect(previewActive?.kind).toBe('mix')
      expect(previewActive?.effects?.roll?.timeMs?.from?.[0]?.y).toBe(5517)
      expect(applicationStore.getState().previous).toHaveLength(0)

      // 4. Restarting preview mid-overlap cancels active cleanly and returns to upcoming
      handleSpotifyPlayerState({
        timestamp: '9006000',
        is_paused: false,
        position_as_of_timestamp: '224120',
        duration: '227120',
        playback_speed: 1,
        playback_id: 'prev-A-2',
        track: { uri: 'spotify:track:1337', metadata: previewOutMeta },
        next_tracks: [{ uri: 'spotify:track:888', metadata: previewInMeta }]
      })
      expect(applicationStore.getState().transition?.status).toBe('upcoming')

      // 5. Exiting Mix Editor straight back to a normal track carrying fade_overlap must NOT bridge preview -> normal
      handleSpotifyPlayerState({
        timestamp: '9009000',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '244600',
        playback_speed: 1,
        playback_id: 'norm-B-exit',
        track: { uri: 'spotify:track:888', metadata: BLEND_IN_META },
        next_tracks: []
      })
      // norm-A was 9s ago (226000 + 9000 >= fadeOutStartMs), wait — check specifically that preview -> normal
      // does not use previewOutMeta's roll effect!
      expect(applicationStore.getState().transition?.effects).toBeNull()
    }
  )

  spotiTest(
    'holds active Mix transition until cold relinked V2 playingUri resolves, publishes Release B atomically, and attaches late canvas',
    async ({ trackData }) => {
      await import('./index')
      const {
        handleSpotifyCanvasData,
        handleSpotifyPlayerState,
        handleSpotifyTrackDataV1,
        handleSpotifyTrackDataV2
      } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const requestedUri = 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
      const playingUri = 'spotify:track:76nVSbl4LfZVALNIJ2sm3q'

      handleSpotifyTrackDataV1([trackData[0]])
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

      // Track A approaching Mix fade-out with relinked Track B queued next
      handleSpotifyPlayerState({
        timestamp: '10000000',
        is_paused: false,
        position_as_of_timestamp: '220000',
        duration: '234000',
        playback_speed: 1,
        playback_id: 'mix-relink-a',
        track: { uri: 'spotify:track:1337', metadata: BLEND_OUT_META },
        next_tracks: [
          {
            uri: playingUri,
            metadata: { ...BLEND_IN_META, requested_uri: requestedUri }
          }
        ]
      })
      expect(applicationStore.getState().transition?.status).toBe('upcoming')

      // Track B enters Mix overlap while playingUri is still cold -> held atomically (`isStateHealthy: false`)
      handleSpotifyPlayerState({
        timestamp: '10006000',
        is_paused: false,
        position_as_of_timestamp: '21330',
        duration: '326387',
        playback_speed: 1,
        playback_id: 'mix-relink-b',
        track: {
          uri: playingUri,
          metadata: { ...BLEND_IN_META, requested_uri: requestedUri }
        },
        next_tracks: []
      })
      expect(applicationStore.getState().isStateHealthy).toBe(false)
      expect(applicationStore.getState().transition?.status).toBe('upcoming')
      expect(applicationStore.getState().current?.uri).toBe('spotify:track:1337')

      // +120ms later: V2 returns playingUri (Release B) -> transition atomically becomes `active` on Release B!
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

      const activeAfterV2 = applicationStore.getState().transition
      expect(applicationStore.getState().isStateHealthy).toBe(true)
      expect(activeAfterV2?.status).toBe('active')
      expect(activeAfterV2?.to.uri).toBe(playingUri)
      expect(applicationStore.getState().current?.uri).toBe(playingUri)

      // Late Canvas keyed under playingUri still enriches active transition.to live
      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: playingUri,
        canvas: {
          fileId: 'c-mix-krack',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:mix-krack',
          url: 'https://canvaz.scdn.co/mix-krack.mp4'
        }
      })
      const activeAfterCanvas = applicationStore.getState().transition
      expect(activeAfterCanvas?.status).toBe('active')
      expect(activeAfterCanvas?.to.uri).toBe(playingUri)
      expect(
        activeAfterCanvas?.status === 'active' && activeAfterCanvas.to.type === 'track'
          ? activeAfterCanvas.to.canvas
          : null
      ).toBe('https://canvaz.scdn.co/mix-krack.mp4')
    }
  )

  spotiTest(
    'v3 transitions: divides overlap by incomingSpeed, guards fade_out_duration === 0, computes queue[1..].transitionIn.startsAtMs for Crossfade, and exposes Mix alignment cue fields',
    async () => {
      await import('./resolver')
      const { applicationStore } = await import('../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { detectIncomingTransition } = await import('./transition')

      // 1. detectIncomingTransition divides by incomingSpeed on beatmatched Mix & guards fade_out_duration === '0'
      const trackA = {
        type: 'track' as const,
        uri: 'spotify:track:a',
        name: 'Track A',
        durationMs: 200_000,
        uid: 'ua',
        source: 'context' as const,
        playbackId: 'pb-a',
        isLocal: false,
        isExplicit: false,
        canvas: null,
        images: null,
        album: { uri: null, name: 'A', images: null },
        artists: []
      }
      const zeroFade = detectIncomingTransition({
        outgoing: {
          playbackId: 'pb-a',
          rawTrackUri: 'spotify:track:a',
          current: trackA,
          isPlaying: true,
          positionMs: 199_900,
          durationMs: 200_000,
          metaDurationMs: 200_000,
          playbackSpeed: 1,
          lastUpdatedAt: 1000,
          serverLastUpdatedAt: 1000,
          metadata: { 'audio.fade_out_duration': '0' },
          isPreview: false
        },
        incomingPlaybackId: 'pb-b0',
        incomingTrackUri: 'spotify:track:b',
        incomingMetadata: { 'audio.fade_overlap': '10000' },
        incomingPositionMs: 0,
        incomingIsPlaying: true,
        incomingPlaybackSpeed: 1,
        incomingAnchorAt: 1100,
        incomingServerAnchorAt: 1100
      })
      expect(zeroFade).toBeNull()

      const speedDivided = detectIncomingTransition({
        outgoing: {
          playbackId: 'pb-a',
          rawTrackUri: 'spotify:track:a',
          current: trackA,
          isPlaying: true,
          positionMs: 185_000,
          durationMs: 185_000,
          metaDurationMs: 200_000,
          playbackSpeed: 1,
          lastUpdatedAt: 1000,
          serverLastUpdatedAt: 1000,
          metadata: { 'audio.fade_out_duration': '15000', 'audio.fade_out_start_time': '185000' },
          isPreview: false
        },
        incomingPlaybackId: 'pb-b1',
        incomingTrackUri: 'spotify:track:b',
        incomingMetadata: {
          'audio.fade_in_start_time': '2000',
          'audio.fade_overlap': '15000',
          'audio.fade_in_curves': JSON.stringify([{ start_point: 0, end_point: 1, fade_curve: [] }])
        },
        incomingPositionMs: 3000, // 1000 audio ms past fade_in_start_time at 0.5x speed = 2000 wall-clock ms!
        incomingIsPlaying: true,
        incomingPlaybackSpeed: 0.5,
        incomingAnchorAt: 1000,
        incomingServerAnchorAt: 1000
      })
      expect(speedDivided).not.toBeNull()
      expect(speedDivided?.initialElapsedMs).toBe(2_000)

      // Crossfade also divides initialElapsedMs by incomingSpeed
      const crossfadeSpeedDivided = detectIncomingTransition({
        outgoing: {
          playbackId: 'pb-a',
          rawTrackUri: 'spotify:track:a',
          current: trackA,
          isPlaying: true,
          positionMs: 195_000,
          durationMs: 195_000,
          metaDurationMs: 200_000,
          playbackSpeed: 1,
          lastUpdatedAt: 1000,
          serverLastUpdatedAt: 1000,
          metadata: {},
          isPreview: false
        },
        incomingPlaybackId: 'pb-b2',
        incomingTrackUri: 'spotify:track:b',
        incomingMetadata: {},
        incomingPositionMs: 1000, // 1000 audio ms at 2x speed = 500 wall-clock ms!
        incomingIsPlaying: true,
        incomingPlaybackSpeed: 2,
        incomingAnchorAt: 1000,
        incomingServerAnchorAt: 1000
      })
      expect(crossfadeSpeedDivided).not.toBeNull()
      expect(crossfadeSpeedDivided?.kind).toBe('crossfade')
      expect(crossfadeSpeedDivided?.initialElapsedMs).toBe(500)

      // 2. Crossfade queue[1].transitionIn.startsAtMs is computed from queue[0].durationMs!
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:cf0',
          name: 'CF 0',
          duration: { totalMilliseconds: 180_000 },
          albumOfTrack: { uri: 'spotify:album:cf0', name: 'CF 0', coverArt: { sources: [] } },
          artists: { items: [{ uri: 'spotify:artist:cf', profile: { name: 'CF' } }] }
        },
        {
          uri: 'spotify:track:cf1',
          name: 'CF 1',
          duration: { totalMilliseconds: 200_000 },
          albumOfTrack: { uri: 'spotify:album:cf1', name: 'CF 1', coverArt: { sources: [] } },
          artists: { items: [{ uri: 'spotify:artist:cf', profile: { name: 'CF' } }] }
        },
        {
          uri: 'spotify:track:cf2',
          name: 'CF 2',
          duration: { totalMilliseconds: 220_000 },
          albumOfTrack: { uri: 'spotify:album:cf2', name: 'CF 2', coverArt: { sources: [] } },
          artists: { items: [{ uri: 'spotify:artist:cf', profile: { name: 'CF' } }] }
        }
      ])

      handleSpotifyPlayerState({
        timestamp: '100000',
        is_paused: false,
        position_as_of_timestamp: '1000',
        duration: '175000', // 180s - 5s crossfade
        playback_speed: 1,
        playback_id: 'pb-cf0',
        track: {
          uri: 'spotify:track:cf0',
          metadata: { duration: '180000' }
        },
        next_tracks: [
          { uri: 'spotify:track:cf1', metadata: {} },
          { uri: 'spotify:track:cf2', metadata: {} }
        ]
      })
      const cfState = applicationStore.getState()
      expect(cfState.queue[0].transitionIn).toEqual({
        kind: 'crossfade',
        startsAtMs: 175_000,
        durationMs: 5_000,
        handoffMs: 2_500
      })
      // queue[1].transitionIn.startsAtMs = 200_000 - 5_000 = 195_000!
      expect(cfState.queue[1].transitionIn).toEqual({
        kind: 'crossfade',
        startsAtMs: 195_000,
        durationMs: 5_000,
        handoffMs: 2_500
      })

      // 3. Mix upcoming transition exposes alignment cue fields (fromFadeDurationMs, toStartMs, toFadeDurationMs)
      handleSpotifyPlayerState({
        timestamp: '110000',
        is_paused: false,
        position_as_of_timestamp: '5000',
        duration: '165000',
        playback_speed: 1,
        playback_id: 'pb-mix-cue',
        track: {
          uri: 'spotify:track:cf0',
          metadata: {
            duration: '180000',
            'audio.fade_out_duration': '15000',
            'audio.fade_out_curves': JSON.stringify([
              { start_point: 0, end_point: 1, fade_curve: [] }
            ])
          }
        },
        next_tracks: [
          {
            uri: 'spotify:track:cf1',
            metadata: {
              'audio.fade_overlap': '15000',
              'audio.fade_in_start_time': '4000',
              'audio.fade_in_duration': '12000',
              'audio.fade_in_curves': JSON.stringify([
                { start_point: 0, end_point: 1, fade_curve: [] }
              ])
            }
          }
        ]
      })
      const mixState = applicationStore.getState()
      expect(mixState.transition?.status).toBe('upcoming')
      if (mixState.transition?.status === 'upcoming') {
        expect(mixState.transition.fromFadeDurationMs).toBe(15_000)
        expect(mixState.transition.toStartMs).toBe(4_000)
        expect(mixState.transition.toFadeDurationMs).toBe(12_000)
      }
    }
  )
})
