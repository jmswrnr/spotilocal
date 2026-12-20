import { spotiTest } from '../../test/custom-test'

import fs from 'node:fs/promises'
import path from 'node:path'
import dayjs from 'dayjs'
import { writeToString } from '@fast-csv/format'

import { DEFAULT_USER_SETTINGS } from '../../constants'
import { afterEach, beforeEach, describe, expect, vi } from 'vitest'

const TS_13 = Date.UTC(2000, 1, 1, 13, 0, 0)
const TS_14 = Date.UTC(2000, 1, 1, 14, 0, 0)
const TS_15 = Date.UTC(2000, 1, 1, 15, 0, 0)

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('History Exporter', () => {
  spotiTest('Does not export if user preference is disabled', async () => {
    await import('../index')
    const { applicationStore } = await import('../../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        enableHistory: false
      }
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(
      vi
        .mocked(fs.writeFile)
        .mock.calls.some(
          (call) => call[0] === path.join('/mocked-output/dir/Output/', 'Spotilocal_History.txt')
        )
    ).not.toBe(true)
    expect(
      vi
        .mocked(fs.writeFile)
        .mock.calls.some(
          (call) => call[0] === path.join('/mocked-output/dir/Output/', 'Spotilocal_History.json')
        )
    ).not.toBe(true)
    expect(writeToString).not.toBeCalled()
  })

  spotiTest('Does export if user preference is enabled', async () => {
    await import('../index')
    const { applicationStore } = await import('../../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        enableHistory: true
      }
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(
      vi
        .mocked(fs.writeFile)
        .mock.calls.some(
          (call) => call[0] === path.join('/mocked-output/dir/Output/', 'Spotilocal_History.txt')
        )
    ).toBe(true)
    expect(
      vi
        .mocked(fs.writeFile)
        .mock.calls.some(
          (call) => call[0] === path.join('/mocked-output/dir/Output/', 'Spotilocal_History.json')
        )
    ).toBe(true)
    expect(writeToString).toBeCalled()
  })

  describe('Files', () => {
    beforeEach(async () => {
      await import('../index')
      const { applicationStore } = await import('../../state')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })
      await vi.advanceTimersByTimeAsync(300)
      vi.clearAllMocks()
    })

    spotiTest('CSV Export', async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
        await import('../api-handlers')
      handleSpotifyTrackData(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'playback1'
      })
      vi.setSystemTime(new Date(TS_15))
      handleSpotifyPlayerState({
        ...state888TrackPlaying,
        playback_id: 'playback3'
      })
      await vi.advanceTimersByTimeAsync(300)

      expect(writeToString).toBeCalledWith(
        [
          ['1337 Track', '1337 Artist', '1337 Album', dayjs(TS_13).format('YYYY-MM-DD HH:mm:ss')],
          ['888 Track', '888 Artist', '888 Album', dayjs(TS_15).format('YYYY-MM-DD HH:mm:ss')]
        ],
        { headers: ['Track', 'Artists', 'Album', 'Time'] }
      )
      expect(fs.writeFile).toBeCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_History.csv'),
        expect.any(String),
        'utf-8'
      )
    })

    spotiTest('Text Export', async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
        await import('../api-handlers')
      handleSpotifyTrackData(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'playback1'
      })
      vi.setSystemTime(new Date(TS_15))
      handleSpotifyPlayerState({
        ...state888TrackPlaying,
        playback_id: 'playback3'
      })
      await vi.advanceTimersByTimeAsync(300)

      expect(fs.writeFile).toBeCalledWith(
        path.join('/mocked-output/dir/Output/', 'Spotilocal_History.txt'),
        '1337 Track - 1337 Artist\n888 Track - 888 Artist',
        'utf-8'
      )
    })

    spotiTest(
      'JSON Export writes only played track metadata and clearHistory scrubs it',
      async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
        vi.setSystemTime(new Date(TS_13))
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
          await import('../api-handlers')
        const { clearHistory } = await import('./history')
        handleSpotifyTrackData(trackData)
        handleSpotifyPlayerState({
          ...state1337TrackPlaying,
          playback_id: 'playback1'
        })
        vi.setSystemTime(new Date(TS_15))
        handleSpotifyPlayerState({
          ...state888TrackPlaying,
          playback_id: 'playback2'
        })
        await vi.advanceTimersByTimeAsync(300)

        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_History.json'),
          JSON.stringify(
            {
              trackMap: {
                'spotify:track:1337': {
                  uri: 'spotify:track:1337',
                  albumUri: 'spotify:album:1337',
                  artistUris: ['spotify:artist:1337'],
                  name: '1337 Track'
                },
                'spotify:track:888': {
                  uri: 'spotify:track:888',
                  albumUri: 'spotify:album:888',
                  artistUris: ['spotify:artist:888'],
                  name: '888 Track',
                  linkedFromUri: 'spotify:track:1234'
                }
              },
              albumMap: {
                'spotify:album:1337': {
                  uri: 'spotify:album:1337',
                  name: '1337 Album'
                },
                'spotify:album:888': {
                  uri: 'spotify:album:888',
                  name: '888 Album'
                }
              },
              artistMap: {
                'spotify:artist:1337': {
                  name: '1337 Artist',
                  uri: 'spotify:artist:1337'
                },
                'spotify:artist:888': {
                  name: '888 Artist',
                  uri: 'spotify:artist:888'
                }
              },
              history: [
                {
                  trackUri: 'spotify:track:1337',
                  timestamp: TS_13
                },
                {
                  trackUri: 'spotify:track:888',
                  timestamp: TS_15
                }
              ],
              latestPlaybackId: 'playback2'
            },
            null,
            2
          )
        )

        // clearHistory while enableHistory=true writes empty trackMap/albumMap/artistMap
        vi.clearAllMocks()
        await clearHistory()
        expect(fs.writeFile).toBeCalledWith(
          path.join('/mocked-output/dir/Output/', 'Spotilocal_History.json'),
          JSON.stringify(
            {
              trackMap: {},
              albumMap: {},
              artistMap: {},
              history: [],
              latestPlaybackId: 'playback2'
            },
            null,
            2
          )
        )
      }
    )
  })
})

