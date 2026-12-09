import { spotiTest } from '../test/custom-test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { DEFAULT_USER_SETTINGS } from '../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('v2 state model & resolver', () => {
  spotiTest(
    'resolves track with explicit, track-specific art distinct from album art, and prefers track art in PNG export (#23)',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveMediumImage: true,
          emptyFilesWhenPaused: false
        }
      })

      const explicitTrackData = (trackData as unknown as any[]).map((track) =>
        track.uri === 'spotify:track:1337' ? { ...track, explicit: true } : track
      )
      handleSpotifyTrackDataV1(explicitTrackData as any)

      vi.clearAllMocks()
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        position_as_of_timestamp: '1337',
        duration: '2000',
        playback_speed: 1,
        options: { shuffling_context: true, repeating_context: true, repeating_track: false },
        context_uri: 'spotify:playlist:abc123',
        context_metadata: { context_description: 'Stream Mix' },
        track: {
          uri: 'spotify:track:1337',
          metadata: {
            image_small_url: 'spotify:image:tracksmall',
            image_url: 'spotify:image:trackmedium',
            image_large_url: 'spotify:image:tracklarge'
          }
        }
      })

      const state = applicationStore.getState()
      expect(state.schemaVersion).toBe(2)
      expect(state.isShuffling).toBe(true)
      expect(state.repeatMode).toBe('context')
      expect(state.context).toEqual({
        uri: 'spotify:playlist:abc123',
        name: 'Stream Mix'
      })
      expect(state.current?.type).toBe('track')
      if (state.current?.type === 'track') {
        expect(state.current.isExplicit).toBe(true)
        expect(state.current.images).toEqual({
          small: 'https://i.scdn.co/image/tracksmall',
          medium: 'https://i.scdn.co/image/trackmedium',
          large: 'https://i.scdn.co/image/tracklarge'
        })
        expect(state.current.album.images?.medium).toBe(
          'https://i.scdn.co/image/1337-300-test-image'
        )
      }

      // PNG export (#23) must prefer track art over album art
      await vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          'mock-fetched-image-https://i.scdn.co/image/trackmedium'
        )
      })
    }
  )

  spotiTest(
    'keeps track.images as null when Spotify did not send track-level art',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData as any)
      handleSpotifyPlayerState({
        timestamp: '10',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '100',
        track: { uri: 'spotify:track:1337' }
      })

      const current = applicationStore.getState().current
      expect(current?.type).toBe('track')
      if (current?.type === 'track') {
        expect(current.images).toBeNull()
        expect(current.album.images?.large).toBe('https://i.scdn.co/image/1337-640-test-image')
      }
    }
  )

  spotiTest('handles partial track image metadata without throwing TypeError', async () => {
    await import('./index')
    const { handleSpotifyPlayerState } = await import('./api-handlers')
    const { applicationStore } = await import('../state')

    expect(() =>
      handleSpotifyPlayerState({
        timestamp: '10',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '100',
        track: {
          uri: 'spotify:track:partial',
          metadata: {
            title: 'Only Medium Art',
            artist_name: 'Artist',
            image_url: 'spotify:image:onlymedium'
          }
        }
      })
    ).not.toThrow()

    expect(applicationStore.getState().imageUriUrlMap['spotify:track:partial']).toEqual({
      small: 'https://i.scdn.co/image/onlymedium',
      medium: 'https://i.scdn.co/image/onlymedium',
      large: 'https://i.scdn.co/image/onlymedium'
    })
  })

  spotiTest('derives explicit from V2 contentRating label', async () => {
    await import('./index')
    const { handleSpotifyTrackDataV2, handleSpotifyPlayerState } = await import('./api-handlers')
    const { applicationStore } = await import('../state')

    handleSpotifyTrackDataV2([
      {
        __typename: 'Track',
        uri: 'spotify:track:explicit',
        name: 'Explicit Track',
        contentRating: { label: 'EXPLICIT' },
        albumOfTrack: {
          uri: 'spotify:album:x',
          name: 'X Album',
          coverArt: { sources: [{ url: 'https://x-300.png', width: 300, height: 300 }] }
        },
        artists: { items: [{ uri: 'spotify:artist:x', profile: { name: 'X Artist' } }] }
      }
    ] as any)
    handleSpotifyPlayerState({
      timestamp: '1',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '1',
      track: { uri: 'spotify:track:explicit' }
    })

    const current = applicationStore.getState().current
    expect(current?.type === 'track' && current.isExplicit).toBe(true)
  })
})

