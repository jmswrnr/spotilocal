import { spotiTest } from '../test/custom-test'

import fs from 'node:fs/promises'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { DEFAULT_USER_SETTINGS } from '../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

test('Handle Spotify player state update', async () => {
  await import('./index')
  const { handleSpotifyPlayerState } = await import('./api-handlers')
  const { applicationStore } = await import('../state')
  const initState = applicationStore.getState()
  expect(initState.isPlaying).toBe(false)
  applicationStore.setState({
    userSettings: {
      ...DEFAULT_USER_SETTINGS,
      emptyFilesWhenPaused: false
    }
  })
  handleSpotifyPlayerState({
    timestamp: '1719432114603',
    is_paused: false,
    position_as_of_timestamp: '1337',
    duration: '2000',
    track: {
      uri: 'spotify:track:1337',
      metadata: {
        image_small_url: 'spotify:image:small',
        image_url: 'spotify:image:medium',
        image_large_url: 'spotify:image:large'
      }
    }
  })
  const playingState = applicationStore.getState()
  expect(playingState.isPlaying).toBe(true)
  expect(playingState.positionMs).toBe(1337)
  expect(playingState.durationMs).toBe(2000)
  expect(playingState.lastUpdatedAt).toBe(1719432114603)
  expect(playingState.currentTrackUri).toBe('spotify:track:1337')
  expect(playingState.imageUriUrlMap).toMatchInlineSnapshot(`
    {
      "spotify:track:1337": {
        "large": "https://i.scdn.co/image/large",
        "medium": "https://i.scdn.co/image/medium",
        "small": "https://i.scdn.co/image/small",
      },
    }
  `)
  handleSpotifyPlayerState({
    timestamp: '1719432114604',
    is_paused: true,
    position_as_of_timestamp: '0',
    duration: '0'
  })
  const pausedState = applicationStore.getState()
  expect(pausedState.isPlaying).toBe(false)
  expect(pausedState.currentTrackUri).toBe(undefined)
})

describe('Handle Spotify track data', async () => {
  spotiTest(
    'Writes files',
    async ({
      trackData,
      expected1337TrackFileWrites,
      expectBlankTextFilesWrites,
      state1337TrackPlaying,
      state1337TrackPaused
    }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1: handleSpotifyTrackData, handleSpotifyPlayerState } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')
      handleSpotifyTrackData(trackData)
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveTextFiles: true,
          saveMediumImage: true
        }
      })

      vi.clearAllMocks()
      handleSpotifyPlayerState(state1337TrackPlaying)
      await expected1337TrackFileWrites()
      expect(fs.writeFile).toBeCalledTimes(5)

      vi.clearAllMocks()
      handleSpotifyPlayerState(state1337TrackPaused)
      await expectBlankTextFilesWrites()
      expect(fs.writeFile).toBeCalledTimes(5)
    }
  )

  spotiTest('Updates state', async ({ trackData }) => {
    await import('./index')
    const { handleSpotifyTrackDataV1: handleSpotifyTrackData } = await import('./api-handlers')
    const { applicationStore } = await import('../state')
    handleSpotifyTrackData(trackData)
    applicationStore.setState({
      userSettings: DEFAULT_USER_SETTINGS
    })
    vi.clearAllMocks()
    const newState = applicationStore.getState()
    expect(newState.trackMap).toMatchInlineSnapshot(`
      {
        "spotify:track:1234": {
          "albumUri": "spotify:album:888",
          "artistUris": [
            "spotify:artist:888",
          ],
          "linkedFromUri": "spotify:track:1234",
          "name": "888 Track",
          "uri": "spotify:track:888",
        },
        "spotify:track:1337": {
          "albumUri": "spotify:album:1337",
          "artistUris": [
            "spotify:artist:1337",
          ],
          "name": "1337 Track",
          "uri": "spotify:track:1337",
        },
        "spotify:track:888": {
          "albumUri": "spotify:album:888",
          "artistUris": [
            "spotify:artist:888",
          ],
          "linkedFromUri": "spotify:track:1234",
          "name": "888 Track",
          "uri": "spotify:track:888",
        },
      }
    `)
    expect(newState.artistMap).toMatchInlineSnapshot(`
      {
        "spotify:artist:1337": {
          "name": "1337 Artist",
          "uri": "spotify:artist:1337",
        },
        "spotify:artist:888": {
          "name": "888 Artist",
          "uri": "spotify:artist:888",
        },
      }
    `)
    expect(newState.albumMap).toMatchInlineSnapshot(`
      {
        "spotify:album:1337": {
          "name": "1337 Album",
          "uri": "spotify:album:1337",
        },
        "spotify:album:888": {
          "name": "888 Album",
          "uri": "spotify:album:888",
        },
      }
    `)
    expect(newState.imageUriUrlMap).toMatchInlineSnapshot(`
      {
        "spotify:album:1337": {
          "large": "https://i.scdn.co/image/1337-640-test-image",
          "medium": "https://i.scdn.co/image/1337-300-test-image",
          "small": "https://i.scdn.co/image/1337-64-test-image",
        },
        "spotify:album:888": {
          "large": "https://i.scdn.co/image/1337-320-test-image",
          "medium": "https://i.scdn.co/image/1337-150-test-image",
          "small": "https://i.scdn.co/image/1337-32-test-image",
        },
      }
    `)
  })
})

