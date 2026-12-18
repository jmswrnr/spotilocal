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

      const explicitTrackData = trackData.map((track) =>
        track.uri === 'spotify:track:1337' ? { ...track, explicit: true } : track
      )
      handleSpotifyTrackDataV1(explicitTrackData)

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
      expect(state.schemaVersion).toBe(3)
      expect(state.shuffleMode).toBe('on')
      expect(state.repeatMode).toBe('context')
      expect(state.context).toEqual({
        type: 'playlist',
        uri: 'spotify:playlist:abc123',
        name: 'Stream Mix',
        isAutoplay: false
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

      handleSpotifyTrackDataV1(trackData)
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
    ])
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
      audiobook: { name: 'Dune', authors: [{ uri: null, name: 'Frank Herbert' }] }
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

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyCanvasData(canvasData)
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

      handleSpotifyTrackDataV1(trackData)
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
      handleSpotifyTrackDataV1(trackData)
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
      handleSpotifyTrackDataV1(trackData)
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

      handleSpotifyTrackDataV1(trackData)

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

  spotiTest(
    'pins resolved relinked track per playbackId to prevent 160ms double-take under V2 and V1, keeps canvas live, survives bare pause, and protects previous[]',
    async () => {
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

      // 1. Saved Liked Songs release is already cached with live artwork (playlist/queue decoration)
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
                  width: 64,
                  height: 64,
                  url: 'https://i.scdn.co/image/ab67616d00004851dc21408c9baeb4180f50c4e7'
                },
                {
                  width: 300,
                  height: 300,
                  url: 'https://i.scdn.co/image/ab67616d00001e02dc21408c9baeb4180f50c4e7'
                },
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

      const emittedCurrents: Array<string | null> = []
      const unsub = applicationStore.subscribe(
        (s) => s.current,
        (curr) => emittedCurrents.push(curr?.uri ?? null)
      )

      // 2. Relinked playback starts: playingUri is uncached, requested_uri is cached -> emits once at 0ms
      handleSpotifyPlayerState({
        timestamp: '1796997219912',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '326387',
        playback_speed: 1,
        playback_id: 'pb-krack-1',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        },
        next_tracks: [
          {
            uri: playingUri,
            metadata: { requested_uri: requestedUri }
          }
        ]
      })

      expect(emittedCurrents).toEqual([requestedUri])
      const beforeV2 = applicationStore.getState().current
      expect(beforeV2).toMatchObject({
        type: 'track',
        uri: requestedUri,
        name: 'Krack',
        album: {
          uri: 'spotify:album:5d36tohU6hNW0AK5sdmbZI',
          images: {
            large: 'https://i.scdn.co/image/ab67616d0000b273dc21408c9baeb4180f50c4e7'
          }
        }
      })

      // 3. +160ms later, V2 returns the relinked playingUri -> MUST NOT flip current or queue[0],
      //    and MUST record linkedFromUri on trackMap[playingUri] for history consumers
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
                  width: 64,
                  height: 64,
                  url: 'https://i.scdn.co/image/ab67616d00004851bb8bca02f672c64945486ab1'
                },
                {
                  width: 300,
                  height: 300,
                  url: 'https://i.scdn.co/image/ab67616d00001e02bb8bca02f672c64945486ab1'
                },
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

      expect(applicationStore.getState().current).toBe(beforeV2)
      expect(emittedCurrents).toEqual([requestedUri])
      expect(applicationStore.getState().queue[0]?.uri).toBe(requestedUri)
      expect(applicationStore.getState().trackMap[playingUri]?.linkedFromUri).toBe(requestedUri)

      // 4. Bare pause + resume preserves the pin (no mid-song URI flip)
      handleSpotifyPlayerState({
        timestamp: '1796997225000',
        is_paused: true
      })
      handleSpotifyPlayerState({
        timestamp: '1796997226000',
        is_paused: false,
        position_as_of_timestamp: '5000',
        duration: '326387',
        playback_speed: 1,
        playback_id: 'pb-krack-1',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })
      expect(applicationStore.getState().current?.uri).toBe(requestedUri)

      // 5. Repeat-track (Play 2 with new playbackId) stays on requestedUri and records distinct Play 1 (pb-krack-1) in previous[0]
      handleSpotifyPlayerState({
        timestamp: '1796997550000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '326387',
        playback_speed: 1,
        playback_id: 'pb-krack-2',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })
      expect(applicationStore.getState().current?.uri).toBe(requestedUri)
      expect(applicationStore.getState().previous).toHaveLength(1)
      expect(applicationStore.getState().previous[0]).toMatchObject({
        uri: requestedUri,
        playbackId: 'pb-krack-1'
      })

      // 6. V1 linked_from overwrites trackMap[requestedUri] in place mid-playback -> pinned current stays put
      handleSpotifyTrackDataV1([
        {
          uri: playingUri,
          name: 'Krack',
          linked_from: { uri: requestedUri },
          album: {
            uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
            name: 'Nite Versions',
            images: [
              {
                width: 640,
                height: 640,
                url: 'https://i.scdn.co/image/ab67616d0000b273bb8bca02f672c64945486ab1'
              }
            ]
          },
          artists: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', name: 'Soulwax' }]
        }
      ])
      const pinnedAfterV1 = applicationStore.getState().current
      expect(pinnedAfterV1?.uri).toBe(requestedUri)
      if (pinnedAfterV1?.type === 'track') {
        expect(pinnedAfterV1.album?.uri).toBe('spotify:album:5d36tohU6hNW0AK5sdmbZI')
      }

      // 7. Skip to another track -> previous[0] stays pinned as requestedUri (enrichPreviousItem does NOT flip it)
      //    while late Canvas keyed under playingUri STILL attaches to previous[0]
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:next-song',
          name: 'Next Song',
          albumOfTrack: {
            uri: 'spotify:album:next-album',
            name: 'Next Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/nextart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:next-artist', profile: { name: 'Next Artist' } }]
          }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '1796997600000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_speed: 1,
        playback_id: 'pb-next',
        track: { uri: 'spotify:track:next-song' }
      })
      expect(applicationStore.getState().previous[0]?.uri).toBe(requestedUri)

      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: playingUri,
        canvas: {
          fileId: 'c-krack',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:krack',
          url: 'https://canvaz.scdn.co/krack.mp4'
        }
      })
      expect(applicationStore.getState().previous[0]?.uri).toBe(requestedUri)
      const prev0 = applicationStore.getState().previous[0]
      expect(prev0?.type === 'track' ? prev0.canvas : null).toBe('https://canvaz.scdn.co/krack.mp4')

      unsub()
    }
  )

  spotiTest(
    'does not pin artwork-less history-hydrated tracks and ignores synthetic fallback history URIs in live current',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // 1. Seed history-hydrated entry with NO live imageUriUrlMap entry + a synthetic fallback entry
      applicationStore.setState({
        trackMap: {
          'spotify:track:old-req': {
            uri: 'spotify:track:old-req',
            name: 'Hydrated Song',
            albumUri: 'spotify:album:old-album',
            artistUris: ['spotify:artist:a1']
          },
          'spotify:track:synth-only': {
            uri: 'spotify:track:synth-only',
            name: 'Synthetic Song',
            albumUri: 'spotify:track:synth-only:album',
            artistUris: ['spotify:track:synth-only:artist:0']
          }
        },
        albumMap: {
          'spotify:album:old-album': { uri: 'spotify:album:old-album', name: 'Old Album' },
          'spotify:track:synth-only:album': {
            uri: 'spotify:track:synth-only:album',
            name: 'Synth Album'
          }
        },
        artistMap: {
          'spotify:artist:a1': { uri: 'spotify:artist:a1', name: 'Artist 1' },
          'spotify:track:synth-only:artist:0': {
            uri: 'spotify:track:synth-only:artist:0',
            name: 'Synth Artist'
          }
        },
        imageUriUrlMap: {}
      })

      // Synthetic fallback track must NOT surface bogus `:album` / `:artist:0` URIs into live current
      handleSpotifyPlayerState({
        timestamp: '100',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-synth',
        track: { uri: 'spotify:track:synth-only' }
      })
      expect(applicationStore.getState().current).toBeNull()

      // Artwork-less history-hydrated requested_uri resolves initially, is NOT pinned,
      // and upgrades cleanly once live playingUri with artwork arrives
      handleSpotifyPlayerState({
        timestamp: '200',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-hydrated',
        track: {
          uri: 'spotify:track:new-play',
          metadata: { requested_uri: 'spotify:track:old-req' }
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:old-req',
        album: { uri: 'spotify:album:old-album', images: null }
      })

      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:new-play',
          name: 'Hydrated Song',
          albumOfTrack: {
            uri: 'spotify:album:new-album',
            name: 'New Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/liveart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:a1', profile: { name: 'Artist 1' } }]
          }
        }
      ])

      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:new-play',
        album: {
          uri: 'spotify:album:new-album',
          images: { medium: 'https://i.scdn.co/image/liveart' }
        }
      })
    }
  )

  spotiTest(
    'keeps isExplicit null when contentRating.label is missing/empty and upgrades pinned active current with late explicit & canvas from playingUri, while logout clears pin and retains aliases',
    async () => {
      await import('./index')
      const { handleSpotifyCanvasData, handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
        await import('./api-handlers')
      const { resetPlaybackState } = await import('./resolver')
      const { applicationStore } = await import('../state')

      const requestedUri = 'spotify:track:req-no-rating'
      const playingUri = 'spotify:track:play-with-rating'

      // Empty contentRating object (label missing) must map to isExplicit: null, NEVER false
      handleSpotifyTrackDataV2([
        {
          uri: requestedUri,
          name: 'Explicit Test Song',
          contentRating: {},
          albumOfTrack: {
            uri: 'spotify:album:req-album',
            name: 'Req Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/reqart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:a1', profile: { name: 'Artist 1' } }]
          }
        }
      ])

      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-exp-1',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })

      const initial = applicationStore.getState().current
      expect(initial).toMatchObject({
        type: 'track',
        uri: requestedUri,
        isExplicit: null,
        canvas: null
      })

      // Late V2 response for playingUri carries contentRating: EXPLICIT -> upgrades isExplicit on
      // pinned active current from null -> true WITHOUT flipping uri or album
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Explicit Test Song',
          contentRating: { label: 'EXPLICIT' },
          albumOfTrack: {
            uri: 'spotify:album:play-album',
            name: 'Play Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/playart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:a1', profile: { name: 'Artist 1' } }]
          }
        }
      ])

      const afterExplicit = applicationStore.getState().current
      expect(afterExplicit).toMatchObject({
        type: 'track',
        uri: requestedUri,
        isExplicit: true,
        album: {
          uri: 'spotify:album:req-album',
          images: { medium: 'https://i.scdn.co/image/reqart' }
        }
      })

      // Late Canvas keyed under playingUri also attaches live onto pinned active current
      handleSpotifyCanvasData({
        __typename: 'Track',
        uri: playingUri,
        canvas: {
          fileId: 'c-exp',
          type: 'VIDEO_LOOPING_RANDOM',
          uri: 'spotify:canvas:exp',
          url: 'https://canvaz.scdn.co/exp.mp4'
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: requestedUri,
        canvas: 'https://canvaz.scdn.co/exp.mp4'
      })

      // Logout clears active pin while retaining linkedFromUri alias for history tracks
      applicationStore.setState({
        playbackHistory: [{ trackUri: playingUri, timestamp: 1000 }]
      })
      resetPlaybackState()
      expect(applicationStore.getState().trackMap[playingUri]?.linkedFromUri).toBe(requestedUri)
      expect(applicationStore.getState().trackMap[requestedUri]).toBeDefined()

      // Re-login playing the same playbackId resolves fresh (pin was cleared on logout)
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Explicit Test Song',
          contentRating: { label: 'EXPLICIT' },
          albumOfTrack: {
            uri: 'spotify:album:play-album',
            name: 'Play Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/playart' }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:a1', profile: { name: 'Artist 1' } }]
          }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-exp-1',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: playingUri,
        album: { uri: 'spotify:album:play-album' }
      })
    }
  )

  spotiTest(
    'prevents cross-release meta.image_url contamination on relinked current, queue, and previous, and pins current.images across frames',
    async () => {
      await import('./index')
      const { getArtworkUrl } = await import('@spotilocal/client/helpers')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1, handleSpotifyTrackDataV2 } =
        await import('./api-handlers')
      const { applicationStore } = await import('../state')

      const requestedUri = 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
      const playingUri = 'spotify:track:76nVSbl4LfZVALNIJ2sm3q'
      const releaseACover = 'https://i.scdn.co/image/ab67616d0000b273dc21408c9baeb4180f50c4e7'
      const releaseBCover = 'https://i.scdn.co/image/ab67616d0000b273bb8bca02f672c64945486ab1'

      handleSpotifyTrackDataV2([
        {
          uri: requestedUri,
          name: 'Krack',
          albumOfTrack: {
            uri: 'spotify:album:5d36tohU6hNW0AK5sdmbZI',
            name: 'Nite Versions',
            coverArt: {
              sources: [{ width: 640, height: 640, url: releaseACover }]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      // Frame 1: real Spotify Connect player_state carries Release B's image_url in track.metadata
      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '326387',
        playback_id: 'pb-art-1',
        track: {
          uri: playingUri,
          metadata: {
            requested_uri: requestedUri,
            album_uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
            image_large_url: releaseBCover
          }
        },
        next_tracks: [
          {
            uri: playingUri,
            metadata: {
              requested_uri: requestedUri,
              album_uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
              image_large_url: releaseBCover
            }
          }
        ]
      })

      const curr1 = applicationStore.getState().current
      expect(curr1).toMatchObject({
        type: 'track',
        uri: requestedUri,
        images: null,
        album: { uri: 'spotify:album:5d36tohU6hNW0AK5sdmbZI' }
      })
      expect(getArtworkUrl(curr1)).toBe(releaseACover)
      expect(getArtworkUrl(applicationStore.getState().queue[0])).toBe(releaseACover)

      // Frame 2: even if a second frame adds image_url under requestedUri or playingUri, pinned current.images stays put
      handleSpotifyPlayerState({
        timestamp: '1160',
        is_paused: false,
        position_as_of_timestamp: '160',
        duration: '326387',
        playback_id: 'pb-art-1',
        track: {
          uri: playingUri,
          metadata: {
            requested_uri: requestedUri,
            image_large_url: 'https://i.scdn.co/image/late-frame2-art'
          }
        }
      })
      expect(applicationStore.getState().current).toBe(curr1)
      expect(getArtworkUrl(applicationStore.getState().current)).toBe(releaseACover)

      // Skip to another track, then V1 aliases requestedUri -> playingUri -> previous[0] keeps Release A cover
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:other',
          name: 'Other',
          albumOfTrack: {
            uri: 'spotify:album:other',
            name: 'Other Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/other' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:other', profile: { name: 'Other' } }] }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '100000',
        playback_id: 'pb-other',
        track: { uri: 'spotify:track:other' }
      })
      handleSpotifyTrackDataV1([
        {
          uri: playingUri,
          name: 'Krack',
          linked_from: { uri: requestedUri },
          album: {
            uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
            name: 'Nite Versions',
            images: [{ width: 640, height: 640, url: releaseBCover }]
          },
          artists: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', name: 'Soulwax' }]
        }
      ])
      expect(applicationStore.getState().previous[0]?.uri).toBe(requestedUri)
      expect(applicationStore.getState().previous[0]?.images).toBeNull()
      expect(getArtworkUrl(applicationStore.getState().previous[0])).toBe(releaseACover)
    }
  )

  spotiTest(
    'preserves previous[] tracker across bare pause on unpinned relinks, avoids duplicate previous[] on repeat-after-V1, enriches V2 fast-skip & queue isExplicit, and retains linked albums/artists on logout',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1, handleSpotifyTrackDataV2 } =
        await import('./api-handlers')
      const { resetPlaybackState } = await import('./resolver')
      const { applicationStore } = await import('../state')

      const requestedUri = 'spotify:track:req-edge'
      const playingUri = 'spotify:track:play-edge'

      // 1. Bare pause during unpinned artwork-less hydrated track must NOT push a ghost previous[0] on resume
      applicationStore.setState({
        trackMap: {
          [requestedUri]: {
            uri: requestedUri,
            name: 'Edge Song',
            albumUri: 'spotify:album:req-edge',
            artistUris: ['spotify:artist:edge']
          }
        },
        albumMap: { 'spotify:album:req-edge': { uri: 'spotify:album:req-edge', name: 'Req Edge' } },
        artistMap: { 'spotify:artist:edge': { uri: 'spotify:artist:edge', name: 'Edge Artist' } },
        imageUriUrlMap: {}
      })

      handleSpotifyPlayerState({
        timestamp: '1000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-bare-1',
        track: { uri: playingUri, metadata: { requested_uri: requestedUri } }
      })
      // Bare pause
      handleSpotifyPlayerState({ timestamp: '1100', is_paused: true })
      // V2 playingUri arrives with live artwork -> upgrades current to playingUri without ghost previous[0]
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Edge Song',
          albumOfTrack: {
            uri: 'spotify:album:play-edge',
            name: 'Play Edge',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/playedge' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:edge', profile: { name: 'Edge Artist' } }] }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '1200',
        is_paused: false,
        position_as_of_timestamp: '100',
        duration: '200000',
        playback_id: 'pb-bare-1',
        track: { uri: playingUri, metadata: { requested_uri: requestedUri } }
      })
      expect(applicationStore.getState().previous).toHaveLength(0)

      // 2. Fast-skip V2 relinked track with isExplicit: null -> late playingUri explicit upgrades previous[0] AND queue[0]
      const reqFast = 'spotify:track:req-fast'
      const playFast = 'spotify:track:play-fast'
      handleSpotifyTrackDataV2([
        {
          uri: reqFast,
          name: 'Fast Skip Song',
          albumOfTrack: {
            uri: 'spotify:album:req-fast',
            name: 'Fast Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/fastart' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:fast', profile: { name: 'Fast Artist' } }] }
        },
        {
          uri: 'spotify:track:after-fast',
          name: 'After Fast',
          albumOfTrack: {
            uri: 'spotify:album:after-fast',
            name: 'After Album',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/afterart' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:after', profile: { name: 'After Artist' } }] }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '2000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-fast-1',
        track: { uri: playFast, metadata: { requested_uri: reqFast } }
      })
      handleSpotifyPlayerState({
        timestamp: '2100',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-after-1',
        track: { uri: 'spotify:track:after-fast' },
        next_tracks: [{ uri: playFast, metadata: { requested_uri: reqFast } }]
      })
      expect(applicationStore.getState().previous[0]).toMatchObject({
        uri: reqFast,
        isExplicit: null
      })

      handleSpotifyTrackDataV2([
        {
          uri: playFast,
          name: 'Fast Skip Song',
          contentRating: { label: 'EXPLICIT' },
          albumOfTrack: {
            uri: 'spotify:album:play-fast',
            name: 'Fast Album Play',
            coverArt: {
              sources: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/fastplay' }]
            }
          },
          artists: { items: [{ uri: 'spotify:artist:fast', profile: { name: 'Fast Artist' } }] }
        }
      ])
      expect(applicationStore.getState().previous[0]).toMatchObject({
        uri: reqFast,
        isExplicit: true
      })
      expect(applicationStore.getState().queue[0]).toMatchObject({
        uri: reqFast,
        isExplicit: true
      })

      // 3. Repeat-track after mid-song V1 alias records pb-v1-rep-1 cleanly on reqFast (no ghost playFast)
      //    and does not duplicate on subsequent updates for pb-v1-rep-2
      handleSpotifyPlayerState({
        timestamp: '3000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-v1-rep-1',
        track: { uri: playFast, metadata: { requested_uri: reqFast } }
      })
      const prevLenBeforeRepeat = applicationStore.getState().previous.length
      handleSpotifyTrackDataV1([
        {
          uri: playFast,
          name: 'Fast Skip Song',
          linked_from: { uri: reqFast },
          album: {
            uri: 'spotify:album:play-fast',
            name: 'Fast Album Play',
            images: [{ width: 300, height: 300, url: 'https://i.scdn.co/image/fastplay' }]
          },
          artists: [{ uri: 'spotify:artist:fast', name: 'Fast Artist' }]
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '3500',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '200000',
        playback_id: 'pb-v1-rep-2',
        track: { uri: playFast, metadata: { requested_uri: reqFast } }
      })
      expect(applicationStore.getState().previous).toHaveLength(prevLenBeforeRepeat + 1)
      expect(applicationStore.getState().previous[0]).toMatchObject({
        uri: reqFast,
        playbackId: 'pb-v1-rep-1'
      })
      handleSpotifyPlayerState({
        timestamp: '3600',
        is_paused: false,
        position_as_of_timestamp: '100',
        duration: '200000',
        playback_id: 'pb-v1-rep-2',
        track: { uri: playFast, metadata: { requested_uri: reqFast } }
      })
      expect(applicationStore.getState().previous).toHaveLength(prevLenBeforeRepeat + 1)

      // 4. Logout retains linked track's album & artists too (no dangling albumUri)
      applicationStore.setState({
        playbackHistory: [{ trackUri: playingUri, timestamp: 1000 }]
      })
      resetPlaybackState()
      const afterLogout = applicationStore.getState()
      expect(afterLogout.trackMap[requestedUri]).toBeDefined()
      expect(afterLogout.albumMap['spotify:album:req-edge']).toBeDefined()
      expect(afterLogout.albumMap['spotify:album:play-edge']).toBeDefined()
      expect(afterLogout.artistMap['spotify:artist:edge']).toBeDefined()
    }
  )

  spotiTest(
    'v3 state model: uid/source/playbackId/playedAt, back-to-back identical plays, shuffleMode smart, context.type + isAutoplay, episode V2, paused speed 0, bare pause preservation, and queue effectiveIndex',
    async () => {
      await import('./resolver')
      const { applicationStore } = await import('../state')
      const { handleSpotifyEpisodeDataV2, handleSpotifyPlayerState, handleSpotifyTrackDataV2 } =
        await import('./api-handlers')

      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:x',
          name: 'Track X',
          duration: { totalMilliseconds: 180_000 },
          albumOfTrack: { uri: 'spotify:album:ax', name: 'Album X', coverArt: { sources: [] } },
          artists: { items: [{ uri: 'spotify:artist:arx', profile: { name: 'Artist X' } }] }
        },
        {
          uri: 'spotify:track:y',
          name: 'Track Y',
          duration: { totalMilliseconds: 210_000 },
          albumOfTrack: { uri: 'spotify:album:ay', name: 'Album Y', coverArt: { sources: [] } },
          artists: { items: [{ uri: 'spotify:artist:ary', profile: { name: 'Artist Y' } }] }
        }
      ])

      // 1. Back-to-back identical requests (@alice(X) -> @bob(X) -> @charlie(Y)) all preserved with distinct playbackId/uid/playedAt
      handleSpotifyPlayerState({
        timestamp: '10000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-alice',
        context_uri: 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq', // DJ playlist
        options: { shuffling_context: true, modes: { context_enhancement: 'RECOMMENDATION' } },
        track: {
          uri: 'spotify:track:x',
          uid: 'q1',
          provider: 'queue',
          metadata: { iteration: '0' }
        },
        next_tracks: [
          { uri: 'spotify:track:x', uid: 'q2', provider: 'queue', metadata: { iteration: '1' } },
          { uri: 'spotify:meta:page_loader', metadata: {} },
          { uri: 'spotify:track:y', uid: 'q3', provider: 'autoplay', metadata: {} }
        ]
      })

      let s = applicationStore.getState()
      expect(s.shuffleMode).toBe('smart')
      expect(s.context).toMatchObject({ type: 'dj', isAutoplay: false })
      expect(s.current).toMatchObject({
        uri: 'spotify:track:x',
        uid: 'q1', // iteration '0' omitted
        source: 'queue',
        playbackId: 'pb-alice',
        durationMs: 180_000
      })
      expect(s.queue).toHaveLength(2)
      expect(s.queue[0]).toMatchObject({ uri: 'spotify:track:x', uid: 'q2:1', source: 'queue' })
      expect(s.queue[1]).toMatchObject({ uri: 'spotify:track:y', uid: 'q3', source: 'autoplay' })
      const queue0RefBefore = s.queue[0]

      // Changing queue[1] only preserves queue[0] object reference!
      handleSpotifyPlayerState({
        timestamp: '10500',
        is_paused: false,
        position_as_of_timestamp: '500',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-alice',
        track: { uri: 'spotify:track:x', uid: 'q1', provider: 'queue', metadata: {} },
        next_tracks: [
          { uri: 'spotify:track:x', uid: 'q2', provider: 'queue', metadata: { iteration: '1' } }
        ]
      })
      expect(applicationStore.getState().queue[0]).toBe(queue0RefBefore)

      // Advance to @bob(X) then @charlie(Y)
      handleSpotifyPlayerState({
        timestamp: '20000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-bob',
        context_uri: 'spotify:user:alice:collection',
        context_metadata: { 'autoplay.is_autoplay': 'true' },
        track: {
          uri: 'spotify:track:x',
          uid: 'q2',
          provider: 'queue',
          metadata: { iteration: '1' }
        }
      })
      handleSpotifyPlayerState({
        timestamp: '30000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '210000',
        playback_speed: 1,
        playback_id: 'pb-charlie',
        context_uri: 'spotify:user:alice:collection:your-episodes',
        track: { uri: 'spotify:track:y', uid: 'q3', provider: 'autoplay', metadata: {} }
      })

      s = applicationStore.getState()
      expect(s.context).toMatchObject({ type: 'your_episodes', isAutoplay: true })
      expect(s.previous).toHaveLength(2)
      expect(s.previous[0]).toMatchObject({
        uri: 'spotify:track:x',
        playbackId: 'pb-bob',
        uid: 'q2:1',
        source: 'queue'
      })
      expect(s.previous[1]).toMatchObject({
        uri: 'spotify:track:x',
        playbackId: 'pb-alice',
        uid: 'q1',
        source: 'queue'
      })
      expect(typeof s.previous[0].playedAt).toBe('number')

      // 2. Bare pause preserves currentPlaybackId & sets playbackSpeed === 0
      handleSpotifyPlayerState({
        timestamp: '35000',
        is_paused: true,
        position_as_of_timestamp: '5000'
      })
      s = applicationStore.getState()
      expect(s.isPlaying).toBe(false)
      expect(s.playbackSpeed).toBe(0)
      expect(s.currentPlaybackId).toBe('pb-charlie')

      // 3. Episode V2 data resolves episodes in current AND queue[]
      handleSpotifyEpisodeDataV2([
        {
          uri: 'spotify:episode:ep99',
          name: 'Deep Dive Ep 99',
          duration: { totalMilliseconds: 3_600_000 },
          contentRating: { label: 'EXPLICIT' },
          coverArt: { sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/ep99' }] },
          podcastV2: {
            data: {
              uri: 'spotify:show:sh99',
              name: 'Deep Dive Show',
              publisher: { name: 'Deep Media' },
              coverArt: {
                sources: [{ width: 640, height: 640, url: 'https://i.scdn.co/image/sh99' }]
              }
            }
          }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '40000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '3600000',
        playback_speed: 1.25,
        playback_id: 'pb-ep99',
        track: { uri: 'spotify:episode:ep99', provider: 'context', metadata: {} }
      })
      s = applicationStore.getState()
      expect(s.current).toMatchObject({
        type: 'episode',
        uri: 'spotify:episode:ep99',
        name: 'Deep Dive Ep 99',
        durationMs: 3_600_000,
        isExplicit: true,
        show: { uri: 'spotify:show:sh99', name: 'Deep Dive Show', publisher: 'Deep Media' }
      })

      // 4. Cold requested_uri fallback (spotify:track:-guarded) works without trackMap entry
      handleSpotifyPlayerState({
        timestamp: '50000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '190000',
        playback_speed: 1,
        playback_id: 'pb-cold',
        track: {
          uri: 'spotify:track:coldPlaying',
          metadata: {
            requested_uri: 'spotify:track:coldRequested',
            title: 'Cold Relink',
            artist_name: 'Cold Artist',
            album_title: 'Cold Album'
          }
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'track',
        uri: 'spotify:track:coldRequested',
        name: 'Cold Relink'
      })

      // 5. Real Spotify Connect context_metadata['autoplay.is_autoplay'] === 'true' & user:collection:tracks / albums
      handleSpotifyPlayerState({
        timestamp: '55000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-ctx-1',
        context_uri: 'spotify:user:alice:collection:tracks',
        context_metadata: { 'autoplay.is_autoplay': 'true' },
        track: { uri: 'spotify:track:x', provider: 'queue', metadata: {} }
      })
      expect(applicationStore.getState().context).toMatchObject({
        type: 'liked_songs',
        isAutoplay: true
      })
      expect(applicationStore.getState().current).toMatchObject({ source: 'queue' })

      handleSpotifyPlayerState({
        timestamp: '56000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-ctx-2',
        context_uri: 'spotify:user:alice:collection:albums',
        track: { uri: 'spotify:track:x', provider: 'context', metadata: {} }
      })
      expect(applicationStore.getState().context).toMatchObject({
        type: 'collection',
        isAutoplay: false
      })

      // 6. Queue wrap-around spotify:delimiter preserves transitionIn under repeatMode='context'
      //    and breaks adjacency under repeatMode='off'; hidden_in_queue & ad break adjacency.
      const mixInMeta = {
        'audio.fade_overlap': '8000',
        'audio.fade_in_start_time': '0',
        'audio.fade_in_duration': '8000'
      }
      handleSpotifyPlayerState({
        timestamp: '60000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-delim-ctx',
        options: { shuffling_context: false, repeating_context: true, repeating_track: false },
        track: {
          uri: 'spotify:track:x',
          metadata: { 'audio.fade_out_start_time': '172000', 'audio.fade_out_duration': '8000' }
        },
        next_tracks: [
          { uri: 'spotify:delimiter', metadata: {} },
          { uri: 'spotify:track:y', uid: 'wrap-1', metadata: mixInMeta }
        ]
      })
      expect(applicationStore.getState().queue).toHaveLength(1)
      expect(applicationStore.getState().queue[0].transitionIn).toMatchObject({
        kind: 'mix',
        durationMs: 8000
      })

      // Same delimiter under repeatMode='off' breaks adjacency -> transitionIn === null
      handleSpotifyPlayerState({
        timestamp: '61000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-delim-off',
        options: { shuffling_context: false, repeating_context: false, repeating_track: false },
        track: {
          uri: 'spotify:track:x',
          metadata: { 'audio.fade_out_start_time': '172000', 'audio.fade_out_duration': '8000' }
        },
        next_tracks: [
          { uri: 'spotify:delimiter', metadata: {} },
          { uri: 'spotify:track:y', uid: 'wrap-2', metadata: mixInMeta }
        ]
      })
      expect(applicationStore.getState().queue).toHaveLength(1)
      expect(applicationStore.getState().queue[0].transitionIn).toBeNull()

      // Omitted audible ad & hidden_in_queue both break adjacency for following queued items
      handleSpotifyPlayerState({
        timestamp: '62000',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '180000',
        playback_speed: 1,
        playback_id: 'pb-hidden-ad',
        options: { shuffling_context: false, repeating_context: false, repeating_track: false },
        track: {
          uri: 'spotify:track:x',
          metadata: { 'audio.fade_out_start_time': '172000', 'audio.fade_out_duration': '8000' }
        },
        next_tracks: [
          { uri: 'spotify:ad:break1', provider: 'ad', metadata: { is_advertisement: 'true' } },
          {
            uri: 'spotify:track:y',
            uid: 'after-ad',
            metadata: {
              ...mixInMeta,
              'audio.fade_out_start_time': '200000',
              'audio.fade_out_duration': '8000'
            }
          },
          { uri: 'spotify:track:x', metadata: { hidden_in_queue: 'true' } },
          { uri: 'spotify:track:x', uid: 'after-hidden', metadata: mixInMeta }
        ]
      })
      const qAfterHidden = applicationStore.getState().queue
      expect(qAfterHidden).toHaveLength(2)
      expect(qAfterHidden[0].transitionIn).toBeNull()
      expect(qAfterHidden[1].transitionIn).toBeNull()
    }
  )

  spotiTest(
    'detects audiobook chapters via is_audiobook_chapter and content_type in current and queue, and extracts author_* / authors / audiobook_* / show_uri metadata',
    async () => {
      await import('./index')
      const { handleSpotifyPlayerState } = await import('./api-handlers')
      const { applicationStore } = await import('../state')

      // 1. Current chapter detected via is_audiobook_chapter='true', extracting author_name/author_uri + author_name:1 + audiobook_uri/audiobook_title
      handleSpotifyPlayerState({
        timestamp: '100',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '600000',
        playback_id: 'pb-ch-1',
        track: {
          uri: 'spotify:episode:chFromFlag',
          metadata: {
            title: 'Prologue',
            is_audiobook_chapter: 'true',
            audiobook_uri: 'spotify:audiobook:book1',
            audiobook_title: 'The Hobbit',
            album_title: 'Fallback Album',
            author_name: 'J.R.R. Tolkien',
            author_uri: 'spotify:author:tolkien',
            'author_name:1': 'Andy Serkis',
            'author_uri:1': 'spotify:author:serkis',
            artist_name: 'Wrong Artist Fallback'
          }
        },
        next_tracks: [
          {
            uri: 'spotify:episode:chFromContentType',
            metadata: {
              title: 'Chapter 1',
              content_type: 'chapter',
              show_uri: 'spotify:show:book2',
              show_name: 'Project Hail Mary',
              authors: 'Andy Weir, Ray Porter'
            }
          },
          {
            uri: 'spotify:episode:chFromJsonAuthors',
            metadata: {
              title: 'Chapter 2',
              is_audiobook_chapter: 'true',
              audiobook_uri: 'spotify:audiobook:book3',
              audiobook_title: 'Foundation',
              authors: '[{"name":"Isaac Asimov","uri":"spotify:author:asimov"}]'
            }
          },
          {
            uri: 'spotify:episode:chFallbackArtist',
            metadata: {
              title: 'Chapter 3',
              content_type: 'chapter',
              album_title: 'Dune',
              artist_name: 'Frank Herbert'
            }
          }
        ]
      })

      const state = applicationStore.getState()
      expect(state.current).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chFromFlag',
        name: 'Prologue',
        audiobook: {
          uri: 'spotify:audiobook:book1',
          name: 'The Hobbit',
          authors: [
            { uri: 'spotify:author:tolkien', name: 'J.R.R. Tolkien' },
            { uri: 'spotify:author:serkis', name: 'Andy Serkis' }
          ]
        }
      })

      expect(state.queue).toHaveLength(3)
      expect(state.queue[0]).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chFromContentType',
        name: 'Chapter 1',
        audiobook: {
          uri: 'spotify:show:book2',
          name: 'Project Hail Mary',
          authors: [
            { uri: null, name: 'Andy Weir' },
            { uri: null, name: 'Ray Porter' }
          ]
        }
      })
      expect(state.queue[1]).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chFromJsonAuthors',
        name: 'Chapter 2',
        audiobook: {
          uri: 'spotify:audiobook:book3',
          name: 'Foundation',
          authors: [{ uri: 'spotify:author:asimov', name: 'Isaac Asimov' }]
        }
      })
      expect(state.queue[2]).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chFallbackArtist',
        name: 'Chapter 3',
        audiobook: {
          uri: null,
          name: 'Dune',
          authors: [{ uri: null, name: 'Frank Herbert' }]
        }
      })

      // 2. Current chapter detected via content_type='chapter' with show_uri fallback
      handleSpotifyPlayerState({
        timestamp: '200',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '500000',
        playback_id: 'pb-ch-2',
        track: {
          uri: 'spotify:episode:chCurrentContentType',
          metadata: {
            title: 'Epilogue',
            content_type: 'chapter',
            show_uri: 'spotify:show:book4',
            audiobook_title: 'Neuromancer',
            'author_name:0': 'William Gibson',
            'author_uri:0': 'spotify:author:gibson'
          }
        }
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chCurrentContentType',
        name: 'Epilogue',
        audiobook: {
          uri: 'spotify:show:book4',
          name: 'Neuromancer',
          authors: [{ uri: 'spotify:author:gibson', name: 'William Gibson' }]
        }
      })

      // 3. Multi-author `authors` preserved alongside primary `author_name`/`author_uri`, whitespace URIs/titles trimmed,
      //    and `author_name` takes priority over single-entry `authors`
      handleSpotifyPlayerState({
        timestamp: '300',
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '500000',
        playback_id: 'pb-ch-3',
        track: {
          uri: 'spotify:episode:chMultiAuthors',
          metadata: {
            title: 'Chapter 4',
            is_audiobook_chapter: 'true',
            audiobook_uri: '   ',
            show_uri: 'spotify:show:book5',
            audiobook_title: '   ',
            show_name: 'Co-Authored Book',
            author_name: 'Andy Weir',
            author_uri: 'spotify:author:weir',
            authors: 'Andy Weir, Ray Porter'
          }
        },
        next_tracks: [
          {
            uri: 'spotify:episode:chPrimaryOverSingleAuthors',
            metadata: {
              title: 'Chapter 5',
              content_type: 'chapter',
              author_name: 'Primary Author',
              author_uri: '   ',
              authors: 'Fallback Author'
            }
          }
        ]
      })
      expect(applicationStore.getState().current).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chMultiAuthors',
        audiobook: {
          uri: 'spotify:show:book5',
          name: 'Co-Authored Book',
          authors: [
            { uri: 'spotify:author:weir', name: 'Andy Weir' },
            { uri: null, name: 'Ray Porter' }
          ]
        }
      })
      expect(applicationStore.getState().queue[0]).toMatchObject({
        type: 'chapter',
        uri: 'spotify:episode:chPrimaryOverSingleAuthors',
        audiobook: {
          authors: [{ uri: null, name: 'Primary Author' }]
        }
      })
    }
  )
})
