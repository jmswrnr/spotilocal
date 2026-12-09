import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import type { SpotilocalHistoryItem } from '@shared/types/state'

const mockAtomicWriteFile = vi.fn(async (..._args: unknown[]) => true)
const mockAtomicDeleteFile = vi.fn(async (..._args: unknown[]) => true)

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn()
  }
}))

vi.mock('../file-exports/atomic-write', () => ({
  atomicWriteFile: (...args: unknown[]) => mockAtomicWriteFile(...args),
  atomicDeleteFile: (...args: unknown[]) => mockAtomicDeleteFile(...args)
}))

import {
  clearRecentTracksFile,
  flushPendingRecentTracksSave,
  loadRecentTracks,
  PREVIOUS_LIMIT,
  scheduleSaveRecentTracks
} from './recent-tracks'

const makeItem = (i: number): SpotilocalHistoryItem => ({
  type: 'track',
  uri: `spotify:track:${i}`,
  name: `Track ${i}`,
  isLocal: false,
  isExplicit: null,
  canvas: null,
  images: null,
  album: null,
  artists: [{ uri: `spotify:artist:${i}`, name: `Artist ${i}` }]
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('recent-tracks persistence', () => {
  it('returns empty array on missing, corrupt, or wrong-version files', () => {
    vi.mocked(fs.readFileSync).mockImplementationOnce(() => {
      throw new Error('ENOENT')
    })
    expect(loadRecentTracks()).toEqual([])

    vi.mocked(fs.readFileSync).mockReturnValueOnce('{broken json')
    expect(loadRecentTracks()).toEqual([])

    vi.mocked(fs.readFileSync).mockReturnValueOnce(JSON.stringify({ version: 1, items: [] }))
    expect(loadRecentTracks()).toEqual([])
  })

  it('filters invalid items, caps at PREVIOUS_LIMIT, and normalizes missing nullable fields', () => {
    const rawItems = [
      null,
      { type: 'ad', uri: 'spotify:ad:1', name: 'Ad', isLocal: false, artists: [] },
      { type: 'track', uri: 'spotify:track:partial', name: 'Partial', isLocal: false, artists: [] },
      ...Array.from({ length: PREVIOUS_LIMIT + 5 }, (_, i) => makeItem(i))
    ]
    vi.mocked(fs.readFileSync).mockReturnValueOnce(JSON.stringify({ version: 2, items: rawItems }))

    const loaded = loadRecentTracks()
    expect(loaded).toHaveLength(PREVIOUS_LIMIT)
    expect(loaded[0]).toEqual({
      type: 'track',
      uri: 'spotify:track:partial',
      name: 'Partial',
      isLocal: false,
      isExplicit: null,
      canvas: null,
      images: null,
      album: null,
      artists: []
    })
  })

  it('debounces writes and cancels pending save on clearRecentTracksFile', async () => {
    scheduleSaveRecentTracks([makeItem(1)])
    scheduleSaveRecentTracks([makeItem(2), makeItem(1)])
    expect(mockAtomicWriteFile).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(500)
    expect(mockAtomicWriteFile).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(mockAtomicWriteFile.mock.calls[0][1])).items).toHaveLength(2)

    scheduleSaveRecentTracks([makeItem(3)])
    await clearRecentTracksFile()
    await vi.advanceTimersByTimeAsync(600)
    expect(mockAtomicWriteFile).toHaveBeenCalledTimes(1)
    expect(mockAtomicDeleteFile).toHaveBeenCalledTimes(1)
  })

  it('sanitizes malformed artist elements, disallowed image URLs, and extra keys, and supports flushing on shutdown', async () => {
    const rawItems = [
      {
        type: 'track',
        uri: 'spotify:track:sanitized',
        name: 'Clean Track',
        isLocal: false,
        extraDangerousKey: 'should-be-stripped',
        canvas: 'javascript:alert(1)',
        images: {
          small: 'https://evil.example/a.png',
          medium: 'https://i.scdn.co/image/valid',
          large: null
        },
        artists: [null, 42, { name: '' }, { uri: '__proto__', name: 'Safe Name' }]
      }
    ]
    vi.mocked(fs.readFileSync).mockReturnValueOnce(JSON.stringify({ version: 2, items: rawItems }))

    const loaded = loadRecentTracks()
    expect(loaded).toEqual([
      {
        type: 'track',
        uri: 'spotify:track:sanitized',
        name: 'Clean Track',
        isLocal: false,
        isExplicit: null,
        canvas: null,
        images: {
          small: 'https://i.scdn.co/image/valid',
          medium: 'https://i.scdn.co/image/valid',
          large: 'https://i.scdn.co/image/valid'
        },
        album: null,
        artists: [{ uri: null, name: 'Safe Name' }]
      }
    ])

    scheduleSaveRecentTracks([makeItem(9)])
    expect(mockAtomicWriteFile).not.toHaveBeenCalled()
    await flushPendingRecentTracksSave()
    expect(mockAtomicWriteFile).toHaveBeenCalledTimes(1)
  })
})