describe('metadata fallback for local files, episodes, chapters, and ads (#5/#10/#11)', () => {
  spotiTest('resolves local files, podcast episodes, audiobook chapters, and ads', async () => {
    await import('./index')
    const { handleSpotifyPlayerState } = await import('./api-handlers')
    const { applicationStore } = await import('../state')

    // Local file (#5)
    handleSpotifyPlayerState({
      timestamp: '1',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '120000',
      track: {
        uri: 'spotify:local:My+Artist:My+Album:My+Demo:120',
        metadata: {
          title: 'My Demo',
          artist_name: 'My Artist',
          album_title: 'My Album',
          is_local: 'true'
        }
      }
    })
    expect(applicationStore.getState().current).toMatchObject({
      type: 'track',
      name: 'My Demo',
      isLocal: true,
      album: { name: 'My Album' },
      artists: [{ name: 'My Artist' }]
    })

    // Podcast episode (#10)
    handleSpotifyPlayerState({
      timestamp: '2',
      is_paused: false,
      position_as_of_timestamp: '500',
      duration: '3600000',
      playback_speed: 1.5,
      track: {
        uri: 'spotify:episode:ep123',
        metadata: {
          title: 'Episode 42',
          album_title: 'Tech Talk',
          artist_name: 'Tech Network',
          image_url: 'spotify:image:epart'
        }
      }
    })
    expect(applicationStore.getState().playbackSpeed).toBe(1.5)
    expect(applicationStore.getState().current).toMatchObject({
      type: 'episode',
      name: 'Episode 42',
      show: { name: 'Tech Talk', publisher: 'Tech Network' },
      images: { medium: 'https://i.scdn.co/image/epart' }
    })

    // Audiobook chapter (#11)
    handleSpotifyPlayerState({
      timestamp: '3',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '900000',
      track: {
        uri: 'spotify:episode:ch1',
        metadata: {
          title: 'Chapter 1',
          album_title: 'Dune',
          artist_name: 'Frank Herbert',
          is_audiobook: 'true'
        }
      }
    })
    expect(applicationStore.getState().current).toMatchObject({
      type: 'chapter',
      name: 'Chapter 1',
      audiobook: { name: 'Dune', authors: ['Frank Herbert'] }
    })

    // Ad
    handleSpotifyPlayerState({
      timestamp: '4',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '30000',
      track: {
        uri: 'spotify:ad:ad123',
        metadata: { title: 'Advertisement' }
      }
    })
    expect(applicationStore.getState().current).toMatchObject({
      type: 'ad',
      uri: 'spotify:ad:ad123',
      name: 'Advertisement'
    })

    // Local file with empty metadata — decoded from spotify:local URI (#5)
    handleSpotifyPlayerState({
      timestamp: '5',
      is_paused: false,
      position_as_of_timestamp: '0',
      duration: '1011000',
      track: {
        uri: 'spotify:local:::03-teaching-equals-learning:1011'
      },
      next_tracks: [{ uri: 'spotify:local:Daft+Punk:Discovery:One+More+Time:320' }]
    })
    expect(applicationStore.getState().current).toMatchObject({
      type: 'track',
      uri: 'spotify:local:::03-teaching-equals-learning:1011',
      name: '03-teaching-equals-learning',
      isLocal: true,
      album: { uri: null, name: '', images: null },
      artists: []
    })
    expect(applicationStore.getState().queue[0]).toMatchObject({
      type: 'track',
      uri: 'spotify:local:Daft+Punk:Discovery:One+More+Time:320',
      name: 'One More Time',
      isLocal: true,
      album: { uri: null, name: 'Discovery', images: null },
      artists: [{ uri: null, name: 'Daft Punk' }]
    })
  })
})

