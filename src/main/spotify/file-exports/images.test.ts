import { spotiTest } from '../../test/custom-test'

import fs from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { DEFAULT_USER_SETTINGS, transparent1px } from '../../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('Cover Art Sizes', async () => {
  describe('Handle changing settings', () => {
    spotiTest('Deletes unused images', async () => {
      const { applicationStore } = await import('../../state')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: true,
          saveMediumImage: true,
          saveLargeImage: true
        }
      })
      const initFiles = await import('../index').then((module) => module.initFiles)
      initFiles()
      vi.clearAllMocks()
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: false,
          saveMediumImage: false,
          saveLargeImage: false
        }
      })
      await Promise.all([
        vi.waitFor(() => {
          expect(fs.unlink).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Small.png')
          )
        }),
        vi.waitFor(() => {
          expect(fs.unlink).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png')
          )
        }),
        vi.waitFor(() => {
          expect(fs.unlink).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png')
          )
        })
      ])
    })

    spotiTest('Empties used images', async () => {
      const { applicationStore } = await import('../../state')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: false,
          saveMediumImage: false,
          saveLargeImage: false
        }
      })
      await import('../index')
      vi.clearAllMocks()
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: true,
          saveMediumImage: true,
          saveLargeImage: true
        }
      })
      await Promise.all([
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Small.png'),
            transparent1px
          )
        }),
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
            transparent1px
          )
        }),
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png'),
            transparent1px
          )
        })
      ])
    })
  })
  describe('when using emptyFilesWhenPaused', () => {
    spotiTest(
      'updates correct files when play state changes',
      async ({ trackData, state1337TrackPlaying, state1337TrackPaused }) => {
        await import('../index')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('../api-handlers')
        const { applicationStore } = await import('../../state')
        applicationStore.setState({
          userSettings: {
            ...DEFAULT_USER_SETTINGS,
            emptyFilesWhenPaused: true,
            saveSmallImage: false,
            saveMediumImage: false,
            saveLargeImage: true
          }
        })
        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState(state1337TrackPlaying)
        await Promise.all([
          vi.waitFor(() => {
            expect(fs.writeFile).toBeCalledWith(
              path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png'),
              'mock-fetched-image-https://i.scdn.co/image/1337-640-test-image'
            )
          })
        ])
        handleSpotifyPlayerState(state1337TrackPaused)
        await Promise.all([
          vi.waitFor(() => {
            expect(fs.writeFile).toBeCalledWith(
              path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png'),
              transparent1px
            )
          })
        ])
      }
    )
  })
  describe('All Enabled', async () => {
    spotiTest('saves all 3 images', async ({ trackData, state1337TrackPlaying }) => {
      await import('../index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
        await import('../api-handlers')
      const { applicationStore } = await import('../../state')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: true,
          saveMediumImage: true,
          saveLargeImage: true
        }
      })
      handleSpotifyTrackData(trackData)
      handleSpotifyPlayerState(state1337TrackPlaying)
      await Promise.all([
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Small.png'),
            'mock-fetched-image-https://i.scdn.co/image/1337-64-test-image'
          )
        }),
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
            'mock-fetched-image-https://i.scdn.co/image/1337-300-test-image'
          )
        }),
        vi.waitFor(() => {
          expect(fs.writeFile).toBeCalledWith(
            path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png'),
            'mock-fetched-image-https://i.scdn.co/image/1337-640-test-image'
          )
        })
      ])
    })
  })
  spotiTest('saveSmallImage Only', async ({ trackData, state1337TrackPlaying }) => {
    await import('../index')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
      await import('../api-handlers')
    const { applicationStore } = await import('../../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        emptyFilesWhenPaused: false,
        saveSmallImage: true,
        saveMediumImage: false,
        saveLargeImage: false
      }
    })
    vi.clearAllMocks()
    handleSpotifyTrackData(trackData)
    handleSpotifyPlayerState(state1337TrackPlaying)
    await Promise.all([
      vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Small.png'),
          'mock-fetched-image-https://i.scdn.co/image/1337-64-test-image'
        )
      })
    ])
  })
  spotiTest('saveMediumImage Only', async ({ trackData, state1337TrackPlaying }) => {
    await import('../index')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
      await import('../api-handlers')
    const { applicationStore } = await import('../../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        emptyFilesWhenPaused: false,
        saveSmallImage: false,
        saveMediumImage: true,
        saveLargeImage: false
      }
    })
    vi.clearAllMocks()
    handleSpotifyTrackData(trackData)
    handleSpotifyPlayerState(state1337TrackPlaying)
    await Promise.all([
      vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          'mock-fetched-image-https://i.scdn.co/image/1337-300-test-image'
        )
      })
    ])
  })
  spotiTest('saveLargeImage Only', async ({ trackData, state1337TrackPlaying }) => {
    await import('../index')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
      await import('../api-handlers')
    const { applicationStore } = await import('../../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        emptyFilesWhenPaused: false,
        saveSmallImage: false,
        saveMediumImage: false,
        saveLargeImage: true
      }
    })
    vi.clearAllMocks()
    handleSpotifyTrackData(trackData)
    handleSpotifyPlayerState(state1337TrackPlaying)
    await Promise.all([
      vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Large.png'),
          'mock-fetched-image-https://i.scdn.co/image/1337-640-test-image'
        )
      })
    ])
  })

  spotiTest(
    'holds previous cover art during brief unresolved track skip and replaces stale cover with transparent1px on fetch error while still cleaning up on disable',
    async ({ trackData, state1337TrackPlaying }) => {
      const fetchMod = await import('../fetch-image')
      await import('../index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { applicationStore } = await import('../../state')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: false,
          saveMediumImage: true,
          saveLargeImage: false
        }
      })

      handleSpotifyTrackDataV1([trackData[0]])
      handleSpotifyPlayerState(state1337TrackPlaying)
      await vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          'mock-fetched-image-https://i.scdn.co/image/1337-300-test-image'
        )
      })

      // Uncached track arrives before metadata -> must NOT flash transparent1px
      vi.clearAllMocks()
      handleSpotifyPlayerState({
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 100),
        is_paused: false,
        position_as_of_timestamp: '0',
        duration: '2000',
        track: { uri: 'spotify:track:888' }
      })
      expect(fs.writeFile).not.toBeCalled()

      // Metadata arrives, but fetchImage fails -> writes transparent1px (no stale Track A art)
      vi.spyOn(fetchMod, 'fetchImage').mockRejectedValueOnce(new Error('CDN 503'))
      handleSpotifyTrackDataV1([trackData[1]])
      await vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          transparent1px
        )
      })

      // Disabling Cover Art afterwards still unlinks the file cleanly
      vi.clearAllMocks()
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, saveMediumImage: false }
      }))
      await vi.waitFor(() => {
        expect(fs.unlink).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png')
        )
      })
    }
  )

  spotiTest(
    'does not let a stale failing fetch for the same URL clobber a newer successful fetch',
    async ({ trackData, state1337TrackPlaying, state1337TrackPaused }) => {
      const fetchMod = await import('../fetch-image')
      await import('../index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { applicationStore } = await import('../../state')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: true,
          saveSmallImage: false,
          saveMediumImage: true,
          saveLargeImage: false
        }
      })

      let rejectFirst!: (err: Error) => void
      let resolveSecond!: (data: Uint8Array) => void
      const freshBytes = new Uint8Array([1, 2, 3, 4])

      vi.spyOn(fetchMod, 'fetchImage')
        .mockImplementationOnce(
          () =>
            new Promise((_res, rej) => {
              rejectFirst = rej
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((res) => {
              resolveSecond = res
            })
        )

      handleSpotifyTrackDataV1([trackData[0]])
      // Request #1 starts for Track A
      handleSpotifyPlayerState(state1337TrackPlaying)
      // Pause blanks cover, then resume starts Request #2 for the same URL
      handleSpotifyPlayerState({
        ...state1337TrackPaused,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 10)
      })
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 20)
      })

      vi.clearAllMocks()
      // Stale Request #1 fails first -> must NOT write transparent1px or mark Request #2 failed
      rejectFirst(new Error('stale timeout'))
      await Promise.resolve()
      await Promise.resolve()

      // Newer Request #2 succeeds -> MUST write freshBytes cleanly
      resolveSecond(freshBytes)
      await vi.waitFor(() => {
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
          freshBytes
        )
      })
      expect(fs.writeFile).not.toBeCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_Medium.png'),
        transparent1px
      )
    }
  )

  spotiTest(
    '[S3-H2] aborts in-flight fetchImage signals on rapid skip, cover-art disable, and logout, and suppresses stale abort logger.error',
    async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
      const fetchMod = await import('../fetch-image')
      const loggerMod = await import('../../logger')
      await import('../index')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { resetPlaybackState } = await import('../resolver')
      const { applicationStore } = await import('../../state')

      const loggerErrorSpy = vi.spyOn(loggerMod.logger, 'error').mockImplementation(() => {})

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          emptyFilesWhenPaused: false,
          saveSmallImage: false,
          saveMediumImage: true,
          saveLargeImage: false
        }
      })

      const signals: Array<AbortSignal | undefined> = []
      const rejectors: Array<(err: Error) => void> = []
      const resolvers: Array<(data: Uint8Array) => void> = []

      vi.spyOn(fetchMod, 'fetchImage').mockImplementation(
        (_url, signal) =>
          new Promise<Uint8Array>((resolve, reject) => {
            signals.push(signal)
            resolvers.push(resolve)
            rejectors.push(reject)
            signal?.addEventListener(
              'abort',
              () => reject(new DOMException('Aborted', 'AbortError')),
              { once: true }
            )
          })
      )

      handleSpotifyTrackDataV1(trackData)

      // 1. Rapid skip from track 1337 to track 888 aborts track 1337's signal & suppresses logger.error
      handleSpotifyPlayerState(state1337TrackPlaying)
      expect(signals).toHaveLength(1)
      expect(signals[0]?.aborted).toBe(false)

      handleSpotifyPlayerState({
        ...state888TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 50)
      })
      expect(signals).toHaveLength(2)
      expect(signals[0]?.aborted).toBe(true)
      expect(signals[1]?.aborted).toBe(false)

      await Promise.resolve()
      await Promise.resolve()
      expect(loggerErrorSpy).not.toHaveBeenCalled()

      // 2. Disabling cover art aborts track 888's in-flight fetchImage signal
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, saveMediumImage: false }
      }))
      expect(signals[1]?.aborted).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
      expect(loggerErrorSpy).not.toHaveBeenCalled()

      // 3. Re-enable cover art (starts fetch for current track 888), skip to track 1337, then logout (resetPlaybackState)
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, saveMediumImage: true }
      }))
      expect(signals).toHaveLength(3)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 100)
      })
      expect(signals).toHaveLength(4)
      expect(signals[2]?.aborted).toBe(true)
      expect(signals[3]?.aborted).toBe(false)

      resetPlaybackState()
      expect(signals[3]?.aborted).toBe(true)
      await Promise.resolve()
      await Promise.resolve()
      expect(loggerErrorSpy).not.toHaveBeenCalled()

      loggerErrorSpy.mockRestore()
    }
  )
})