describe('History Updater', () => {
  spotiTest(
    'Adds track to playback history when playback ID changes and skips ads',
    async ({ trackData, state1337TrackPlaying, state1337TrackPaused, state888TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1: handleSpotifyTrackData } =
        await import('../api-handlers')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })

      expect(applicationStore.getState().playbackHistory).toStrictEqual([])

      // Pausing and playing the same track does not add duplicate
      handleSpotifyTrackData(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'playback1'
      })
      handleSpotifyPlayerState({
        ...state1337TrackPaused,
        playback_id: 'playback1'
      })
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'playback1'
      })

      expect(applicationStore.getState().playbackHistory).toEqual([
        {
          timestamp: TS_13,
          trackUri: 'spotify:track:1337'
        }
      ])

      // Playing with another playback id adds another entry
      vi.setSystemTime(new Date(TS_14))
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'playback2'
      })
      expect(applicationStore.getState().playbackHistory).toEqual([
        { timestamp: TS_13, trackUri: 'spotify:track:1337' },
        { timestamp: TS_14, trackUri: 'spotify:track:1337' }
      ])

      // Ads must NOT be recorded in playback history
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 1),
        playback_id: 'playback-ad',
        track: { uri: 'spotify:ad:promo1' }
      })
      expect(applicationStore.getState().playbackHistory).toHaveLength(2)

      // Playing next song adds entry
      vi.setSystemTime(new Date(TS_15))
      handleSpotifyPlayerState({
        ...state888TrackPlaying,
        timestamp: String(Number(state888TrackPlaying.timestamp) + 2),
        playback_id: 'playback3'
      })
      expect(applicationStore.getState().playbackHistory).toEqual([
        { timestamp: TS_13, trackUri: 'spotify:track:1337' },
        { timestamp: TS_14, trackUri: 'spotify:track:1337' },
        { timestamp: TS_15, trackUri: 'spotify:track:888' }
      ])
    }
  )

  spotiTest(
    'does not resurrect cleared Spotilocal_History.csv when slow writeToString resolves after clearHistory, ignores episodes/DAI ads, and flushes cleanly',
    async ({ trackData, state1337TrackPlaying }) => {
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { clearHistory, flushPendingHistoryWrite } = await import('./history')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })
      await vi.advanceTimersByTimeAsync(300)
      vi.clearAllMocks()

      // Defer writeToString so clearHistory() races right before CSV write
      let resolveSlowCsv!: (csv: string) => void
      vi.mocked(writeToString).mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSlowCsv = resolve
          })
      )

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'pb-race-1'
      })

      // Flush pending write without waiting for 250ms timer
      const flushPromise = flushPendingHistoryWrite()
      await Promise.resolve()

      // Clear history with enableHistory disabled while slow writeToString is still pending
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, enableHistory: false }
      }))
      vi.clearAllMocks()
      await clearHistory()

      // Now slow writeToString from pre-clear generation resolves -> must NOT write stale CSV
      resolveSlowCsv('Track,Artists,Album,Time\nstale,stale,stale,2024')
      await flushPromise

      const csvWrites = vi
        .mocked(fs.writeFile)
        .mock.calls.filter(([filePath]) => String(filePath).endsWith('Spotilocal_History.csv'))
      expect(csvWrites).toHaveLength(0)

      // Episodes and DAI ads (provider: 'ad') are never recorded as orphan history URIs
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, enableHistory: true }
      }))
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 10),
        playback_id: 'pb-ep',
        track: { uri: 'spotify:episode:ep123', metadata: { title: 'Podcast Ep' } }
      })
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 20),
        playback_id: 'pb-dai-ad',
        track: { uri: 'spotify:track:1337', provider: 'ad', metadata: { is_advertisement: 'true' } }
      })
      expect(applicationStore.getState().playbackHistory).toHaveLength(0)
    }
  )

  spotiTest(
    'resetPlaybackState on logout preserves saved history files/metadata and clears session previous[]',
    async ({ trackData, state1337TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { resetPlaybackState } = await import('../resolver')
      const { flushPendingHistoryWrite } = await import('./history')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'pb-logout-1'
      })

      await vi.advanceTimersByTimeAsync(300)
      expect(applicationStore.getState().playbackHistory).toHaveLength(1)
      expect(Object.keys(applicationStore.getState().trackMap)).toContain('spotify:track:1337')
      expect(Object.keys(applicationStore.getState().trackMap)).toContain('spotify:track:888')

      vi.clearAllMocks()

      // Simulate user logout
      resetPlaybackState()
      await vi.advanceTimersByTimeAsync(300)
      await flushPendingHistoryWrite()

      const afterLogout = applicationStore.getState()
      // Unreferenced track 888 is evicted, while history-referenced track 1337 (and its album/artist) are preserved
      expect(afterLogout.trackMap['spotify:track:1337']).toBeDefined()
      expect(afterLogout.trackMap['spotify:track:888']).toBeUndefined()
      expect(afterLogout.albumMap['spotify:album:1337']).toBeDefined()
      expect(afterLogout.artistMap['spotify:artist:1337']).toBeDefined()
      expect(afterLogout.latestStoredPlaybackId).toBe('pb-logout-1')
      expect(afterLogout.previous).toEqual([])
      expect(afterLogout.imageUriUrlMap).toEqual({})
      expect(afterLogout.canvasMap).toEqual({})

      // History files must NOT have been overwritten with empty metadata or empty rows
      const historyWrites = vi
        .mocked(fs.writeFile)
        .mock.calls.filter(([filePath]) => String(filePath).includes('Spotilocal_History'))
      expect(historyWrites).toHaveLength(0)
    }
  )

  spotiTest(
    'records relinked V2 tracks under playingUri before trackMap populates and enriches via metadata fallback and linked counterpart',
    async () => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('../api-handlers')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })

      // 1. Relinked track starts BEFORE V2 GraphQL returns -> records under playingUri
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        playback_id: 'pb-relink-v2',
        track: {
          uri: 'spotify:track:regional-alias',
          metadata: {
            requested_uri: 'spotify:track:canonical-v2',
            title: 'Fallback Title',
            album_title: 'Fallback Album',
            artist_name: 'Fallback Artist'
          }
        }
      })

      expect(applicationStore.getState().playbackHistory[0]?.trackUri).toBe(
        'spotify:track:regional-alias'
      )

      // Even before V2 resolves, fallback metadata writes cleanly to .txt and .csv
      await vi.advanceTimersByTimeAsync(300)
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        'Fallback Title - Fallback Artist',
        'utf-8'
      )

      // 2. V2 GraphQL lands later keyed under linked requested_uri -> enriches and re-exports history
      vi.clearAllMocks()
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:canonical-v2',
          name: 'Canonical V2 Track',
          albumOfTrack: { uri: 'spotify:album:v2', name: 'Canonical V2 Album' },
          artists: {
            items: [{ uri: 'spotify:artist:v2', profile: { name: 'Canonical V2 Artist' } }]
          }
        }
      ])

      await vi.advanceTimersByTimeAsync(300)
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        'Canonical V2 Track - Canonical V2 Artist',
        'utf-8'
      )
    }
  )

  spotiTest(
    'flushPendingHistoryWrite awaits an already in-flight write after the debounce timer has fired',
    async ({ trackData, state1337TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { flushPendingHistoryWrite } = await import('./history')

      let releaseWrite!: () => void

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })
      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'pb-inflight-1'
      })

      // Pause the debounced Spotilocal_History.json write while it is in flight
      let pausedHistoryWrite = false
      vi.mocked(fs.writeFile).mockImplementation(async (filePath) => {
        if (!pausedHistoryWrite && String(filePath).includes('Spotilocal_History.json')) {
          pausedHistoryWrite = true
          await new Promise<void>((resolve) => {
            releaseWrite = resolve
          })
        }
      })

      // Advance past debounce so writeHistoryFiles starts and pauses on fs.writeFile
      await vi.advanceTimersByTimeAsync(260)
      expect(pausedHistoryWrite).toBe(true)

      let flushed = false
      const flushPromise = flushPendingHistoryWrite().then(() => {
        flushed = true
      })
      await Promise.resolve()
      expect(flushed).toBe(false)

      releaseWrite()
      await flushPromise
      expect(flushed).toBe(true)
      vi.mocked(fs.writeFile).mockReset()
    }
  )

  spotiTest(
    'un-orphans cold-start relinked history entries when V2 only fetches currentTrackUri and records linkedFromUri',
    async () => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('../api-handlers')

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })

      // 1. Cold start: neither currentTrackUri nor requested_uri is in trackMap (and no meta.title)
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        playback_id: 'pb-cold-relink',
        track: {
          uri: 'spotify:track:76nVSbl4LfZVALNIJ2sm3q',
          metadata: {
            requested_uri: 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
          }
        }
      })

      expect(applicationStore.getState().playbackHistory[0]?.trackUri).toBe(
        'spotify:track:76nVSbl4LfZVALNIJ2sm3q'
      )

      // 2. +160ms later: V2 only fetches the playing URI (never requested_uri)
      vi.clearAllMocks()
      handleSpotifyTrackDataV2([
        {
          uri: 'spotify:track:76nVSbl4LfZVALNIJ2sm3q',
          name: 'Krack',
          albumOfTrack: {
            uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
            name: 'Nite Versions'
          },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      await vi.advanceTimersByTimeAsync(300)

      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        'Krack - Soulwax',
        'utf-8'
      )
      const jsonCall = vi
        .mocked(fs.writeFile)
        .mock.calls.find(([filePath]) => String(filePath).includes('Spotilocal_History.json'))
      expect(jsonCall).toBeDefined()
      const written = JSON.parse(String(jsonCall![1]))
      expect(written.trackMap['spotify:track:76nVSbl4LfZVALNIJ2sm3q']).toMatchObject({
        uri: 'spotify:track:76nVSbl4LfZVALNIJ2sm3q',
        linkedFromUri: 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6',
        name: 'Krack'
      })
      expect(
        applicationStore.getState().trackMap['spotify:track:6QKfQbFqvUwzOHpwFwCaJ6']
      ).toMatchObject({
        uri: 'spotify:track:76nVSbl4LfZVALNIJ2sm3q',
        linkedFromUri: 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6',
        name: 'Krack'
      })
    }
  )

  spotiTest(
    'updates Spotilocal_History.json trackMap when linked playingUri metadata arrives after the initial debounced write',
    async () => {
      vi.setSystemTime(new Date(TS_13))

      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('../api-handlers')

      const requestedUri = 'spotify:track:6QKfQbFqvUwzOHpwFwCaJ6'
      const playingUri = 'spotify:track:76nVSbl4LfZVALNIJ2sm3q'

      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          enableHistory: true
        }
      })

      // 1. requested_uri is already cached when playback starts
      handleSpotifyTrackDataV2([
        {
          uri: requestedUri,
          name: 'Krack',
          albumOfTrack: { uri: 'spotify:album:5d36tohU6hNW0AK5sdmbZI', name: 'Nite Versions' },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        playback_id: 'pb-slow-v2',
        track: { uri: playingUri, metadata: { requested_uri: requestedUri } }
      })

      // 2. Initial 250ms debounced write completes BEFORE V2 playingUri arrives:
      //    linked counterpart fallback (`requestedUri`) ensures TXT/CSV/JSON never drop the play!
      await vi.advanceTimersByTimeAsync(300)
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        'Krack - Soulwax',
        'utf-8'
      )
      vi.clearAllMocks()

      // 3. Slow V2 playingUri arrives at 500ms -> triggers history JSON update with Release B metadata
      handleSpotifyTrackDataV2([
        {
          uri: playingUri,
          name: 'Krack',
          albumOfTrack: { uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G', name: 'Nite Versions' },
          artists: {
            items: [{ uri: 'spotify:artist:43mWhBXSflupNLuNjM5vff', profile: { name: 'Soulwax' } }]
          }
        }
      ])

      await vi.advanceTimersByTimeAsync(300)
      const jsonCall = vi
        .mocked(fs.writeFile)
        .mock.calls.find(([filePath]) => String(filePath).includes('Spotilocal_History.json'))
      expect(jsonCall).toBeDefined()
      const written = JSON.parse(String(jsonCall![1]))
      expect(written.history).toEqual([{ trackUri: playingUri, timestamp: TS_13 }])
      expect(written.trackMap[requestedUri]).toMatchObject({ uri: requestedUri, name: 'Krack' })
      expect(written.trackMap[playingUri]).toMatchObject({
        uri: playingUri,
        linkedFromUri: requestedUri,
        albumUri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G'
      })
      expect(written.albumMap['spotify:album:5ftdUoPzoh1y5bIroXw68G']).toEqual({
        uri: 'spotify:album:5ftdUoPzoh1y5bIroXw68G',
        name: 'Nite Versions'
      })

      // Pass 2 N3: a persisted synthetic fallback record under trackMap[playingUri] upgrades
      // to a real cached linked counterpart when available instead of staying synthetic.
      const synthPlay = 'spotify:track:synth-play'
      const synthReq = 'spotify:track:synth-req'
      handleSpotifyTrackDataV2([
        {
          uri: synthReq,
          name: 'Real Counterpart',
          albumOfTrack: { uri: 'spotify:album:real-counterpart', name: 'Real Album' },
          artists: { items: [{ uri: 'spotify:artist:real-ar', profile: { name: 'Real Artist' } }] }
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '1719432119000',
        is_paused: false,
        playback_id: 'pb-synth-upgrade',
        track: { uri: synthPlay, metadata: { requested_uri: synthReq } }
      })
      applicationStore.setState((s) => ({
        trackMap: {
          ...s.trackMap,
          [synthPlay]: {
            uri: synthPlay,
            name: 'Synthetic Fallback',
            albumUri: `${synthPlay}:album`,
            artistUris: [`${synthPlay}:artist:0`]
          }
        }
      }))
      vi.clearAllMocks()
      await vi.advanceTimersByTimeAsync(300)
      const synthJsonCall = vi
        .mocked(fs.writeFile)
        .mock.calls.find(([filePath]) => String(filePath).includes('Spotilocal_History.json'))
      expect(synthJsonCall).toBeDefined()
      const synthWritten = JSON.parse(String(synthJsonCall![1]))
      expect(synthWritten.trackMap[synthPlay]).toMatchObject({
        uri: synthReq,
        name: 'Real Counterpart',
        albumUri: 'spotify:album:real-counterpart'
      })
    }
  )

  spotiTest(
    '[S3-H3] serializes flushPendingHistoryWrite, drains newly scheduled writes, and retries if a write fails',
    async ({ trackData, state1337TrackPlaying, state888TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { flushPendingHistoryWrite } = await import('./history')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      await vi.advanceTimersByTimeAsync(300)
      vi.clearAllMocks()

      handleSpotifyTrackDataV1(trackData)

      // 1. Failing write must NOT set lastWrittenHistoryJson prematurely; next flush retries it
      let failJsonOnce = true
      vi.mocked(fs.writeFile).mockImplementation(async (filePath) => {
        if (failJsonOnce && String(filePath).includes('Spotilocal_History.json')) {
          failJsonOnce = false
          throw new Error('transient EIO')
        }
      })

      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'pb-retry-1'
      })
      await flushPendingHistoryWrite()
      vi.clearAllMocks()

      // Re-flushing (or another flush after failure cleared lastWrittenHistoryJson) still writes cleanly
      // Trigger a no-op metadata change or re-schedule via state; wait: since first write failed,
      // another write of the exact same state must NOT be skipped!
      applicationStore.setState((s) => ({
        playbackHistory: [...s.playbackHistory]
      }))
      await flushPendingHistoryWrite()
      expect(
        vi
          .mocked(fs.writeFile)
          .mock.calls.some(([p]) => String(p).includes('Spotilocal_History.json'))
      ).toBe(true)

      // 2. Concurrent flush while an active write is in-flight serializes writes (no overlap) and drains new writes
      vi.clearAllMocks()
      let activeJsonWrites = 0
      let maxConcurrentJsonWrites = 0
      let releaseFirstWrite!: () => void
      let firstWritePaused = false

      vi.mocked(fs.writeFile).mockImplementation(async (filePath) => {
        if (String(filePath).includes('Spotilocal_History.json')) {
          activeJsonWrites += 1
          maxConcurrentJsonWrites = Math.max(maxConcurrentJsonWrites, activeJsonWrites)
          try {
            if (!firstWritePaused) {
              firstWritePaused = true
              await new Promise<void>((resolve) => {
                releaseFirstWrite = resolve
              })
            }
          } finally {
            activeJsonWrites -= 1
          }
        }
      })

      handleSpotifyPlayerState({
        ...state888TrackPlaying,
        timestamp: String(Number(state888TrackPlaying.timestamp) + 100),
        playback_id: 'pb-serial-1'
      })
      await vi.advanceTimersByTimeAsync(260)
      expect(firstWritePaused).toBe(true)

      // While first write is in-flight, another track starts -> arms pendingHistoryTimer
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        timestamp: String(Number(state1337TrackPlaying.timestamp) + 200),
        playback_id: 'pb-serial-2'
      })

      const flushPromise = flushPendingHistoryWrite()
      await Promise.resolve()
      // Second write must NOT start until first write finishes
      expect(maxConcurrentJsonWrites).toBe(1)

      releaseFirstWrite()
      await flushPromise
      expect(maxConcurrentJsonWrites).toBe(1)

      const jsonCalls = vi
        .mocked(fs.writeFile)
        .mock.calls.filter(([p]) => String(p).includes('Spotilocal_History.json'))
      expect(jsonCalls.length).toBeGreaterThanOrEqual(2)
      const lastWritten = JSON.parse(String(jsonCalls[jsonCalls.length - 1][1]))
      expect(lastWritten.latestPlaybackId).toBe('pb-serial-2')
      vi.mocked(fs.writeFile).mockReset()
    }
  )

  spotiTest(
    '[S3-M3] keeps CSV and TXT rows consistent when album metadata is missing and prunes stale fallbackHistoryMetadata',
    async () => {
      vi.setSystemTime(new Date(TS_13))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState } = await import('../api-handlers')
      const { flushPendingHistoryWrite } = await import('./history')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      await vi.advanceTimersByTimeAsync(300)
      vi.clearAllMocks()

      // Track in trackMap has artist but NO album in albumMap
      applicationStore.setState({
        trackMap: {
          'spotify:track:no-album': {
            uri: 'spotify:track:no-album',
            name: 'Orphan Album Track',
            albumUri: 'spotify:album:missing',
            artistUris: ['spotify:artist:1']
          }
        },
        albumMap: {},
        artistMap: {
          'spotify:artist:1': { uri: 'spotify:artist:1', name: 'Solo Artist' }
        },
        playbackHistory: [{ trackUri: 'spotify:track:no-album', timestamp: TS_13 }]
      })
      await flushPendingHistoryWrite()

      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        'Orphan Album Track - Solo Artist',
        'utf-8'
      )
      expect(writeToString).toHaveBeenCalledWith(
        [['Orphan Album Track', 'Solo Artist', '', dayjs(TS_13).format('YYYY-MM-DD HH:mm:ss')]],
        { headers: ['Track', 'Artists', 'Album', 'Time'] }
      )

      // Fallback metadata is pruned once evicted past MAX_HISTORY_ENTRIES
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        playback_id: 'pb-fallback-old',
        track: {
          uri: 'spotify:track:evicted-fallback',
          metadata: {
            title: 'Should Be Pruned',
            artist_name: 'Temp Artist'
          }
        }
      })

      // Fill playbackHistory with 50_000 other entries so 'spotify:track:evicted-fallback' is evicted
      const filler = Array.from({ length: 50_000 }, (_, i) => ({
        trackUri: `spotify:track:filler-${i}`,
        timestamp: TS_14 + i
      }))
      applicationStore.setState({ playbackHistory: filler })

      // Re-add the evicted URI directly to playbackHistory without metadata: fallback must be gone
      vi.clearAllMocks()
      applicationStore.setState({
        playbackHistory: [{ trackUri: 'spotify:track:evicted-fallback', timestamp: TS_15 }]
      })
      await flushPendingHistoryWrite()
      expect(fs.writeFile).toHaveBeenCalledWith(
        expect.stringContaining('Spotilocal_History.txt'),
        '',
        'utf-8'
      )
    }
  )

  spotiTest(
    '[S3-M4] clearHistory with enableHistory=true suppresses redundant debounced write and serializes after in-flight write',
    async ({ trackData, state1337TrackPlaying }) => {
      vi.setSystemTime(new Date(TS_13))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { clearHistory } = await import('./history')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      await vi.advanceTimersByTimeAsync(300)

      handleSpotifyTrackDataV1(trackData)
      handleSpotifyPlayerState({
        ...state1337TrackPlaying,
        playback_id: 'pb-clear-1'
      })

      // Pause the in-flight debounced write
      let releaseInFlight!: () => void
      let inFlightStarted = false
      vi.mocked(fs.writeFile).mockImplementation(async (filePath) => {
        if (!inFlightStarted && String(filePath).includes('Spotilocal_History.json')) {
          inFlightStarted = true
          await new Promise<void>((resolve) => {
            releaseInFlight = resolve
          })
        }
      })

      await vi.advanceTimersByTimeAsync(260)
      expect(inFlightStarted).toBe(true)
      vi.clearAllMocks()

      // Call clearHistory while in-flight write is still running
      const clearPromise = clearHistory()
      await Promise.resolve()
      // Cleared write must wait for in-flight write to finish (no overlap)
      expect(
        vi
          .mocked(fs.writeFile)
          .mock.calls.some(([p]) => String(p).includes('Spotilocal_History.json'))
      ).toBe(false)

      releaseInFlight()
      await clearPromise

      const jsonCallsAfterClear = vi
        .mocked(fs.writeFile)
        .mock.calls.filter(([p]) => String(p).includes('Spotilocal_History.json'))
      expect(jsonCallsAfterClear).toHaveLength(1)
      expect(JSON.parse(String(jsonCallsAfterClear[0][1])).history).toEqual([])

      // Advancing past 250ms debounce must NOT trigger a redundant second write
      vi.clearAllMocks()
      await vi.advanceTimersByTimeAsync(500)
      expect(fs.writeFile).not.toHaveBeenCalled()
      vi.mocked(fs.writeFile).mockReset()
    }
  )

  spotiTest(
    '[S3-M2] backs up intact .txt/.csv immediately at corrupt JSON quarantine time so they survive a restart with no playback',
    async ({ trackData, state1337TrackPlaying }) => {
      const nodeFsSync = (await import('node:fs')).default
      vi.mocked(nodeFsSync.readFileSync).mockImplementationOnce(() => '{corrupt-json')
      const renameSyncSpy = vi.fn()
      const copyFileSyncSpy = vi.fn()
      Object.assign(nodeFsSync, { renameSync: renameSyncSpy, copyFileSync: copyFileSyncSpy })

      try {
        // Launch 1: corrupt Spotilocal_History.json is quarantined AND intact .txt/.csv are
        // backed up immediately during loadHistoryJson(), before initializeHistoryFiles() runs.
        await import('../index')
        const { applicationStore } = await import('../../state')
        const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } =
          await import('../api-handlers')
        const { initializeHistoryFiles, flushPendingHistoryWrite } = await import('./history')

        expect(renameSyncSpy).toHaveBeenCalledWith(
          expect.stringContaining('Spotilocal_History.json'),
          expect.stringMatching(/Spotilocal_History\.json\.corrupt\.\d+.*\.bak$/)
        )
        expect(copyFileSyncSpy).toHaveBeenCalledTimes(2)
        expect(copyFileSyncSpy).toHaveBeenCalledWith(
          expect.stringContaining('Spotilocal_History.txt'),
          expect.stringMatching(/Spotilocal_History\.txt\.corrupt-recovery\.\d+.*\.bak$/)
        )
        expect(copyFileSyncSpy).toHaveBeenCalledWith(
          expect.stringContaining('Spotilocal_History.csv'),
          expect.stringMatching(/Spotilocal_History\.csv\.corrupt-recovery\.\d+.*\.bak$/)
        )

        // Launch 1 initializeHistoryFiles() skips overwriting live .txt/.csv while corrupt flag is set
        applicationStore.setState({
          userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
        })
        vi.mocked(fs.writeFile).mockClear()
        initializeHistoryFiles()
        await flushPendingHistoryWrite()
        expect(fs.writeFile).not.toHaveBeenCalled()

        // Even if the user quits Launch 1 without playing a song and Launch 2 sees ENOENT on
        // the quarantined JSON (initializing empty files), the intact .txt/.csv backups already exist.
        // Playing a track on Launch 1 also does not duplicate recovery backups.
        copyFileSyncSpy.mockClear()
        handleSpotifyTrackDataV1(trackData)
        handleSpotifyPlayerState({
          ...state1337TrackPlaying,
          playback_id: 'pb-corrupt-backup-1'
        })
        await flushPendingHistoryWrite()
        expect(copyFileSyncSpy).not.toHaveBeenCalled()
      } finally {
        Reflect.deleteProperty(nodeFsSync, 'renameSync')
        Reflect.deleteProperty(nodeFsSync, 'copyFileSync')
      }
    }
  )

  spotiTest(
    'preserves resolved albumMap and artistMap entries when a later unresolved track on the same album enters fallbackHistoryMetadata',
    async () => {
      vi.setSystemTime(new Date(TS_13))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { handleSpotifyPlayerState, handleSpotifyTrackDataV1 } = await import('../api-handlers')
      const { flushPendingHistoryWrite } = await import('./history')

      applicationStore.setState({
        userSettings: { ...DEFAULT_USER_SETTINGS, enableHistory: true }
      })
      await vi.advanceTimersByTimeAsync(300)

      // 1. Resolved track populates albumMap['spotify:album:shared-alb'] and artistMap['spotify:artist:shared-art']
      handleSpotifyTrackDataV1([
        {
          uri: 'spotify:track:resolved-shared-1',
          name: 'Resolved Track',
          album: {
            uri: 'spotify:album:shared-alb',
            name: 'Resolved Shared Album',
            images: [{ url: 'https://i.scdn.co/image/shared', width: 640, height: 640 }]
          },
          artists: [{ uri: 'spotify:artist:shared-art', name: 'Resolved Shared Artist' }]
        }
      ])
      handleSpotifyPlayerState({
        timestamp: '1719432114603',
        is_paused: false,
        playback_id: 'pb-shared-1',
        track: { uri: 'spotify:track:resolved-shared-1' }
      })

      // 2. Unresolved second track on the exact same album_uri (missing album_title) + artist_uri (missing artist_name)
      handleSpotifyPlayerState({
        timestamp: '1719432115603',
        is_paused: false,
        playback_id: 'pb-shared-2',
        track: {
          uri: 'spotify:track:unresolved-shared-2',
          metadata: {
            title: 'Unresolved Track',
            album_uri: 'spotify:album:shared-alb',
            artist_uri: 'spotify:artist:shared-art'
          }
        }
      })

      vi.clearAllMocks()
      await flushPendingHistoryWrite()

      const jsonCall = vi
        .mocked(fs.writeFile)
        .mock.calls.find(([filePath]) => String(filePath).includes('Spotilocal_History.json'))
      expect(jsonCall).toBeDefined()
      const written = JSON.parse(String(jsonCall![1]))
      expect(written.albumMap['spotify:album:shared-alb']?.name).toBe('Resolved Shared Album')
      expect(written.artistMap['spotify:artist:shared-art']?.name).toBe('Resolved Shared Artist')
    }
  )
})
