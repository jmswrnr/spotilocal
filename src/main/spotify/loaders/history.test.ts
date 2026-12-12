import { spotiTest } from '../../test/custom-test'

import fs from 'node:fs'
import { beforeEach, describe, expect, vi } from 'vitest'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('History Loader', () => {
  describe('History JSON', () => {
    spotiTest('History is loaded if file exists', async () => {
      const mockHistory = {
        trackMap: {
          'spotify:track:1': {
            uri: 'spotify:track:1',
            name: 'track 1',
            albumUri: 'spotify:album:1',
            artistUris: ['spotify:artist:1']
          }
        },
        albumMap: { 'spotify:album:1': { uri: 'spotify:album:1', name: 'album 1' } },
        artistMap: { 'spotify:artist:1': { uri: 'spotify:artist:1', name: 'artist 1' } },
        latestPlaybackId: '123',
        history: [
          { trackUri: 'spotify:track:1', timestamp: 1700000000000 },
          { trackUri: 'spotify:track:2', timestamp: 1700000060000 }
        ]
      }
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => JSON.stringify(mockHistory))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const state = applicationStore.getState()
      expect(state.trackMap).toStrictEqual(mockHistory.trackMap)
      expect(state.albumMap).toStrictEqual(mockHistory.albumMap)
      expect(state.artistMap).toStrictEqual(mockHistory.artistMap)
      expect(state.latestStoredPlaybackId).toStrictEqual(mockHistory.latestPlaybackId)
      expect(state.playbackHistory).toStrictEqual(mockHistory.history)
    })

    spotiTest('Strips malformed history entries and prototype-polluting keys', async () => {
      const corruptHistory = {
        trackMap: {
          __proto__: { uri: 'bad', name: 'bad', albumUri: 'bad', artistUris: [] },
          'spotify:track:broken': { name: 'missing artistUris' },
          'spotify:track:ok': {
            uri: 'spotify:track:ok',
            name: 'OK Track',
            albumUri: 'spotify:album:ok',
            artistUris: ['spotify:artist:ok']
          }
        },
        albumMap: {
          'spotify:album:bad': null,
          'spotify:album:ok': { uri: 'spotify:album:ok', name: 'OK Album' }
        },
        artistMap: {
          'spotify:artist:bad': { name: 123 },
          'spotify:artist:ok': { uri: 'spotify:artist:ok', name: 'OK Artist' }
        },
        history: [
          null,
          'legacy-string-entry',
          { trackUri: '', timestamp: 123 },
          { trackUri: 'spotify:track:ok', timestamp: 'not-a-number' },
          { trackUri: 'spotify:track:ok', timestamp: 1700000000000 }
        ]
      }
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => JSON.stringify(corruptHistory))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const state = applicationStore.getState()
      expect(Object.keys(state.trackMap)).toEqual(['spotify:track:ok'])
      expect(Object.keys(state.albumMap)).toEqual(['spotify:album:ok'])
      expect(Object.keys(state.artistMap)).toEqual(['spotify:artist:ok'])
      expect(state.playbackHistory).toEqual([
        { trackUri: 'spotify:track:ok', timestamp: 1700000000000 }
      ])
    })

    spotiTest('State is ok if invalid file is loaded', async () => {
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => '')
      await import('../index')
      const { applicationStore } = await import('../../state')
      const state = applicationStore.getState()
      expect(state.trackMap).toStrictEqual({})
      expect(state.albumMap).toStrictEqual({})
      expect(state.artistMap).toStrictEqual({})
      expect(state.latestStoredPlaybackId).toStrictEqual(undefined)
      expect(state.playbackHistory).toStrictEqual([])
    })

    spotiTest('State is ok if invalid JSON file is loaded', async () => {
      const mockHistory = {}
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => JSON.stringify(mockHistory))
      await import('../index')
      const { applicationStore } = await import('../../state')
      const state = applicationStore.getState()
      expect(state.trackMap).toStrictEqual({})
      expect(state.albumMap).toStrictEqual({})
      expect(state.artistMap).toStrictEqual({})
      expect(state.latestStoredPlaybackId).toStrictEqual(undefined)
      expect(state.playbackHistory).toStrictEqual([])
    })

    spotiTest('History is empty if no file exists', async () => {
      vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
        const err = Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
        throw err
      })
      await import('../index')
      const { applicationStore } = await import('../../state')
      const { wasHistoryCorruptOnLoad } = await import('./history')
      const state = applicationStore.getState()
      expect(wasHistoryCorruptOnLoad()).toBe(false)
      expect(state.trackMap).toStrictEqual({})
      expect(state.albumMap).toStrictEqual({})
      expect(state.artistMap).toStrictEqual({})
      expect(state.latestStoredPlaybackId).toStrictEqual(undefined)
      expect(state.playbackHistory).toStrictEqual([])
    })

    spotiTest(
      'flags corrupt Spotilocal_History.json so startup initializeHistoryFiles does not overwrite intact files and rejects __proto__ inner uri',
      async () => {
        const fsPromises = (await import('node:fs/promises')).default
        vi.mocked(fs.readFileSync).mockImplementationOnce(() => '{corrupt-json')
        await import('../index')
        const { wasHistoryCorruptOnLoad, loadHistoryJson } = await import('./history')
        const { initializeHistoryFiles } = await import('../file-exports/history')
        const { applicationStore } = await import('../../state')

        expect(wasHistoryCorruptOnLoad()).toBe(true)
        applicationStore.setState((s) => ({
          userSettings: { ...s.userSettings, enableHistory: true }
        }))
        vi.clearAllMocks()
        initializeHistoryFiles()
        expect(fsPromises.writeFile).not.toHaveBeenCalled()

        // Inner value.uri = '__proto__' is rejected by sanitizeTrackMap
        vi.mocked(fs.readFileSync).mockImplementationOnce(() =>
          JSON.stringify({
            trackMap: {
              'spotify:track:bad': {
                uri: '__proto__',
                name: 'Bad',
                albumUri: 'spotify:album:1',
                artistUris: []
              }
            },
            albumMap: {},
            artistMap: {},
            history: []
          })
        )
        const loaded = loadHistoryJson()
        expect(loaded?.trackMap).toStrictEqual({})
      }
    )

    spotiTest(
      're-indexes missing linkedFromUri aliases on load and strips bogus self-links',
      async () => {
        vi.mocked(fs.readFileSync).mockImplementationOnce(() =>
          JSON.stringify({
            trackMap: {
              'spotify:track:playing': {
                uri: 'spotify:track:playing',
                linkedFromUri: 'spotify:track:requested',
                name: 'Krack',
                albumUri: 'spotify:album:1',
                artistUris: ['spotify:artist:1']
              },
              'spotify:track:selflink': {
                uri: 'spotify:track:selflink',
                linkedFromUri: 'spotify:track:selflink',
                name: 'Self Link Track',
                albumUri: 'spotify:album:1',
                artistUris: ['spotify:artist:1']
              }
            },
            albumMap: { 'spotify:album:1': { uri: 'spotify:album:1', name: 'Album 1' } },
            artistMap: { 'spotify:artist:1': { uri: 'spotify:artist:1', name: 'Artist 1' } },
            history: [{ trackUri: 'spotify:track:playing', timestamp: 1700000000000 }]
          })
        )
        await import('../index')
        const { applicationStore } = await import('../../state')
        const state = applicationStore.getState()
        expect(state.trackMap['spotify:track:requested']).toMatchObject({
          uri: 'spotify:track:playing',
          linkedFromUri: 'spotify:track:requested'
        })
        expect(state.trackMap['spotify:track:selflink']?.linkedFromUri).toBeUndefined()
      }
    )

    spotiTest(
      'replaces synthetic fallback entries when re-indexing linkedFromUri and strips non-track linkedFromUri',
      async () => {
        vi.mocked(fs.readFileSync).mockImplementationOnce(() =>
          JSON.stringify({
            trackMap: {
              'spotify:track:req-synth': {
                uri: 'spotify:track:req-synth',
                name: 'Fallback Name',
                albumUri: 'spotify:track:req-synth:album',
                artistUris: ['spotify:track:req-synth:artist:0']
              },
              'spotify:track:play-real': {
                uri: 'spotify:track:play-real',
                linkedFromUri: 'spotify:track:req-synth',
                name: 'Real Name',
                albumUri: 'spotify:album:real',
                artistUris: ['spotify:artist:real']
              },
              'spotify:track:bad-link': {
                uri: 'spotify:track:bad-link',
                linkedFromUri: 'spotify:album:not-a-track',
                name: 'Bad Link',
                albumUri: 'spotify:album:real',
                artistUris: ['spotify:artist:real']
              }
            },
            albumMap: { 'spotify:album:real': { uri: 'spotify:album:real', name: 'Real Album' } },
            artistMap: {
              'spotify:artist:real': { uri: 'spotify:artist:real', name: 'Real Artist' }
            },
            history: []
          })
        )
        await import('../index')
        const { applicationStore } = await import('../../state')
        const state = applicationStore.getState()
        expect(state.trackMap['spotify:track:req-synth']).toMatchObject({
          uri: 'spotify:track:play-real',
          albumUri: 'spotify:album:real'
        })
        expect(state.trackMap['spotify:track:bad-link']?.linkedFromUri).toBeUndefined()
      }
    )
  })
})
