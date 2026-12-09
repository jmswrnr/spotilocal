import { spotiTest } from '../../test/custom-test'

import fs from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { DEFAULT_USER_SETTINGS } from '../../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('saveJsonFile', async () => {
  describe('enabled', () => {
    spotiTest('write v2 state to json file', async ({ trackData }) => {
      await import('../index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
        await import('../api-handlers')
      const { applicationStore } = await import('../../state')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveJsonFile: true
        }
      })

      vi.clearAllMocks()
      handleSpotifyTrackData(trackData as any)
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: true,
        position_as_of_timestamp: '1337',
        duration: '2000',
        track: {
          uri: 'spotify:track:1337'
        }
      })

      expect(fs.writeFile).toBeCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal.json'),
        JSON.stringify(
          {
            schemaVersion: 2,
            isPlaying: false,
            isShuffling: false,
            repeatMode: 'off',
            positionMs: 1337,
            durationMs: 2000,
            playbackSpeed: 1,
            lastUpdatedAt: 1719432114603,
            context: null,
            device: null,
            current: {
              type: 'track',
              uri: 'spotify:track:1337',
              name: '1337 Track',
              isLocal: false,
              isExplicit: null,
              canvas: null,
              images: null,
              album: {
                uri: 'spotify:album:1337',
                name: '1337 Album',
                images: {
                  small: 'https://i.scdn.co/image/1337-64-test-image',
                  medium: 'https://i.scdn.co/image/1337-300-test-image',
                  large: 'https://i.scdn.co/image/1337-640-test-image'
                }
              },
              artists: [
                {
                  name: '1337 Artist',
                  uri: 'spotify:artist:1337'
                }
              ]
            },
            transition: null,
            queue: [],
            previous: []
          },
          null,
          2
        ),
        'utf-8'
      )
    })

    spotiTest('write v2 state to json file with canvas URL', async ({ trackData, canvasData }) => {
      await import('../index')
      const {
        handleSpotifyPlayerState,
        handleSpotifyTrackDataV1: handleSpotifyTrackData,
        handleSpotifyCanvasData
      } = await import('../api-handlers')
      const { applicationStore } = await import('../../state')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveJsonFile: true
        }
      })

      vi.clearAllMocks()
      handleSpotifyTrackData(trackData as any)
      handleSpotifyCanvasData(canvasData as any)
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: true,
        position_as_of_timestamp: '1337',
        duration: '2000',
        track: {
          uri: 'spotify:track:1337'
        }
      })

      expect(fs.writeFile).toBeCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal.json'),
        JSON.stringify(
          {
            schemaVersion: 2,
            isPlaying: false,
            isShuffling: false,
            repeatMode: 'off',
            positionMs: 1337,
            durationMs: 2000,
            playbackSpeed: 1,
            lastUpdatedAt: 1719432114603,
            context: null,
            device: null,
            current: {
              type: 'track',
              uri: 'spotify:track:1337',
              name: '1337 Track',
              isLocal: false,
              isExplicit: null,
              canvas: 'https://canvas-url-1337.mp4',
              images: null,
              album: {
                uri: 'spotify:album:1337',
                name: '1337 Album',
                images: {
                  small: 'https://i.scdn.co/image/1337-64-test-image',
                  medium: 'https://i.scdn.co/image/1337-300-test-image',
                  large: 'https://i.scdn.co/image/1337-640-test-image'
                }
              },
              artists: [
                {
                  name: '1337 Artist',
                  uri: 'spotify:artist:1337'
                }
              ]
            },
            transition: null,
            queue: [],
            previous: []
          },
          null,
          2
        ),
        'utf-8'
      )
    })

    spotiTest(
      'skips pre-playback writes, deduplicates identical JSON, and holds unresolved track until metadata or 2s fallback',
      async ({ trackData }) => {
        vi.useFakeTimers()
        try {
          await import('../index')
          const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } =
            await import('../api-handlers')
          const { applicationStore } = await import('../../state')

          const jsonCalls = () =>
            vi
              .mocked(fs.writeFile)
              .mock.calls.filter(
                (call) => call[0] === path.join('/mocked-output/dir/Output/', 'Spotilocal.json')
              )

          // Toggling saveJsonFile before any player_state must NOT write an empty boot file.
          applicationStore.setState({
            userSettings: {
              ...DEFAULT_USER_SETTINGS,
              emptyFilesWhenPaused: false,
              saveJsonFile: true
            }
          })
          expect(jsonCalls()).toHaveLength(0)

          // Unresolved track arrives before track metadata -> held (no `current: null` flash).
          handleSpotifyPlayerState({
            timestamp: '1000',
            is_paused: false,
            position_as_of_timestamp: '0',
            duration: '2000',
            track: { uri: 'spotify:track:1337' }
          })
          expect(jsonCalls()).toHaveLength(0)

          // Track metadata lands -> writes once with resolved track.
          handleSpotifyTrackDataV1(trackData as any)
          expect(jsonCalls()).toHaveLength(1)

          // Unrelated store change (identical JSON) -> deduplicated, no extra write.
          applicationStore.setState({ isLoggedIn: true })
          expect(jsonCalls()).toHaveLength(1)

          // Unknown unresolvable track -> held until 2s fallback timeout, then publishes so it never wedges.
          handleSpotifyPlayerState({
            timestamp: '2000',
            is_paused: false,
            position_as_of_timestamp: '0',
            duration: '5000',
            track: { uri: 'spotify:track:never-resolves' }
          })
          expect(jsonCalls()).toHaveLength(1)

          vi.advanceTimersByTime(2000)
          expect(jsonCalls()).toHaveLength(2)
        } finally {
          vi.useRealTimers()
        }
      }
    )
  })
})