describe('queue resolution (#6), previous tracking, relinking, and clearHistory (#16)', () => {
  spotiTest(
    'resolves next_tracks (omitting unresolved stubs, including canvas) and tracks previous[] across song changes',
    async ({ trackData, canvasData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyCanvasData, handleSpotifyPlayerState } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData as any)
      handleSpotifyCanvasData(canvasData as any)
      handleSpotifyPlayerState({
        timestamp: '1',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '1000',
        playback_id: 'pb-1',
        track: { uri: 'spotify:track:1337' },
        next_tracks: [
          { uri: 'spotify:track:888' },
          // Unresolved skeleton stub (no map entry, no metadata title) -> omitted
          { uri: 'spotify:track:unresolved-stub' },
          {
            uri: 'spotify:track:unknown',
            metadata: {
              title: 'Unknown Song',
              artist_name: 'Unknown Artist',
              album_title: 'Unknown Album',
              image_url: 'spotify:image:unknownart'
            }
          }
        ]
      })

      const { queue } = applicationStore.getState()
      expect(queue).toHaveLength(2)
      expect(queue[0]).toMatchObject({
        type: 'track',
        uri: 'spotify:track:888',
        name: '888 Track',
        isLocal: false,
        canvas: null,
        images: null,
        album: {
          uri: 'spotify:album:888',
          name: '888 Album',
          images: {
            small: 'https://i.scdn.co/image/1337-32-test-image',
            medium: 'https://i.scdn.co/image/1337-150-test-image',
            large: 'https://i.scdn.co/image/1337-320-test-image'
          }
        },
        artists: [{ uri: 'spotify:artist:888', name: '888 Artist' }]
      })
      expect(queue[1]).toMatchObject({
        type: 'track',
        uri: 'spotify:track:unknown',
        name: 'Unknown Song',
        isLocal: false,
        canvas: null,
        album: { uri: null, name: 'Unknown Album', images: null },
        artists: [{ uri: null, name: 'Unknown Artist' }],
        images: { medium: 'https://i.scdn.co/image/unknownart' }
      })

      // Advancing to 888 records resolved 1337 (including its canvas) in previous[0]
      handleSpotifyPlayerState({
        timestamp: '2',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '1000',
        playback_id: 'pb-2',
        track: { uri: 'spotify:track:888' },
        next_tracks: [{ uri: 'spotify:track:1337' }]
      })

      const afterNext = applicationStore.getState()
      expect(afterNext.previous).toHaveLength(1)
      expect(afterNext.previous[0]).toMatchObject({
        uri: 'spotify:track:1337',
        name: '1337 Track',
        canvas: 'https://canvas-url-1337.mp4'
      })
      // Queue item for 1337 also exposes cached canvas passively
      expect(afterNext.queue[0]).toMatchObject({
        uri: 'spotify:track:1337',
        canvas: 'https://canvas-url-1337.mp4'
      })

      handleSpotifyPlayerState({
        timestamp: '3',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '1000',
        playback_id: 'pb-2',
        track: { uri: 'spotify:track:888' },
        next_tracks: []
      })
      expect(applicationStore.getState().queue).toEqual([])
    }
  )

  spotiTest(
    'resolves linked_from and 2026 requested_uri relinked tracks with artwork and canvas',
    async ({ trackData }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyCanvasData, handleSpotifyPlayerState } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData as any)
      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: 'spotify:track:888',
        canvas: {
          fileId: 'c-888',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:888',
          url: 'https://canvaz.scdn.co/888.mp4'
        }
      })

      // 1. V1 linked_from URI (`spotify:track:1234` -> canonical `spotify:track:888`)
      handleSpotifyPlayerState({
        timestamp: '100',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '2000',
        playback_id: 'pb-linked',
        track: {
          uri: 'spotify:track:1234',
          metadata: {
            image_url: 'spotify:image:relinkedart'
          }
        }
      })
      const linkedState = applicationStore.getState()
      expect(linkedState.isStateHealthy).toBe(true)
      expect(linkedState.current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:888',
        name: '888 Track',
        canvas: 'https://canvaz.scdn.co/888.mp4',
        images: { medium: 'https://i.scdn.co/image/relinkedart' },
        album: { uri: 'spotify:album:888', name: '888 Album' }
      })

      // 2. 2026 relinked track where playing URI is unfamiliar but metadata.requested_uri matches trackMap
      handleSpotifyPlayerState({
        timestamp: '200',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '2000',
        playback_id: 'pb-req',
        track: {
          uri: 'spotify:track:regional-alias-xyz',
          metadata: {
            requested_uri: 'spotify:track:1337'
          }
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:1337',
        name: '1337 Track'
      })
    }
  )

  spotiTest(
    'preserves durationMs and positionMs on bare pause packets and ignores is_transition_preview in history/previous',
    async ({ trackData, state1337TrackPlaying }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      handleSpotifyTrackDataV1(trackData as any)
      handleSpotifyPlayerState({ ...state1337TrackPlaying, playback_id: 'pb-1' })

      // Bare pause omitting duration & position must NOT zero them out
      handleSpotifyPlayerState({
        timestamp: '1719432114999',
        is_paused: true
      })
      const paused = applicationStore.getState()
      expect(paused.isPlaying).toBe(false)
      expect(paused.durationMs).toBe(2000)
      expect(paused.positionMs).toBe(1337)
      expect(paused.current?.uri).toBe('spotify:track:1337')

      // Mix-editor transition preview must NOT be recorded into playbackHistory or previous[]
      handleSpotifyPlayerState({
        timestamp: '1719432115500',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '2000',
        playback_id: 'pb-preview',
        track: {
          uri: 'spotify:track:888',
          metadata: { is_transition_preview: 'true' }
        }
      })
      expect(applicationStore.getState().playbackHistory).toHaveLength(1)
      expect(applicationStore.getState().previous).toEqual([])
    }
  )

  spotiTest(
    'clearHistory resets playbackHistory, previous[], and keeps latestStoredPlaybackId (#16)',
    async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState } = await import('./api-handlers')
      const { clearHistory } = await import('./file-exports/history')
      const { applicationStore } = await import('../state')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      handleSpotifyTrackDataV1(trackData as any)
      handleSpotifyPlayerState({ ...state1337TrackPlaying, playback_id: 'pb-1' })
      handleSpotifyPlayerState({ ...state888TrackPlaying, playback_id: 'pb-2' })
      expect(applicationStore.getState().playbackHistory).toHaveLength(2)
      expect(applicationStore.getState().previous).toHaveLength(1)

      await clearHistory()
      expect(applicationStore.getState().playbackHistory).toEqual([])
      expect(applicationStore.getState().previous).toEqual([])
      expect(applicationStore.getState().latestStoredPlaybackId).toBe('pb-2')
    }
  )

  spotiTest(
    'normalizes active Connect device and [0, 1] volume (including muted 0 and disable_volume targets)',
    async ({ trackData, state1337TrackPlaying }) => {
      await import('./index')
      const { handleSpotifyTrackDataV1, handleSpotifyPlayerState, handleSpotifyClusterData } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      handleSpotifyTrackDataV1(trackData as any)

      // 1. Desktop device paired with player_state
      handleSpotifyPlayerState(state1337TrackPlaying, {
        active_device_id: 'dev-pc',
        devices: {
          'dev-pc': {
            name: 'DESKTOP-RP8GPDE',
            device_type: 'COMPUTER',
            volume: 64830,
            capabilities: { disable_volume: false }
          }
        }
      })
      const firstDevice = applicationStore.getState().device
      expect(firstDevice).toEqual({
        name: 'DESKTOP-RP8GPDE',
        type: 'computer',
        volume: 0.9892,
        supportsVolume: true
      })

      // Identical cluster update preserves object reference (no redundant WS patch)
      handleSpotifyClusterData({
        active_device_id: 'dev-pc',
        devices: {
          'dev-pc': {
            name: 'DESKTOP-RP8GPDE',
            device_type: 'COMPUTER',
            volume: 64830,
            capabilities: { disable_volume: false }
          }
        }
      })
      expect(applicationStore.getState().device).toBe(firstDevice)

      // 2. Muted volume (0 -> 0, NOT null)
      handleSpotifyClusterData({
        active_device_id: 'dev-pc',
        devices: {
          'dev-pc': {
            name: 'DESKTOP-RP8GPDE',
            device_type: 'COMPUTER',
            volume: 0,
            capabilities: { disable_volume: false }
          }
        }
      })
      expect(applicationStore.getState().device).toEqual({
        name: 'DESKTOP-RP8GPDE',
        type: 'computer',
        volume: 0,
        supportsVolume: true
      })

      // 3. Hardware-only device (`disable_volume: true` -> volume: null, supportsVolume: false)
      handleSpotifyClusterData({
        active_device_id: 'dev-ios',
        devices: {
          'dev-ios': {
            name: "James's iPhone",
            device_type: 'SMARTPHONE',
            volume: 65535,
            capabilities: { disable_volume: true }
          }
        }
      })
      expect(applicationStore.getState().device).toEqual({
        name: "James's iPhone",
        type: 'smartphone',
        volume: null,
        supportsVolume: false
      })
    }
  )

  spotiTest(
    'handleSpotifyCanvasData validates https canvas URLs and rejects unsafe schemes',
    async () => {
      await import('./index')
      const { handleSpotifyCanvasData } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      for (const badUrl of [
        'javascript:alert(1)',
        'http://canvaz.scdn.co/insecure.mp4',
        'data:video/mp4;base64,AAAA',
        'https://user:pass@canvaz.scdn.co/creds.mp4',
        'not-a-url',
        ''
      ]) {
        handleSpotifyCanvasData({
          __typename: 'Track',
          uri: 'spotify:track:bad-canvas',
          canvas: {
            fileId: 'f1',
            type: 'VIDEO_LOOPING_RANDOM',
            uri: 'spotify:canvas:bad',
            url: badUrl
          }
        })
      }
      expect(applicationStore.getState().canvasMap['spotify:track:bad-canvas']).toBeUndefined()

      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: 'spotify:track:good-canvas',
        canvas: {
          fileId: 'f2',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:good',
          url: 'https://canvaz.scdn.co/good.mp4'
        }
      })
      expect(applicationStore.getState().canvasMap['spotify:track:good-canvas']?.url).toBe(
        'https://canvaz.scdn.co/good.mp4'
      )
    }
  )

  spotiTest('handleSpotifyCanvasData validates https canvas URLs and rejects unsafe schemes', async () => {
    await import('./index')
    const { handleSpotifyCanvasData } = await import('./api-handlers')
    const { applicationStore } = await import('../state')

    for (const badUrl of [
      'javascript:alert(1)',
      'http://canvaz.scdn.co/insecure.mp4',
      'data:video/mp4;base64,AAAA',
      'https://user:pass@canvaz.scdn.co/creds.mp4',
      'not-a-url',
      ''
    ]) {
      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: 'spotify:track:bad-canvas',
        canvas: {
          fileId: 'f1',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:bad',
          url: badUrl
        }
      })
    }
    expect(applicationStore.getState().canvasMap['spotify:track:bad-canvas']).toBeUndefined()

    handleSpotifyCanvasData({
      __typename: 'Track',
      uri: 'spotify:track:good-canvas',
      canvas: {
        fileId: 'f2',
        type: 'VIDEO_LOOPING_RANDOM',
        uri: 'spotify:canvas:good',
        url: 'https://canvaz.scdn.co/good.mp4'
      }
    })
    expect(applicationStore.getState().canvasMap['spotify:track:good-canvas']?.url).toBe(
      'https://canvaz.scdn.co/good.mp4'
    )
  })
})
