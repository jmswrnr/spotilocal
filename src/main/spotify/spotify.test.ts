import { spotiTest } from '../test/custom-test'
import { beforeEach, describe, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import { DEFAULT_USER_SETTINGS } from '../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('User settings', async () => {
  describe('emptyFilesWhenPaused', async () => {
    describe('disabled', () => {
      spotiTest(
        'write current track when application loaded with paused state',
        async ({ trackData, state1337TrackPaused, expected1337TrackFileWrites }) => {
          await import('./index')
          const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
            await import('./api-handlers')
          const { applicationStore } = await import('../state')

          applicationStore.setState({
            userSettings: {
              ...DEFAULT_USER_SETTINGS,
              saveTextFiles: true,
              saveMediumImage: true,
              emptyFilesWhenPaused: false
            }
          })

          vi.clearAllMocks()
          handleSpotifyTrackData(trackData)
          handleSpotifyPlayerState(state1337TrackPaused)

          await expected1337TrackFileWrites()
        }
      )
      spotiTest('do not empty files when paused', async ({ trackData, state1337TrackPlaying }) => {
        await import('./index')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('./api-handlers')
        const { applicationStore } = await import('../state')

        applicationStore.setState({
          userSettings: {
            ...DEFAULT_USER_SETTINGS,
            saveTextFiles: true,
            saveMediumImage: true,
            emptyFilesWhenPaused: false
          }
        })

        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState(state1337TrackPlaying)
        vi.clearAllMocks()
        handleSpotifyPlayerState({
          timestamp: '1719432114604',
          is_paused: true
        })
        expect(fs.writeFile).not.toBeCalled()
      })
    })
    describe('enabled', () => {
      spotiTest('do empty files when paused', async ({ trackData, expectBlankTextFilesWrites }) => {
        await import('./index')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('./api-handlers')
        const { applicationStore } = await import('../state')

        applicationStore.setState({
          userSettings: {
            ...DEFAULT_USER_SETTINGS,
            saveTextFiles: true,
            saveMediumImage: true,
            emptyFilesWhenPaused: true
          }
        })

        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState({
          timestamp: '1719432114603',
          is_paused: false,
          position_as_of_timestamp: '1337',
          track: {
            uri: 'spotify:track:1337'
          }
        })
        vi.clearAllMocks()
        handleSpotifyPlayerState({
          timestamp: '1719432114604',
          is_paused: true
        })
        await expectBlankTextFilesWrites()
      })
    })
  })

  describe('saveTextFiles and textFormat', () => {
    spotiTest(
      'formats Spotilocal.txt using custom template tokens and updates live when template changes',
      async ({ trackData, state1337TrackPlaying }) => {
        await import('./index')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('./api-handlers')
        const { applicationStore } = await import('../state')

        applicationStore.setState({
          userSettings: {
            ...DEFAULT_USER_SETTINGS,
            saveTextFiles: true,
            textFormat: '{artist} | {track} ({album})\\nNow Playing'
          }
        })

        vi.clearAllMocks()
        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState(state1337TrackPlaying)

        await vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            expect.stringContaining('Spotilocal.txt'),
            '1337 Artist | 1337 Track (1337 Album)\nNow Playing'
          )
        })

        // Updating textFormat re-writes Spotilocal.txt immediately
        vi.clearAllMocks()
        applicationStore.setState((state) => ({
          userSettings: {
            ...state.userSettings,
            textFormat: '🎵 {track}'
          }
        }))

        await vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            expect.stringContaining('Spotilocal.txt'),
            '🎵 1337 Track'
          )
        })
      }
    )

    spotiTest(
      'skips writing text files when saveTextFiles is disabled and deletes them on toggle off',
      async ({ trackData, state1337TrackPlaying }) => {
        await import('./index')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('./api-handlers')
        const { applicationStore } = await import('../state')

        applicationStore.setState({
          userSettings: {
            ...DEFAULT_USER_SETTINGS,
            saveTextFiles: false,
            saveSmallImage: false,
            saveMediumImage: false,
            saveLargeImage: false
          }
        })

        vi.clearAllMocks()
        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState(state1337TrackPlaying)

        expect(fs.writeFile).not.toBeCalled()

        // Turn on -> writes text files, then turn off -> unlinks all 4 text files
        applicationStore.setState((state) => ({
          userSettings: { ...state.userSettings, saveTextFiles: true }
        }))
        await vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            expect.stringContaining('Spotilocal.txt'),
            '1337 Track - 1337 Artist'
          )
        })

        vi.clearAllMocks()
        applicationStore.setState((state) => ({
          userSettings: { ...state.userSettings, saveTextFiles: false }
        }))
        await vi.waitFor(() => {
          expect(fs.unlink).toBeCalledWith(expect.stringContaining('Spotilocal.txt'))
          expect(fs.unlink).toBeCalledWith(expect.stringContaining('Spotilocal_Track.txt'))
          expect(fs.unlink).toBeCalledWith(expect.stringContaining('Spotilocal_Artist.txt'))
          expect(fs.unlink).toBeCalledWith(expect.stringContaining('Spotilocal_Album.txt'))
        })
      }
    )
  })
})
