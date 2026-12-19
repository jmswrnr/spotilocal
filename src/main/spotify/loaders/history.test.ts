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

    spotiTest(
      '[S3-M2] rejects oversized (>100 MB) and structurally corrupt JSON, caps history to newest 50,000 entries, and caps .corrupt.*.bak files',
      async () => {
        const fsSync = (await import('node:fs')).default
        await import('../index')
        const { loadHistoryJson, wasHistoryCorruptOnLoad, MAX_HISTORY_ENTRIES } =
          await import('./history')

        // 1. Oversized file (> 100 MB) is rejected without calling readFileSync
        const statSpy = vi.fn(() => ({ size: 100 * 1024 * 1024 + 1 }))
        const renameSpy = vi.fn()
        Object.assign(fsSync, { statSync: statSpy, renameSync: renameSpy })
        try {
          vi.mocked(fsSync.readFileSync).mockClear()
          expect(loadHistoryJson()).toBeNull()
          expect(wasHistoryCorruptOnLoad()).toBe(true)
          expect(fsSync.readFileSync).not.toHaveBeenCalled()
          expect(renameSpy).toHaveBeenCalledWith(
            expect.stringContaining('Spotilocal_History.json'),
            expect.stringMatching(/Spotilocal_History\.json\.corrupt\.\d+.*\.bak$/)
          )
        } finally {
          Reflect.deleteProperty(fsSync, 'statSync')
          Reflect.deleteProperty(fsSync, 'renameSync')
        }

        // 2. Valid JSON with structural corruption (history is not an array / trackMap is invalid)
        renameSpy.mockClear()
        Object.assign(fsSync, { renameSync: renameSpy })
        try {
          vi.mocked(fsSync.readFileSync).mockImplementationOnce(() =>
            JSON.stringify({ history: 'not-an-array', trackMap: {} })
          )
          expect(loadHistoryJson()).toBeNull()
          expect(wasHistoryCorruptOnLoad()).toBe(true)
          expect(renameSpy).toHaveBeenCalledTimes(1)

          vi.mocked(fsSync.readFileSync).mockImplementationOnce(() =>
            JSON.stringify({ history: [], trackMap: ['not-an-object'] })
          )
          expect(loadHistoryJson()).toBeNull()
          expect(wasHistoryCorruptOnLoad()).toBe(true)
          expect(renameSpy).toHaveBeenCalledTimes(2)
        } finally {
          Reflect.deleteProperty(fsSync, 'renameSync')
        }

        // 3. Caps history entries to newest MAX_HISTORY_ENTRIES (50,000)
        const total = MAX_HISTORY_ENTRIES + 25
        const bigHistory = Array.from({ length: total }, (_, idx) => ({
          trackUri: `spotify:track:${idx}`,
          timestamp: 1700000000000 + idx
        }))
        vi.mocked(fsSync.readFileSync).mockImplementationOnce(() =>
          JSON.stringify({
            trackMap: {},
            albumMap: {},
            artistMap: {},
            history: bigHistory
          })
        )
        const loaded = loadHistoryJson()
        expect(wasHistoryCorruptOnLoad()).toBe(false)
        expect(loaded?.history).toHaveLength(MAX_HISTORY_ENTRIES)
        expect(loaded?.history[0]?.trackUri).toBe('spotify:track:25')
        expect(loaded?.history[MAX_HISTORY_ENTRIES - 1]?.trackUri).toBe(
          `spotify:track:${total - 1}`
        )

        // 4. Prunes older .corrupt.*.bak files beyond cap (3) using numeric (ts, seq) order
        const unlinkSpy = vi.fn()
        const readdirSpy = vi.fn(() => [
          'Spotilocal_History.json.corrupt.1000.bak',
          'Spotilocal_History.json.corrupt.1000-1.bak',
          'Spotilocal_History.json.corrupt.1000-2.bak',
          'Spotilocal_History.json.corrupt.1000-10.bak',
          'Spotilocal_History.json.corrupt.2000.bak',
          'unrelated.txt'
        ])
        Object.assign(fsSync, {
          renameSync: vi.fn(),
          readdirSync: readdirSpy,
          unlinkSync: unlinkSpy
        })
        try {
          vi.mocked(fsSync.readFileSync).mockImplementationOnce(() => '{corrupt')
          expect(loadHistoryJson()).toBeNull()
          expect(unlinkSpy).toHaveBeenCalledTimes(2)
          expect(unlinkSpy).toHaveBeenCalledWith(
            expect.stringContaining('Spotilocal_History.json.corrupt.1000.bak')
          )
          expect(unlinkSpy).toHaveBeenCalledWith(
            expect.stringContaining('Spotilocal_History.json.corrupt.1000-1.bak')
          )
        } finally {
          Reflect.deleteProperty(fsSync, 'renameSync')
          Reflect.deleteProperty(fsSync, 'readdirSync')
          Reflect.deleteProperty(fsSync, 'unlinkSync')
        }

        // 5. Same-ms backup collision loop advances until an unused path is found
        const existingPaths = new Set<string>()
        const renameCollisionSpy = vi.fn((_src: string, dest: string) => {
          existingPaths.add(dest)
        })
        const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(1700000000123)
        vi.mocked(fsSync.existsSync).mockImplementation((p) => existingPaths.has(String(p)))
        Object.assign(fsSync, { renameSync: renameCollisionSpy })
        try {
          for (let i = 0; i < 3; i++) {
            vi.mocked(fsSync.readFileSync).mockImplementationOnce(() => '{corrupt')
            expect(loadHistoryJson()).toBeNull()
          }
          expect(existingPaths.size).toBe(3)
        } finally {
          dateNowSpy.mockRestore()
          vi.mocked(fsSync.existsSync).mockReturnValue(false)
          Reflect.deleteProperty(fsSync, 'renameSync')
        }
      }
    )
  })
})
