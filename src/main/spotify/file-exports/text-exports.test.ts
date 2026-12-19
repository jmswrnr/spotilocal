import { spotiTest } from '../../test/custom-test'

import { beforeEach, describe, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_USER_SETTINGS } from '../../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('Text and Album File Exports (ads, episodes, chapters, local files)', () => {
  spotiTest(
    'always blanks text files during ads even when emptyFilesWhenPaused is false',
    async ({ trackData, state1337TrackPlaying }) => {
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveTextFiles: true,
          emptyFilesWhenPaused: false
        }
      })

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState(state1337TrackPlaying)
      await Promise.resolve()
      await Promise.resolve()

      vi.clearAllMocks()

      // Ad playback must blank text files even though emptyFilesWhenPaused is false
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 5000),
        playback_id: 'pb-ad-1',
        track: { uri: 'spotify:ad:promo99', provider: 'ad', metadata: { is_advertisement: 'true' } }
      })

      await vi.waitFor(() => {
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
          ''
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
          ''
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Artist.txt'),
          ''
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
          ''
        )
      })
    }
  )

  spotiTest('writes text and album files for episodes, chapters, and local files', async () => {
    await import('../index')
    const { applicationStore } = await import('../../state')
    const { handleSpotifyPlayerState } = await import('../api-handlers')

    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        saveTextFiles: true,
        textFormat: '{track} | {artist} | {album}'
      }
    })

    // 1. Podcast episode
    handleSpotifyPlayerState({
      timestamp: '1700000001000',
      duration: '1800000',
      position_as_of_timestamp: '1000',
      is_playing: true,
      is_paused: false,
      playback_id: 'pb-ep-1',
      track: {
        uri: 'spotify:episode:ep1',
        metadata: {
          title: 'Episode 42',
          album_title: 'Tech Talk Show',
          artist_name: 'Tech Talk Network'
        }
      }
    })

    await vi.waitFor(() => {
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
        'Episode 42 | Tech Talk Show | Tech Talk Show'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
        'Episode 42'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
        'Tech Talk Show'
      )
    })

    vi.clearAllMocks()

    // 2. Audiobook chapter
    handleSpotifyPlayerState({
      timestamp: '1700000002000',
      duration: '900000',
      position_as_of_timestamp: '2000',
      is_playing: true,
      is_paused: false,
      playback_id: 'pb-ch-1',
      track: {
        uri: 'spotify:chapter:ch1',
        metadata: {
          title: 'Chapter 1',
          album_title: 'Dune',
          artist_name: 'Frank Herbert'
        }
      }
    })

    await vi.waitFor(() => {
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
        'Chapter 1 | Dune | Dune'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
        'Chapter 1'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
        'Dune'
      )
    })

    vi.clearAllMocks()

    // 3. Local file (URI-encoded local track)
    handleSpotifyPlayerState({
      timestamp: '1700000003000',
      duration: '210000',
      position_as_of_timestamp: '0',
      is_playing: true,
      is_paused: false,
      playback_id: 'pb-local-1',
      track: {
        uri: 'spotify:local:Local+Artist:Local+Album:Local+Song:210',
        metadata: {}
      }
    })

    await vi.waitFor(() => {
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
        'Local Song | Local Artist | Local Album'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
        'Local Song'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Artist.txt'),
        'Local Artist'
      )
      expect(fs.writeFile).toHaveBeenCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
        'Local Album'
      )
    })
  })

  spotiTest(
    'holds text and cover art writes while cold relinked playingUri resolves, then writes Release B once with zero rewrites',
    async () => {
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('../api-handlers')

      const requestedUri = 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
      const playingUri = 'spotify:track:76nVSbl4LfZVALNIJ2sm3q'

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveTextFiles: true,
          saveMediumImage: true
        }
      })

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
                  width: 300,
                  height: 300,
                  url: 'https://i.scdn.co/image/ab67616d00001e02dc21408c9baeb4180f50c4e7'
                }
              ]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      vi.clearAllMocks()

      // Relinked track starts while playingUri is still cold -> held cleanly (no Release A flash!)
      handleSpotifyPlayerState({
        timestamp: '1796997219912',
        duration: '326387',
        position_as_of_timestamp: '0',
        is_playing: true,
        is_paused: false,
        playback_id: 'pb-txt-relink',
        track: {
          uri: playingUri,
          metadata: { requested_uri: requestedUri }
        }
      })

      await Promise.resolve()
      await Promise.resolve()
      expect(fs.writeFile).not.toHaveBeenCalled()

      // +120ms later: V2 returns playingUri (Release B) -> writes Release B text + cover art ONCE
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Krack',
          albumOfTrack: {
            uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
            name: 'Nite Versions (Relinked)',
            coverArt: {
              sources: [
                {
                  width: 300,
                  height: 300,
                  url: 'https://i.scdn.co/image/ab67616d00001e02bb8bca02f672c64945486ab1'
                }
              ]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      await vi.waitFor(() => {
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
          'Krack - Soulwax'
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
          'Nite Versions (Relinked)'
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          expect.anything()
        )
      })

      vi.clearAllMocks()

      // Subsequent V2 refresh for requestedUri or duplicate playingUri -> zero extra disk writes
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
                  width: 300,
                  height: 300,
                  url: 'https://i.scdn.co/image/ab67616d00001e02dc21408c9baeb4180f50c4e7'
                }
              ]
            }
          },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      await Promise.resolve()
      await Promise.resolve()
      expect(fs.writeFile).not.toHaveBeenCalled()
    }
  )

  spotiTest(
    'freezes text, album, and image file exports during Mix Editor transition previews while honoring disable/delete and logout reset',
    async ({ trackData, state1337TrackPlaying }) => {
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { resetPlaybackState } = await import('../resolver')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveTextFiles: true,
          saveMediumImage: true,
          emptyFilesWhenPaused: true
        }
      })

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState(state1337TrackPlaying)

      await vi.waitFor(() => {
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
          expect.any(String)
        )
      })

      vi.clearAllMocks()

      // Entering a Mix Editor transition preview (`track.metadata.is_transition_preview === 'true'`)
      // must FREEZE all text/album/image file writes (zero writes during preview!), while live state exposes `isTransitionPreview: true`.
      handleSpotifyPlayerState({
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 2000),
        duration: '200000',
        position_as_of_timestamp: '1000',
        is_playing: true,
        is_paused: false,
        playback_id: 'pb-preview-1',
        context_uri: 'spotify:playlist:mix1',
        track: {
          uri: 'spotify:track:previewTrack',
          metadata: {
            title: 'Preview Only Song',
            album_title: 'Preview Album',
            artist_name: 'Preview Artist',
            is_transition_preview: 'true'
          }
        }
      })

      expect(applicationStore.getState().isTransitionPreview).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
      expect(fs.writeFile).not.toHaveBeenCalled()

      // Exiting preview back into a real track immediately resumes text, album, and image writes!
      handleSpotifyPlayerState({
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 4000),
        duration: '220000',
        position_as_of_timestamp: '500',
        is_playing: true,
        is_paused: false,
        playback_id: 'pb-real-after-preview',
        context_uri: 'spotify:playlist:mix1',
        track: {
          uri: 'spotify:track:afterPreview',
          metadata: {
            title: 'Real Resumed Song',
            album_title: 'Real Resumed Album',
            artist_name: 'Real Resumed Artist',
            image_url: 'https://i.scdn.co/image/resumed-med'
          }
        }
      })
      expect(applicationStore.getState().isTransitionPreview).toBe(false)
      await vi.waitFor(() => {
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
          'Real Resumed Song'
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
          'Real Resumed Album'
        )
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          expect.anything()
        )
      })

      // Re-enter preview before testing disable/delete and logout resets
      vi.clearAllMocks()
      handleSpotifyPlayerState({
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 6000),
        duration: '200000',
        position_as_of_timestamp: '1000',
        is_playing: true,
        is_paused: false,
        playback_id: 'pb-preview-2',
        track: {
          uri: 'spotify:track:previewTrack2',
          metadata: { title: 'Preview Again', is_transition_preview: 'true' }
        }
      })
      expect(applicationStore.getState().isTransitionPreview).toBe(true)

      // Disabling saveTextFiles while previewing STILL deletes files cleanly!
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, saveTextFiles: false }
      }))
      await vi.waitFor(() => {
        expect(fs.unlink).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt')
        )
      })

      // Re-enable, stay in preview, and verify logout (resetPlaybackState) clears preview & blanks files
      vi.clearAllMocks()
      applicationStore.setState((s) => ({
        isTransitionPreview: true,
        rawIsTransitionPreview: true,
        userSettings: { ...s.userSettings, saveTextFiles: true }
      }))
      await Promise.resolve()
      expect(fs.writeFile).not.toHaveBeenCalled()

      resetPlaybackState()
      await vi.waitFor(() => {
        expect(applicationStore.getState().isTransitionPreview).toBe(false)
        expect(fs.writeFile).toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
          ''
        )
      })
    }
  )
})
