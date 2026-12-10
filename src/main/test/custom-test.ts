import { expect, test, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { CanvasData, TrackDataV1 } from '../spotify/api-handlers'

const trackData: TrackDataV1[] = [
  {
    uri: 'spotify:track:1337',
    name: '1337 Track',
    album: {
      uri: 'spotify:album:1337',
      name: '1337 Album',
      images: [
        {
          width: 64,
          height: 64,
          url: 'https://i.scdn.co/image/1337-64-test-image'
        },
        {
          width: 300,
          height: 300,
          url: 'https://i.scdn.co/image/1337-300-test-image'
        },
        {
          width: 640,
          height: 640,
          url: 'https://i.scdn.co/image/1337-640-test-image'
        }
      ]
    },
    artists: [
      {
        name: '1337 Artist',
        uri: 'spotify:artist:1337'
      }
    ]
  },
  {
    uri: 'spotify:track:888',
    name: '888 Track',
    album: {
      uri: 'spotify:album:888',
      name: '888 Album',
      images: [
        {
          width: 32,
          height: 32,
          url: 'https://i.scdn.co/image/1337-32-test-image'
        },
        {
          width: 150,
          height: 150,
          url: 'https://i.scdn.co/image/1337-150-test-image'
        },
        {
          width: 320,
          height: 320,
          url: 'https://i.scdn.co/image/1337-320-test-image'
        }
      ]
    },
    artists: [
      {
        name: '888 Artist',
        uri: 'spotify:artist:888'
      }
    ],
    linked_from: {
      uri: 'spotify:track:1234'
    }
  }
]

const state1337TrackPaused = {
  timestamp: '1719432114603',
  is_paused: true,
  position_as_of_timestamp: '1337',
  duration: '2000',
  track: {
    uri: 'spotify:track:1337'
  }
} as const

const state1337TrackPlaying = {
  timestamp: '1719432114603',
  is_paused: false,
  position_as_of_timestamp: 1337,
  duration: 2000,
  track: {
    uri: 'spotify:track:1337'
  }
} as const
const state888TrackPaused = {
  ...state1337TrackPaused,
  track: {
    uri: 'spotify:track:888'
  }
} as const

const state888TrackPlaying = {
  ...state1337TrackPlaying,
  track: {
    uri: 'spotify:track:888'
  }
} as const

const canvasData: CanvasData = {
  __typename: 'Track',
  uri: 'spotify:track:1337',
  canvas: {
    fileId: 'canvas-file-1337',
    type: 'VIDEO_LOOPING_RANDOM',
    uri: 'spotify:canvas:1337',
    url: 'https://canvas-url-1337.mp4'
  }
}

const expectBlankTextFilesWrites = async () => {
  expect(fs.writeFile).toBeCalledWith(path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'), '')
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Artist.txt'),
    ''
  )
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
    ''
  )
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
    ''
  )
}

const expected1337TrackFileWrites = async () => {
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'),
    '1337 Track - 1337 Artist'
  )
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Artist.txt'),
    '1337 Artist'
  )
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Track.txt'),
    '1337 Track'
  )
  expect(fs.writeFile).toBeCalledWith(
    path.join('/mocked-output/dir/Output/', 'Spotilocal_Album.txt'),
    '1337 Album'
  )
}

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  }
}))

vi.mock('../spotify/fetch-image', () => ({
  fetchImage: (url: string) => new Promise((resolve) => resolve('mock-fetched-image-' + url))
}))

vi.mock('../spotify/file-exports/atomic-write', () => ({
  atomicWriteFile: async (
    targetPath: string,
    data: string | Uint8Array,
    encoding?: BufferEncoding
  ) => {
    if (encoding) {
      await fs.writeFile(targetPath, data, encoding)
    } else {
      await fs.writeFile(targetPath, data)
    }
    return true
  },
  atomicDeleteFile: async (targetPath: string) => {
    await fs.unlink(targetPath)
    return true
  }
}))

vi.mock('../disk-storage', () => ({
  settingsDiskStore: {
    store: {}
  }
}))

vi.mock('node:fs/promises', () => ({
  default: {
    writeFile: vi.fn(),
    rename: vi.fn().mockImplementation(async () => {}),
    unlink: vi.fn().mockImplementation(async () => {})
  }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(() => {
      const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException
      error.code = 'ENOENT'
      throw error
    }),
    existsSync: vi.fn().mockReturnValue(false)
  },
  mkdirSync: vi.fn(),
  existsSync: vi.fn().mockReturnValue(false)
}))

vi.mock('node:os', () => ({
  EOL: '\n'
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: {
    dev: false
  }
}))

vi.mock('@fast-csv/format', () => ({
  writeToString: vi.fn().mockResolvedValue('Track,Artists,Album,Time')
}))

export const spotiTest = test.extend<{
  expected1337TrackFileWrites: typeof expected1337TrackFileWrites
  expectBlankTextFilesWrites: typeof expectBlankTextFilesWrites
  trackData: TrackDataV1[]
  canvasData: CanvasData
  state1337TrackPaused: typeof state1337TrackPaused
  state1337TrackPlaying: typeof state1337TrackPlaying
  state888TrackPaused: typeof state888TrackPaused
  state888TrackPlaying: typeof state888TrackPlaying
}>({
  // eslint-disable-next-line no-empty-pattern
  expected1337TrackFileWrites: async ({}, use) => {
    await use(expected1337TrackFileWrites)
  },
  // eslint-disable-next-line no-empty-pattern
  expectBlankTextFilesWrites: async ({}, use) => {
    await use(expectBlankTextFilesWrites)
  },
  // eslint-disable-next-line no-empty-pattern
  trackData: async ({}, use) => {
    await use(trackData)
  },
  canvasData,
  state1337TrackPaused,
  state1337TrackPlaying,
  state888TrackPaused,
  state888TrackPlaying
})