describe('player_state source ordering and proto3 edge cases', () => {
  spotiTest(
    'accepts live ws pushes with slightly earlier timestamps while dropping stale http responses',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // Initial WS update at server timestamp 5000
      handleSpotifyPlayerState(
        {
          timestamp: '5000',
          is_paused: false,
          position_as_of_timestamp: '1000',
          duration: '2000',
          playback_id: 'pb-1',
          track: { uri: 'spotify:track:1337' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().currentTrackUri).toBe('spotify:track:1337')
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(5000)

      // Stale HTTP /connect-state/v1 response (timestamp 4900 < 5000) is dropped
      handleSpotifyPlayerState(
        {
          timestamp: '4900',
          is_paused: true,
          position_as_of_timestamp: '500',
          duration: '2000',
          playback_id: 'pb-stale-http',
          track: { uri: 'spotify:track:888' }
        },
        undefined,
        'http'
      )
      expect(applicationStore.getState().currentTrackUri).toBe('spotify:track:1337')
      expect(applicationStore.getState().isPlaying).toBe(true)

      // Live Dealer WS push with slightly earlier server timestamp (4950 < 5000, e.g. device switch) is accepted
      handleSpotifyPlayerState(
        {
          timestamp: '4950',
          is_paused: false,
          position_as_of_timestamp: '200',
          duration: '3000',
          playback_id: 'pb-ws-reconcile',
          track: { uri: 'spotify:track:888' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().currentTrackUri).toBe('spotify:track:888')
      expect(applicationStore.getState().positionMs).toBe(200)
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(4950)

      // Newer HTTP response (timestamp 5100 >= 4950) is accepted
      handleSpotifyPlayerState(
        {
          timestamp: '5100',
          is_paused: true,
          position_as_of_timestamp: '800',
          duration: '3000',
          playback_id: 'pb-ws-reconcile',
          track: { uri: 'spotify:track:888' }
        },
        undefined,
        'http'
      )
      expect(applicationStore.getState().isPlaying).toBe(false)
      expect(applicationStore.getState().positionMs).toBe(800)
    }
  )

  spotiTest(
    'resets positionMs to 0 when proto3 omits 0-valued position on a new track and handles stopped/idle states',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // Empty idle player_state (proto3 omits false booleans) must NOT report isPlaying: true
      handleSpotifyPlayerState({ timestamp: '100' }, undefined, 'http')
      expect(applicationStore.getState().isPlaying).toBe(false)

      // Playing Track A at 1800ms
      handleSpotifyPlayerState(
        {
          timestamp: '200',
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '1800',
          duration: '2000',
          playback_id: 'pb-a',
          track: { uri: 'spotify:track:1337' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(true)
      expect(applicationStore.getState().positionMs).toBe(1800)

      // New Track B starts at 0ms with proto3 omitting `position_as_of_timestamp`
      handleSpotifyPlayerState(
        {
          timestamp: '300',
          is_playing: true,
          duration: '4000',
          playback_id: 'pb-b',
          track: { uri: 'spotify:track:888' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().currentTrackUri).toBe('spotify:track:888')
      expect(applicationStore.getState().positionMs).toBe(0)
      expect(applicationStore.getState().isPlaying).toBe(true)

      // Explicit is_playing: false reports stopped even if is_paused is omitted
      handleSpotifyPlayerState(
        {
          timestamp: '400',
          is_playing: false,
          track: { uri: 'spotify:track:888' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(false)
    }
  )

  spotiTest(
    'handles proto3 omitted queue, position=0 on same track, buffering, stopped-with-track, options, context, duration=0, timestamp-less HTTP, DAI ads, and indexed artists',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState, handleSpotifyClusterData } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // Establish active state with queue, shuffle, repeat, context, device
      handleSpotifyPlayerState(
        {
          timestamp: '1000',
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '95000',
          duration: '200000',
          playback_id: 'pb-1',
          options: { shuffling_context: true, repeating_track: true },
          context_uri: 'spotify:playlist:pl1',
          context_metadata: { context_description: 'My Playlist' },
          track: { uri: 'spotify:track:1337' },
          next_tracks: [{ uri: 'spotify:track:888' }]
        },
        {
          active_device_id: 'dev-ws',
          devices: {
            dev_unused: { name: 'Old' },
            'dev-ws': { name: 'Mac', device_type: 'COMPUTER' }
          }
        },
        'ws'
      )
      expect(applicationStore.getState().queue).toHaveLength(1)
      expect(applicationStore.getState().shuffleMode).toBe('on')
      expect(applicationStore.getState().repeatMode).toBe('track')
      expect(applicationStore.getState().context?.uri).toBe('spotify:playlist:pl1')
      expect(applicationStore.getState().device?.name).toBe('Mac')

      // Timestamp-less HTTP /connect-state/v1 and stale HTTP cluster must NOT clobber live WS state
      handleSpotifyPlayerState({}, undefined, 'http')
      handleSpotifyClusterData(
        { active_device_id: 'old', devices: { old: { name: 'Stale', device_type: 'COMPUTER' } } },
        'http'
      )
      expect(applicationStore.getState().currentTrackUri).toBe('spotify:track:1337')
      expect(applicationStore.getState().device?.name).toBe('Mac')

      // Same playbackId seek to 0:00 (proto3 omits position_as_of_timestamp, options, context_uri, next_tracks)
      handleSpotifyPlayerState(
        {
          timestamp: '1100',
          is_playing: true,
          duration: '200000',
          playback_id: 'pb-1',
          track: { uri: 'spotify:track:1337' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().positionMs).toBe(0)
      expect(applicationStore.getState().queue).toHaveLength(0)
      expect(applicationStore.getState().shuffleMode).toBe('off')
      expect(applicationStore.getState().repeatMode).toBe('off')
      expect(applicationStore.getState().context).toBeNull()

      // Buffering pauses progress even if is_playing is true
      handleSpotifyPlayerState(
        {
          timestamp: '1150',
          is_playing: true,
          is_buffering: true,
          position_as_of_timestamp: '5000',
          duration: '200000',
          playback_id: 'pb-1',
          track: { uri: 'spotify:track:1337' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(false)

      // Proto3 omitted is_playing & is_paused with a loaded track reports stopped (isPlaying: false)
      // and omitted duration resets to 0
      handleSpotifyPlayerState(
        {
          timestamp: '1200',
          playback_id: 'pb-1',
          track: { uri: 'spotify:track:1337' }
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(false)
      expect(applicationStore.getState().durationMs).toBe(0)

      // DAI ad with provider='ad' or is_advertisement='true' classifies as 'ad' and is skipped in queue
      handleSpotifyPlayerState(
        {
          timestamp: '1300',
          is_playing: true,
          duration: '30000',
          playback_id: 'pb-ad',
          track: {
            uri: 'spotify:episode:dai1',
            provider: 'ad',
            metadata: { title: 'Sponsor Spot', is_advertisement: 'true' }
          },
          next_tracks: [
            { uri: 'spotify:episode:dai2', provider: 'ad', metadata: { title: 'Ad 2' } },
            { uri: 'spotify:track:888' }
          ]
        },
        undefined,
        'ws'
      )
      expect(applicationStore.getState().current?.type).toBe('ad')
      expect(applicationStore.getState().queue).toHaveLength(1)
      expect(applicationStore.getState().queue[0].uri).toBe('spotify:track:888')

      // Fallback indexed artist metadata preserves commas in artist names and captures artist_name:1
      handleSpotifyPlayerState(
        {
          timestamp: '1400',
          is_playing: true,
          duration: '180000',
          playback_id: 'pb-tyler',
          track: {
            uri: 'spotify:track:uncached-tyler',
            metadata: {
              title: 'EARFQUAKE',
              artist_name: 'Tyler, The Creator',
              artist_uri: 'spotify:artist:tyler',
              'artist_name:1': 'Playboi Carti',
              'artist_uri:1': 'spotify:artist:carti'
            }
          }
        },
        undefined,
        'ws'
      )
      const current = applicationStore.getState().current
      expect(current?.type).toBe('track')
      if (current?.type === 'track') {
        expect(current.artists).toEqual([
          { uri: 'spotify:artist:tyler', name: 'Tyler, The Creator' },
          { uri: 'spotify:artist:carti', name: 'Playboi Carti' }
        ])
      }
    }
  )

  spotiTest(
    'accepts authoritative HTTP empty player_state or not_playing_since_timestamp cluster snapshots after idle reload',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState, handleSpotifyClusterData } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData)

      // Establish active playing state at server timestamp 1000
      handleSpotifyPlayerState(
        {
          timestamp: '1000',
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '5000',
          duration: '200000',
          playback_id: 'pb-1',
          track: { uri: 'spotify:track:1337' }
        },
        {
          active_device_id: 'dev-pc',
          devices: { 'dev-pc': { name: 'Mac', device_type: 'COMPUTER' } }
        },
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(true)
      expect(applicationStore.getState().device?.name).toBe('Mac')

      // Stale HTTP empty player_state with older cluster timestamp is still dropped
      handleSpotifyPlayerState({}, { timestamp: '900', active_device_id: '', devices: {} }, 'http')
      expect(applicationStore.getState().isPlaying).toBe(true)
      expect(applicationStore.getState().device?.name).toBe('Mac')

      // Newer HTTP empty player_state with authoritative cluster timestamp clears playing & device
      handleSpotifyPlayerState({}, { timestamp: '5000', active_device_id: '', devices: {} }, 'http')
      expect(applicationStore.getState().isPlaying).toBe(false)
      expect(applicationStore.getState().device).toBeNull()
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(5000)

      // Re-start playing at 6000, then receive cluster-only update with not_playing_since_timestamp
      handleSpotifyPlayerState(
        {
          timestamp: '6000',
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '1000',
          duration: '200000',
          playback_id: 'pb-2',
          track: { uri: 'spotify:track:1337' }
        },
        {
          active_device_id: 'dev-pc',
          devices: { 'dev-pc': { name: 'Mac', device_type: 'COMPUTER' } }
        },
        'ws'
      )
      expect(applicationStore.getState().isPlaying).toBe(true)

      handleSpotifyClusterData(
        {
          timestamp: '9000',
          active_device_id: '',
          not_playing_since_timestamp: '8500',
          devices: {}
        },
        'http'
      )
      expect(applicationStore.getState().isPlaying).toBe(false)
      expect(applicationStore.getState().device).toBeNull()
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(9000)
    }
  )

  spotiTest(
    'deduplicates identical canvas updates and bounds metadata caches while pinning active and history tracks',
    async () => {
      await import('./index')
      const { handleSpotifyCanvasData, handleSpotifyTrackDataV1 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // 1. Canvas deduplication avoids redundant store updates
      const canvasPayload = {
        __typename: 'Track' as const,
        uri: 'spotify:track:pinned-current',
        canvas: {
          fileId: 'f1',
          type: 'VIDEO_LOOPING_RANDOM' as const,
          uri: 'spotify:canvas:1',
          url: 'https://canvaz.scdn.co/c1.mp4'
        }
      }
      handleSpotifyCanvasData(canvasPayload)
      const mapBefore = applicationStore.getState().canvasMap
      handleSpotifyCanvasData(canvasPayload)
      expect(applicationStore.getState().canvasMap).toBe(mapBefore)

      // 2. Pin active & history tracks, then push >2,250 tracks to trigger bounded eviction
      applicationStore.setState({
        currentTrackUri: 'spotify:track:pinned-current',
        playbackHistory: [{ trackUri: 'spotify:track:pinned-history', timestamp: 1000 }]
      })
      const batch = [
        {
          uri: 'spotify:track:pinned-current',
          name: 'Pinned Current',
          album: { uri: 'spotify:album:pinned-current', name: 'Album Current' },
          artists: [{ uri: 'spotify:artist:pinned-current', name: 'Artist Current' }]
        },
        {
          uri: 'spotify:track:pinned-history',
          name: 'Pinned History',
          album: { uri: 'spotify:album:pinned-history', name: 'Album History' },
          artists: [{ uri: 'spotify:artist:pinned-history', name: 'Artist History' }]
        },
        ...Array.from({ length: 2_300 }, (_, i) => ({
          uri: `spotify:track:bulk-${i}`,
          name: `Bulk ${i}`,
          album: { uri: `spotify:album:bulk-${i}`, name: `Bulk Album ${i}` },
          artists: [{ uri: `spotify:artist:bulk-${i}`, name: `Bulk Artist ${i}` }]
        }))
      ]
      handleSpotifyTrackDataV1(batch)

      const state = applicationStore.getState()
      expect(Object.keys(state.trackMap).length).toBeLessThanOrEqual(2_002)
      expect(state.trackMap['spotify:track:pinned-current']).toBeDefined()
      expect(state.trackMap['spotify:track:pinned-history']).toBeDefined()
      expect(state.albumMap['spotify:album:pinned-history']).toBeDefined()
      expect(state.artistMap['spotify:artist:pinned-history']).toBeDefined()
      expect(state.trackMap['spotify:track:bulk-0']).toBeUndefined()
    }
  )

  spotiTest(
    'preserves V1 linked_from alias when a later V2 response arrives for the old URI without creating a self-link',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // V1 populates track 888 with linked_from: 1234 (explicit: true)
      handleSpotifyTrackDataV1([
        {
          ...trackData[1],
          explicit: true
        }
      ])
      expect(applicationStore.getState().trackMap['spotify:track:1234']).toMatchObject({
        uri: 'spotify:track:888',
        linkedFromUri: 'spotify:track:1234',
        explicit: true
      })

      // Later V2 response arrives for the old URI 1234 (no linked_from, no explicit)
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:1234',
          name: 'Old Unrelinked Copy',
          albumOfTrack: {
            uri: 'spotify:album:1234',
            name: 'Old Album'
          },
          artists: {
            items: [{ uri: 'spotify:artist:888', profile: { name: '888 Artist' } }]
          }
        }
      ])

      // Alias at 1234 must remain pointing to 888 and must never become a self-link
      const entry = applicationStore.getState().trackMap['spotify:track:1234']
      expect(entry?.uri).toBe('spotify:track:888')
      expect(entry?.linkedFromUri).toBe('spotify:track:1234')
      expect(entry?.linkedFromUri).not.toBe(entry?.uri)
    }
  )

  spotiTest(
    'stamps linkedFromUri and aliases uncached requested_uri when playingUri is already warm in trackMap',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const playingUri = 'spotify:track:warm-playing'
      const requestedUri = 'spotify:track:uncached-requested'

      // playingUri is already cached from an earlier search/album play (no linkedFromUri yet)
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Warm Track',
          albumOfTrack: {
            uri: 'spotify:album:warm-album',
            name: 'Warm Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/warmart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:warm-artist', profile: { name: 'Warm Artist' } }]
          }
        }
      ])
      expect(applicationStore.getState().trackMap[playingUri]?.linkedFromUri).toBeUndefined()
      expect(applicationStore.getState().trackMap[requestedUri]).toBeUndefined()

      // Later playlist play sends playingUri with requested_uri -> stamps linkedFromUri & aliases requested_uri
      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-warm-link',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })

      expect(applicationStore.getState().trackMap[playingUri]).toMatchObject({
        uri: playingUri,
        linkedFromUri: requestedUri
      })
      expect(applicationStore.getState().trackMap[requestedUri]).toMatchObject({
        uri: playingUri,
        linkedFromUri: requestedUri
      })
    }
  )

  spotiTest(
    'maps V2 contentRating.label strictly (EXPLICIT/NINETEEN_PLUS/18+ -> true, NONE -> false, UNKNOWN/other -> undefined)',
    async () => {
      await import('./index')
      const { handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const cases: Array<{ id: string; label: string | undefined; expected: boolean | undefined }> =
        [
          { id: 'explicit', label: 'EXPLICIT', expected: true },
          { id: 'kr19', label: 'NINETEEN_PLUS', expected: true },
          { id: 'age18a', label: 'EIGHTEEN_PLUS', expected: true },
          { id: 'age18b', label: 'SPOTIFY_18_PLUS', expected: true },
          { id: 'age18c', label: 'SPOTIFY_EIGHTEEN_PLUS', expected: true },
          { id: 'none', label: 'NONE', expected: false },
          { id: 'unknown', label: 'UNKNOWN', expected: undefined },
          { id: 'empty', label: '', expected: undefined },
          { id: 'spaces', label: '   ', expected: undefined },
          { id: 'future', label: 'FUTURE_RATING', expected: undefined },
          { id: 'missing', label: undefined, expected: undefined }
        ]

      handleSpotifyTrackDataV2(
        cases.map(({ id, label }) => ({
          uri: `spotify:track:rating-${id}`,
          name: `Track ${id}`,
          contentRating: label === undefined ? {} : { label },
          albumOfTrack: { uri: `spotify:album:rating-${id}`, name: `Album ${id}` },
          artists: { items: [{ uri: 'spotify:artist:r', profile: { name: 'R' } }] }
        }))
      )

      const { trackMap } = applicationStore.getState()
      for (const { id, expected } of cases) {
        expect(trackMap[`spotify:track:rating-${id}`]?.explicit).toBe(expected)
      }
    }
  )

  spotiTest(
    'allows fresh V2 metadata with live artwork to replace history-hydrated or V2-inferred fallback aliases',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const requestedUri = 'spotify:track:restart-req'
      const playingUri = 'spotify:track:restart-play'

      // Simulate restart where history re-indexed trackMap[requestedUri] -> playingTrack with empty imageUriUrlMap
      applicationStore.setState({
        trackMap: {
          [playingUri]: {
            uri: playingUri,
            linkedFromUri: requestedUri,
            name: 'Krack',
            albumUri: 'spotify:album:play-b',
            artistUris: ['spotify:artist:a1']
          },
          [requestedUri]: {
            uri: playingUri,
            linkedFromUri: requestedUri,
            name: 'Krack',
            albumUri: 'spotify:album:play-b',
            artistUris: ['spotify:artist:a1']
          }
        },
        albumMap: {
          'spotify:album:play-b': { uri: 'spotify:album:play-b', name: 'Nite Versions' }
        },
        artistMap: { 'spotify:artist:a1': { uri: 'spotify:artist:a1', name: 'Soulwax' } },
        imageUriUrlMap: {}
      })

      // Playlist V2 delivers fresh requestedUri with live artwork -> MUST replace the history alias
      handleSpotifyTrackDataV2([
        {
          uri: requestedUri,
          name: 'Krack',
          albumOfTrack: {
            uri: 'spotify:album:req-a',
            name: 'Nite Versions',
            coverArt: {
              sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/req-a-art' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:a1', profile: { name: 'Soulwax' } }] }
        }
      ])

      expect(applicationStore.getState().trackMap[requestedUri]).toMatchObject({
        uri: requestedUri,
        albumUri: 'spotify:album:req-a'
      })

      // Playing requestedUri via cold playingUri holds for V2 playingUri and falls back to
      // fresh requestedUri with live artwork if paused or after the 2s unhealthy fallback timeout.
      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: true,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-session2',
        track: { uri: playingUri, metadata: { requested_uri: requestedUri } }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: requestedUri,
        album: {
          uri: 'spotify:album:req-a',
          images: { large: 'https://i.scdn.co/image/req-a-art' }
        }
      })
    }
  )

  spotiTest(
    'supports many-to-many relink aliases when multiple releases relink to the same playingUri without clobbering or mis-attributing',
    async () => {
      await import('./index')
      const { getLinkedTrackUris, handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const playingUri = 'spotify:track:shared-playing'
      const reqA = 'spotify:track:release-a'
      const reqB = 'spotify:track:release-b'

      // 1. Play shared playingUri via Release A and cache V2 playingUri
      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-a',
        track: { uri: playingUri, metadata: { requested_uri: reqA } }
      })
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Shared Song',
          albumOfTrack: {
            uri: 'spotify:album:shared',
            name: 'Shared Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/shared' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:s', profile: { name: 'Artist' } }] }
        }
      ])

      // 2. Play shared playingUri via Release B (uncached) -> must NOT overwrite reqA link or stamp reqA into trackMap[reqB]
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-b',
        track: { uri: playingUri, metadata: { requested_uri: reqB } }
      })

      // 3. Another V2 response for playingUri arrives -> must keep BOTH reqA and reqB linked to playingUri
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Shared Song',
          contentRating: { label: 'EXPLICIT' },
          albumOfTrack: {
            uri: 'spotify:album:shared',
            name: 'Shared Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/shared' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:s', profile: { name: 'Artist' } }] }
        }
      ])

      expect(getLinkedTrackUris(reqA)).toContain(playingUri)
      expect(getLinkedTrackUris(reqB)).toContain(playingUri)
      expect(getLinkedTrackUris(playingUri)).toEqual(expect.arrayContaining([reqA, reqB]))
      expect(applicationStore.getState().trackMap[reqB]?.linkedFromUri).toBe(reqB)
    }
  )

  spotiTest(
    '[S2-H1] sanitizes player_state track.metadata, context_uri, context_metadata, and next_tracks against TypeError and __proto__ mutation',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const maliciousTrackMeta = JSON.parse(
        '{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","title":"Safe Title","artist_names":123,"artist_name":{"nested":true},"media_type":42,"content_type":["chapter"]}'
      )
      const maliciousContextMeta = JSON.parse(
        '{"__proto__":{"ctxPolluted":true},"context_description":"Safe Context","autoplay.is_autoplay":true}'
      )
      const maliciousQueueMeta = JSON.parse(
        '{"__proto__":{"qPolluted":true},"title":"Safe Queue Track","artist_names":999,"content_type":{"bad":1}}'
      )

      // 1. Unsafe context_uri ('__proto__', 'constructor', 'prototype') is rejected
      for (const badContextUri of ['__proto__', 'constructor', 'prototype']) {
        expect(() =>
          handleSpotifyPlayerState({
            timestamp: '1000',
            is_paused: false,
            position_as_of_timestamp: '0',
            duration: '120000',
            playback_id: `pb-bad-ctx-${badContextUri}`,
            context_uri: badContextUri,
            context_metadata: maliciousContextMeta,
            track: {
              uri: 'spotify:track:safe-1',
              metadata: maliciousTrackMeta
            },
            next_tracks: [
              null,
              42,
              { uri: '__proto__', metadata: { title: 'Poison' } },
              { uri: 'constructor', metadata: { title: 'Poison 2' } },
              { uri: 12345, metadata: { title: 'Bad Type URI' } },
              {
                uri: 'spotify:track:safe-q1',
                uid: 99,
                provider: { bad: true },
                removed: [123, 'reason'],
                metadata: maliciousQueueMeta
              },
              {
                uri: 'spotify:track:safe-q2',
                uid: 'uid-q2',
                provider: 'queue',
                metadata: maliciousQueueMeta
              }
            ]
          })
        ).not.toThrow()

        expect(applicationStore.getState().context).toBeNull()
      }

      // 2. Verify zero prototype pollution on Object.prototype or stored records
      expect(({} as Record<string, unknown>).polluted).toBeUndefined()
      expect(({} as Record<string, unknown>).ctxPolluted).toBeUndefined()
      expect(({} as Record<string, unknown>).qPolluted).toBeUndefined()

      const state = applicationStore.getState()
      expect(state.currentTrackMetadata).toEqual({ title: 'Safe Title' })
      expect(Object.hasOwn(state.currentTrackMetadata!, '__proto__')).toBe(false)
      expect(Object.hasOwn(state.currentTrackMetadata!, 'constructor')).toBe(false)
      expect(Object.hasOwn(state.currentTrackMetadata!, 'prototype')).toBe(false)

      // 3. next_tracks only retains safe entries with sanitized string fields/metadata
      expect(state.queueNextTracks).toEqual([
        {
          uri: 'spotify:track:safe-q1',
          removed: ['reason'],
          metadata: { title: 'Safe Queue Track' }
        },
        {
          uri: 'spotify:track:safe-q2',
          uid: 'uid-q2',
          provider: 'queue',
          metadata: { title: 'Safe Queue Track' }
        }
      ])

      // 4. Resolved current and queue omit non-string artist/media fields without crashing
      expect(state.current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:safe-1',
        name: 'Safe Title',
        artists: []
      })
      // safe-q1 has removed: ['reason'] so it is skipped as non-audible; safe-q2 resolves cleanly
      expect(state.queue).toHaveLength(1)
      expect(state.queue[0]).toMatchObject({
        type: 'track',
        uri: 'spotify:track:safe-q2',
        name: 'Safe Queue Track',
        artists: []
      })

      // 5. Valid context_uri still parses sanitized context_metadata safely
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '120000',
        playback_id: 'pb-good-ctx',
        context_uri: 'spotify:playlist:safe123',
        context_metadata: maliciousContextMeta,
        track: { uri: 'spotify:track:safe-1', metadata: { title: 'Safe Title' } }
      })
      expect(applicationStore.getState().context).toEqual({
        type: 'playlist',
        uri: 'spotify:playlist:safe123',
        name: 'Safe Context',
        isAutoplay: false
      })
    }
  )

  spotiTest(
    '[S2-M2] bounds imageUriUrlMap, canvasMap, and trackDurationMap by active playback only (not 50k playbackHistory) and avoids repeated O(N) prune scans',
    async () => {
      await import('./index')
      const {
        getTrackDurationMs,
        handleSpotifyCanvasData,
        handleSpotifyPlayerState,
        handleSpotifyTrackDataV1,
        recordTrackDuration
      } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const HISTORY_COUNT = 5_000
      const historyEntries = Array.from({ length: HISTORY_COUNT }, (_, i) => ({
        trackUri: `spotify:track:hist-${i}`,
        timestamp: 1_000 + i
      }))

      applicationStore.setState({
        currentTrackUri: 'spotify:track:active-now',
        playbackHistory: historyEntries,
        queueNextTracks: [{ uri: 'spotify:track:active-queue', metadata: {} }]
      })

      // Seed active tracks + 4,500 history tracks with tracks, albums, artists, images, canvases, and durations
      const activeTracks = [
        {
          uri: 'spotify:track:active-now',
          name: 'Active Now',
          duration_ms: 210_000,
          album: {
            uri: 'spotify:album:active-now',
            name: 'Active Album',
            images: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/activenow' }]
          },
          artists: [{ uri: 'spotify:artist:active-now', name: 'Active Artist' }]
        },
        {
          uri: 'spotify:track:active-queue',
          name: 'Active Queue',
          duration_ms: 220_000,
          album: {
            uri: 'spotify:album:active-queue',
            name: 'Queue Album',
            images: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/activequeue' }]
          },
          artists: [{ uri: 'spotify:artist:active-queue', name: 'Queue Artist' }]
        }
      ]
      const historyTracks = Array.from({ length: HISTORY_COUNT }, (_, i) => ({
        uri: `spotify:track:hist-${i}`,
        name: `Hist ${i}`,
        duration_ms: 180_000 + i,
        album: {
          uri: `spotify:album:hist-${i}`,
          name: `Hist Album ${i}`,
          images: [{ width: 300, height: 300, url: `https://i.scdn.co/image/hist${i}` }]
        },
        artists: [{ uri: `spotify:artist:hist-${i}`, name: `Hist Artist ${i}` }]
      }))

      // Insert in two batches so imageUriUrlMap crosses 2,250 and triggers pruning
      handleSpotifyTrackDataV1([...activeTracks, ...historyTracks.slice(0, 2_500)])
      handleSpotifyTrackDataV1(historyTracks.slice(2_500))

      // Populate canvases for active + 1,500 history tracks (crosses MAX_CANVAS_CACHE + 250 = 1,250)
      handleSpotifyCanvasData({
        uri: 'spotify:track:active-now',
        canvas: {
          fileId: 'f-active',
          type: 'VIDEO_LOOPING',
          uri: 'spotify:canvas:active',
          url: 'https://canvaz.scdn.co/active.mp4'
        }
      })
      for (let i = 0; i < 1_500; i++) {
        handleSpotifyCanvasData({
          uri: `spotify:track:hist-${i}`,
          canvas: {
            fileId: `f-${i}`,
            type: 'VIDEO_LOOPING',
            uri: `spotify:canvas:${i}`,
            url: `https://canvaz.scdn.co/h${i}.mp4`
          }
        })
      }

      // Also push extra unpinned durations past MAX_DURATION_CACHE (4,000) + 250
      for (let i = 0; i < 500; i++) {
        recordTrackDuration(`spotify:track:extra-dur-${i}`, 150_000 + i)
      }

      const state = applicationStore.getState()
      // 1. History-pinned maps preserve all 5,000 history entries
      expect(Object.keys(state.trackMap).length).toBeGreaterThanOrEqual(HISTORY_COUNT)
      expect(Object.keys(state.albumMap).length).toBeGreaterThanOrEqual(HISTORY_COUNT)
      expect(Object.keys(state.artistMap).length).toBeGreaterThanOrEqual(HISTORY_COUNT)

      // 2. Non-history caches remain strictly bounded despite 5,000 playbackHistory entries!
      expect(Object.keys(state.imageUriUrlMap).length).toBeLessThanOrEqual(2_250)
      expect(Object.keys(state.canvasMap).length).toBeLessThanOrEqual(1_250)

      // 3. Active playback entries stay pinned in imageUriUrlMap, canvasMap, and trackDurationMap
      expect(state.imageUriUrlMap['spotify:album:active-now']).toBeDefined()
      expect(state.imageUriUrlMap['spotify:album:active-queue']).toBeDefined()
      expect(state.canvasMap['spotify:track:active-now']?.url).toBe(
        'https://canvaz.scdn.co/active.mp4'
      )
      expect(getTrackDurationMs('spotify:track:active-now')).toBe(210_000)
      expect(getTrackDurationMs('spotify:track:active-queue')).toBe(220_000)

      // 4. Early history entries were evicted from non-history caches (not pinned by playbackHistory)
      expect(state.imageUriUrlMap['spotify:album:hist-0']).toBeUndefined()
      expect(state.canvasMap['spotify:track:hist-0']).toBeUndefined()
      expect(getTrackDurationMs('spotify:track:hist-0')).toBeNull()

      // 5. Subsequent single-track updates with 5,000 history entries do not re-pin or grow imageUriUrlMap
      for (let i = 0; i < 300; i++) {
        handleSpotifyPlayerState({
          timestamp: String(10_000 + i),
          is_paused: false,
          position_as_of_timestamp: '0',
          duration: '210000',
          playback_id: 'pb-active',
          track: {
            uri: 'spotify:track:active-now',
            metadata: { duration: '210000' }
          }
        })
      }
      expect(Object.keys(applicationStore.getState().imageUriUrlMap).length).toBeLessThanOrEqual(
        2_250
      )
    }
  )

  spotiTest(
    '[C1-L1] safely ignores null-prototype/non-primitive numeric fields ({ toString: null, valueOf: null }) in player_state and cluster without TypeError',
    async () => {
      await import('./index')
      const { handleSpotifyClusterData, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const nonPrimitive = JSON.parse('{"toString":null,"valueOf":null}')

      expect(() =>
        handleSpotifyPlayerState(
          {
            timestamp: nonPrimitive,
            duration: nonPrimitive,
            position_as_of_timestamp: nonPrimitive,
            is_playing: true,
            is_paused: false,
            playback_id: 'pb-c1-l1',
            track: {
              uri: 'spotify:track:c1-l1',
              metadata: { title: 'Safe After Null Primitive' }
            }
          },
          {
            timestamp: nonPrimitive,
            server_timestamp_ms: nonPrimitive,
            not_playing_since_timestamp: nonPrimitive,
            active_device_id: 'dev-1',
            devices: { 'dev-1': { name: 'Mac', device_type: 'COMPUTER' } }
          },
          'ws'
        )
      ).not.toThrow()

      expect(() =>
        handleSpotifyClusterData(
          {
            timestamp: nonPrimitive,
            server_timestamp_ms: nonPrimitive,
            not_playing_since_timestamp: nonPrimitive,
            active_device_id: 'dev-1',
            devices: { 'dev-1': { name: 'Mac', device_type: 'COMPUTER' } }
          },
          'ws'
        )
      ).not.toThrow()

      const state = applicationStore.getState()
      expect(state.currentTrackUri).toBe('spotify:track:c1-l1')
      expect(state.rawDurationMs).toBe(0)
      expect(state.rawPositionMs).toBe(0)
      expect(state.device?.name).toBe('Mac')
    }
  )

  spotiTest(
    'pins newly activating duration and link aliases against the active Immer draft during cache pruning and bulk-hydrates clearTrackLinkAliases without redundant rescans',
    async () => {
      await import('./index')
      const {
        clearTrackLinkAliases,
        getRequestedTrackUris,
        getTrackDurationMs,
        handleSpotifyPlayerState,
        recordTrackDuration
      } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // 1. Seed trackDurationMap to threshold (4,250) with trackA at the oldest FIFO head
      const trackA = 'spotify:track:draft-pin-a'
      recordTrackDuration(trackA, 200_000)
      for (let i = 0; i < 4_249; i++) {
        recordTrackDuration(`spotify:track:dur-fill-${i}`, 180_000 + (i % 100))
      }

      // Deliver a player_state activating trackA (same 200_000ms duration) alongside a new
      // next_tracks[0] that pushes trackDurationMap to 4,251 inside the same Immer produce()
      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-draft-pin-dur',
        track: {
          uri: trackA,
          metadata: { duration: '200000' }
        },
        next_tracks: [
          {
            uri: 'spotify:track:dur-push-over',
            metadata: { duration: '185000' }
          }
        ]
      })

      expect(getTrackDurationMs(trackA)).toBe(200_000)
      expect(getTrackDurationMs('spotify:track:dur-push-over')).toBe(185_000)

      // 2. Seed link maps past threshold (2,250) via bulk clearTrackLinkAliases with dual-keyed entries
      const retainedTrackMap: Record<
        string,
        {
          uri: string
          name: string
          albumUri: string
          artistUris: string[]
          linkedFromUri?: string
        }
      > = {}
      const historyEntries: Array<{ trackUri: string; timestamp: number }> = []
      for (let i = 0; i < 2_600; i++) {
        const playUri = `spotify:track:bulk-play-${i}`
        const reqUri = `spotify:track:bulk-req-${i}`
        const trackRec = {
          uri: playUri,
          name: `Track ${i}`,
          albumUri: `spotify:album:bulk-${i}`,
          artistUris: ['spotify:artist:bulk'],
          linkedFromUri: reqUri
        }
        // Dual-keyed under both playUri and reqUri (as real V1/V2 relink cache stores them)
        retainedTrackMap[playUri] = trackRec
        retainedTrackMap[reqUri] = trackRec
        historyEntries.push({ trackUri: playUri, timestamp: 1_000 + i })
      }
      applicationStore.setState({ playbackHistory: historyEntries })
      clearTrackLinkAliases(retainedTrackMap)

      // Every history-pinned relink alias survives bulk rehydration intact
      expect(getRequestedTrackUris('spotify:track:bulk-play-0')).toEqual([
        'spotify:track:bulk-req-0'
      ])
      expect(getRequestedTrackUris('spotify:track:bulk-play-2599')).toEqual([
        'spotify:track:bulk-req-2599'
      ])

      // 3. Also verify link map pruning inside produce() pins a newly activating link alias
      applicationStore.setState({ playbackHistory: [] })
      clearTrackLinkAliases()
      const playPin = 'spotify:track:link-pin-play'
      const reqPin = 'spotify:track:link-pin-req'
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: true,
        track: { uri: 'spotify:track:idle-anchor' },
        next_tracks: [
          { uri: playPin, metadata: { requested_uri: reqPin } },
          ...Array.from({ length: 2_249 }, (_, i) => ({
            uri: `spotify:track:link-fill-play-${i}`,
            metadata: { requested_uri: `spotify:track:link-fill-req-${i}` }
          }))
        ]
      })
      // Activate playPin via currentTrackUri while replacing next_tracks with one new relinked entry
      // pushing requestedUrisByPlayingUri past 2,250 inside produce()
      handleSpotifyPlayerState({
        timestamp: '2100',
        is_paused: false,
        track: { uri: playPin },
        next_tracks: [
          {
            uri: 'spotify:track:link-push-play',
            metadata: { requested_uri: 'spotify:track:link-push-req' }
          }
        ]
      })
      expect(getRequestedTrackUris(playPin)).toEqual([reqPin])
    }
  )

  spotiTest(
    'parses Connect cluster devices (active-first sorted, idle devices with device: null, restricted flags, alias map) and excludes observers and Spotilocal localDeviceId via hobs_ prefix promotion',
    async () => {
      await import('./index')
      const { handleSpotifyClusterData } = await import('./api-handlers')
      const { resetPlaybackState } = await import('./resolver')
      const { spotifySession } = await import('./session')
      const { applicationStore } = await import('../state')

      const localHex = 'b'.repeat(40)
      const externalWebHex = 'e'.repeat(40)

      // 1. Cluster arrives BEFORE localDeviceId/prefix is observed (contains local player, external Chrome tab, hobs observer, hidden device, restricted device, and real devices)
      handleSpotifyClusterData({
        timestamp: '5000',
        active_device_id: 'dev-speaker',
        devices: {
          [localHex]: {
            name: 'Web Player (Chrome)',
            device_type: 'COMPUTER',
            volume: 65535,
            capabilities: { disable_volume: false }
          },
          [externalWebHex]: {
            name: 'Web Player (Chrome)',
            device_type: 'COMPUTER',
            volume: 65535,
            capabilities: { disable_volume: false }
          },
          hobs_abc123: {
            name: 'Web Player Observer',
            device_type: 'COMPUTER'
          },
          'dev-observer': {
            name: 'Observer',
            device_type: 'OBSERVER'
          },
          'dev-hidden': {
            name: 'Hidden Device',
            device_type: 'SPEAKER',
            capabilities: { hidden: true }
          },
          'dev-non-player': {
            name: 'Companion Watch',
            device_type: 'SMARTWATCH',
            capabilities: { can_be_player: false }
          },
          'dev-z': {
            name: 'Zed Desktop',
            device_type: 'COMPUTER',
            volume: 32768,
            selected_alias_id: '7',
            capabilities: { disable_volume: false }
          },
          'dev-a-restricted': {
            name: 'Alpha Car',
            device_type: 'AUTOMOBILE',
            is_restricted: true,
            capabilities: { disable_volume: true }
          },
          'dev-speaker': {
            name: 'Living Room',
            device_type: 'SPEAKER',
            volume: 65535,
            selected_alias_id: 99,
            capabilities: { disable_volume: false }
          }
        }
      })

      expect(applicationStore.getState().device).toEqual({
        name: 'Living Room',
        type: 'speaker',
        volume: 1,
        supportsVolume: true,
        isRestricted: false
      })
      // Active device first, then alphabetical by name (id tie-break); hobs/observer/hidden/non-player excluded
      expect(applicationStore.getState().connectDevices.map((d) => d.id)).toEqual([
        'dev-speaker',
        'dev-a-restricted',
        localHex,
        externalWebHex,
        'dev-z'
      ])
      expect(applicationStore.getState().connectDeviceAliasMap).toEqual({
        'dev-z': '7',
        'dev-speaker': '99'
      })

      // 2. Late discovery of Harmony's hobs_<35-hex> observer prefix scrubs ONLY Spotilocal's own hidden player
      //    (keeping an external Chrome tab!) and promotes localDeviceId to the full 40-hex ID immediately
      spotifySession.setLocalDeviceIdPrefix(localHex.slice(0, 35))
      expect(spotifySession.getSnapshot().localDeviceId).toBe(localHex)
      expect(applicationStore.getState().connectDevices).toEqual([
        {
          id: 'dev-speaker',
          name: 'Living Room',
          type: 'speaker',
          volume: 1,
          supportsVolume: true,
          isActive: true,
          isRestricted: false
        },
        {
          id: 'dev-a-restricted',
          name: 'Alpha Car',
          type: 'automobile',
          volume: null,
          supportsVolume: false,
          isActive: false,
          isRestricted: true
        },
        {
          id: externalWebHex,
          name: 'Web Player (Chrome)',
          type: 'computer',
          volume: 1,
          supportsVolume: true,
          isActive: false,
          isRestricted: false
        },
        {
          id: 'dev-z',
          name: 'Zed Desktop',
          type: 'computer',
          volume: 0.5,
          supportsVolume: true,
          isActive: false,
          isRestricted: false
        }
      ])

      // 3. Re-receiving identical cluster (even with reordered keys) preserves connectDevices reference
      const prevDevicesRef = applicationStore.getState().connectDevices
      handleSpotifyClusterData({
        timestamp: '5001',
        active_device_id: 'dev-speaker',
        devices: {
          'dev-z': {
            name: 'Zed Desktop',
            device_type: 'COMPUTER',
            volume: 32768,
            selected_alias_id: '7',
            capabilities: { disable_volume: false }
          },
          [externalWebHex]: {
            name: 'Web Player (Chrome)',
            device_type: 'COMPUTER',
            volume: 65535
          },
          [localHex]: {
            name: 'Web Player (Chrome)',
            device_type: 'COMPUTER',
            volume: 65535
          },
          'dev-speaker': {
            name: 'Living Room',
            device_type: 'SPEAKER',
            volume: 65535,
            selected_alias_id: 99,
            capabilities: { disable_volume: false }
          },
          'dev-a-restricted': {
            name: 'Alpha Car',
            device_type: 'AUTOMOBILE',
            is_restricted: true,
            capabilities: { disable_volume: true }
          }
        }
      })
      expect(applicationStore.getState().connectDevices).toBe(prevDevicesRef)

      // 4. Idle cluster (no active device): state.device is null while connectDevices lists online external devices with isActive: false
      handleSpotifyClusterData({
        timestamp: '5100',
        active_device_id: '',
        devices: {
          [localHex]: { name: 'Web Player (Chrome)', device_type: 'COMPUTER', volume: 65535 },
          'dev-z': {
            name: 'Zed Desktop',
            device_type: 'COMPUTER',
            capabilities: { volume_steps: 64 }
          },
          'dev-uncontrollable': {
            name: 'Beta Speaker',
            device_type: 'SPEAKER',
            capabilities: { is_controllable: false, disable_volume: true }
          }
        }
      })
      expect(applicationStore.getState().device).toBeNull()
      expect(applicationStore.getState().activeDeviceId).toBeNull()
      expect(applicationStore.getState().connectDevices).toEqual([
        {
          id: 'dev-uncontrollable',
          name: 'Beta Speaker',
          type: 'speaker',
          volume: null,
          supportsVolume: false,
          isActive: false,
          isRestricted: true
        },
        {
          id: 'dev-z',
          name: 'Zed Desktop',
          type: 'computer',
          volume: 0,
          supportsVolume: true,
          isActive: false,
          isRestricted: false
        }
      ])

      // 5. Partial cluster without devices map updates isActive, state.device, and activeDeviceAliasId cleanly
      handleSpotifyClusterData({
        timestamp: '5150',
        active_device_id: 'dev-uncontrollable',
        devices: {
          'dev-uncontrollable': {
            name: 'Beta Speaker',
            device_type: 'SPEAKER',
            selected_alias_id: '55',
            capabilities: { is_controllable: false, disable_volume: true }
          },
          'dev-z': {
            name: 'Zed Desktop',
            device_type: 'COMPUTER',
            selected_alias_id: '7',
            capabilities: { volume_steps: 64 }
          },
          'dev-disabled-connect': {
            name: 'Disabled Connect',
            device_type: 'SPEAKER',
            capabilities: { disable_connect: true, disable_volume: true }
          }
        }
      })
      expect(applicationStore.getState().activeDeviceAliasId).toBe('55')
      expect(
        applicationStore.getState().connectDevices.find((d) => d.id === 'dev-disabled-connect')
          ?.isRestricted
      ).toBe(true)

      handleSpotifyClusterData({ timestamp: '5200', active_device_id: 'dev-z' })
      expect(applicationStore.getState().connectDevices.map((d) => [d.id, d.isActive])).toEqual([
        ['dev-z', true],
        ['dev-uncontrollable', false],
        ['dev-disabled-connect', false]
      ])
      expect(applicationStore.getState().device).toEqual({
        name: 'Zed Desktop',
        type: 'computer',
        volume: 0,
        supportsVolume: true,
        isRestricted: false
      })
      expect(applicationStore.getState().activeDeviceAliasId).toBe('7')

      // Partial switch to device without an alias clears stale alias from previous active device
      handleSpotifyClusterData({ timestamp: '5250', active_device_id: 'dev-disabled-connect' })
      expect(applicationStore.getState().activeDeviceAliasId).toBeNull()
      expect(applicationStore.getState().device?.name).toBe('Disabled Connect')

      // Metadata-only cluster without active_device_id or devices preserves state.device
      handleSpotifyClusterData({
        server_timestamp_ms: '5300',
        not_playing_since_timestamp: '5280'
      })
      expect(applicationStore.getState().device?.name).toBe('Disabled Connect')
      expect(applicationStore.getState().activeDeviceId).toBe('dev-disabled-connect')

      // hobs_* active_device_id is rejected consistently across both state.device and activeDeviceId
      handleSpotifyClusterData({
        timestamp: '5350',
        active_device_id: 'hobs_observer99',
        devices: {
          hobs_observer99: { name: 'Observer', device_type: 'COMPUTER' },
          'dev-z': { name: 'Zed Desktop', device_type: 'COMPUTER', volume: 32768 }
        }
      })
      expect(applicationStore.getState().device).toBeNull()
      expect(applicationStore.getState().activeDeviceId).toBeNull()
      expect(applicationStore.getState().connectDevices.map((d) => [d.id, d.isActive])).toEqual([
        ['dev-z', false]
      ])

      // Fresh HTTP /cluster refresh whose cluster.timestamp is newer than serverLastUpdatedAt
      // still updates cluster devices even when player_state.timestamp is older (e.g. post-volume change)
      const { handleSpotifyPlayerState } = await import('./api-handlers')
      handleSpotifyPlayerState(
        {
          timestamp: '6000',
          is_playing: false,
          is_paused: true,
          position_as_of_timestamp: '12000',
          duration: '200000',
          playback_id: 'pb-http-cluster',
          track: { uri: 'spotify:track:1337' }
        },
        {
          timestamp: '6000',
          active_device_id: 'dev-z',
          devices: {
            'dev-z': { name: 'Zed Desktop', device_type: 'COMPUTER', volume: 32768 }
          }
        },
        'ws'
      )
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(6000)
      expect(applicationStore.getState().rawPositionMs).toBe(12000)

      handleSpotifyPlayerState(
        {
          timestamp: '5000',
          is_playing: false,
          is_paused: true,
          position_as_of_timestamp: '1000',
          duration: '200000',
          playback_id: 'pb-http-cluster',
          track: { uri: 'spotify:track:1337' }
        },
        {
          timestamp: '6500',
          active_device_id: 'dev-z',
          devices: {
            'dev-z': { name: 'Zed Desktop', device_type: 'COMPUTER', volume: 65535 }
          }
        },
        'http'
      )
      // Stale player_state did NOT regress positionMs or serverLastUpdatedAt, while fresh cluster volume landed!
      expect(applicationStore.getState().serverLastUpdatedAt).toBe(6000)
      expect(applicationStore.getState().rawPositionMs).toBe(12000)
      expect(applicationStore.getState().device?.volume).toBe(1)
      expect(applicationStore.getState().connectDevices[0].volume).toBe(1)

      // 6. Logout resets connectDevices and connectDeviceAliasMap
      resetPlaybackState()
      expect(applicationStore.getState().connectDevices).toEqual([])
      expect(applicationStore.getState().connectDeviceAliasMap).toEqual({})
    }
  )

  test('clears proto3-omitted queue_revision on full track updates and keeps localDeviceId promotion/state.device consistent for hidden and active local player', async () => {
    const { handleSpotifyClusterData, handleSpotifyPlayerState } = await import('./api-handlers')
    const { spotifySession } = await import('./session')
    const { applicationStore } = await import('../state')

    // 1. Proto3-omitted queue_revision clears stale queueRevision on full track updates, while bare pause preserves it
    handleSpotifyPlayerState({
      timestamp: '7000',
      is_playing: true,
      is_paused: false,
      queue_revision: 'rev-old-1',
      track: { uri: 'spotify:track:t1' }
    })
    expect(applicationStore.getState().queueRevision).toBe('rev-old-1')

    // Bare pause update without track preserves existing queueRevision
    handleSpotifyPlayerState({
      timestamp: '7050',
      is_playing: false,
      is_paused: true
    })
    expect(applicationStore.getState().queueRevision).toBe('rev-old-1')

    // Full track frame omitting queue_revision (proto3 empty string default) clears stale queueRevision
    handleSpotifyPlayerState({
      timestamp: '7100',
      is_playing: true,
      is_paused: false,
      track: { uri: 'spotify:track:t2' }
    })
    expect(applicationStore.getState().queueRevision).toBeUndefined()

    // 2. Hidden/observer flag on localDeviceId still promotes prefix -> 40-hex, and active local player consistently sets state.device = null
    const localHex = '9'.repeat(40)
    spotifySession.reset({ wipeToken: true })
    spotifySession.setLocalDeviceIdPrefix(localHex.slice(0, 35))
    handleSpotifyClusterData({
      timestamp: '7200',
      active_device_id: localHex,
      devices: {
        [localHex]: {
          name: 'Web Player (Chrome)',
          device_type: 'COMPUTER',
          capabilities: { hidden: true }
        },
        'dev-real': { name: 'Real Speaker', device_type: 'SPEAKER', volume: 32768 }
      }
    })
    expect(spotifySession.getSnapshot().localDeviceId).toBe(localHex)
    expect(applicationStore.getState().activeDeviceId).toBe(localHex)
    expect(applicationStore.getState().device).toBeNull()
    expect(applicationStore.getState().connectDevices.map((d) => d.id)).toEqual(['dev-real'])

    // 3. Late hobs_ discovery after local player was already active also scrubs state.device -> null
    const localHex2 = '8'.repeat(40)
    spotifySession.reset({ wipeToken: true })
    handleSpotifyClusterData({
      timestamp: '7300',
      active_device_id: localHex2,
      devices: {
        [localHex2]: { name: 'Web Player (Chrome)', device_type: 'COMPUTER', volume: 65535 }
      }
    })
    expect(applicationStore.getState().device?.name).toBe('Web Player (Chrome)')
    spotifySession.setLocalDeviceIdPrefix(localHex2.slice(0, 35))
    expect(spotifySession.getSnapshot().localDeviceId).toBe(localHex2)
    expect(applicationStore.getState().device).toBeNull()
    expect(applicationStore.getState().connectDevices).toEqual([])
  })
})
