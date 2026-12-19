import { spotiTest } from '../test/custom-test'

import fs from 'node:fs/promises'
import path from 'node:path'
import { beforeEach, describe, expect, vi } from 'vitest'
import { DEFAULT_USER_SETTINGS, transparent1px } from '../constants'

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
})

describe('Initializes files', () => {
  spotiTest('Writes no files on load under default off settings', async () => {
    const initFiles = await import('./index').then((module) => module.initFiles)
    initFiles()
    await vi.waitFor(() => {
      expect(fs.unlink).toBeCalledWith(path.join('/mocked-output/dir/Output/', 'Spotilocal.txt'))
    })
    expect(fs.writeFile).not.toBeCalled()
  })

  spotiTest(
    'Writes blank data on load when text and medium image are enabled',
    async ({ expectBlankTextFilesWrites }) => {
      const initFiles = await import('./index').then((module) => module.initFiles)
      const { applicationStore } = await import('../state')
      applicationStore.setState({
        userSettings: {
          ...DEFAULT_USER_SETTINGS,
          saveTextFiles: true,
          saveMediumImage: true
        }
      })
      vi.clearAllMocks()
      initFiles()
      await vi.waitFor(expectBlankTextFilesWrites)
      expect(fs.writeFile).toBeCalledTimes(5)
    }
  )

  spotiTest('Deletes legacy image', async () => {
    const initFiles = await import('./index').then((module) => module.initFiles)
    initFiles()
    await Promise.all([
      vi.waitFor(() => {
        expect(fs.unlink).toBeCalledWith(path.join('/mocked-output/dir/Output/', 'Spotilocal.png'))
      })
    ])
  })

  spotiTest('Deletes unused images', async () => {
    const initFiles = await import('./index').then((module) => module.initFiles)
    const { applicationStore } = await import('../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        emptyFilesWhenPaused: false,
        saveSmallImage: false,
        saveMediumImage: false,
        saveLargeImage: false
      }
    })
    vi.clearAllMocks()
    initFiles()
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
    const initFiles = await import('./index').then((module) => module.initFiles)
    const { applicationStore } = await import('../state')
    applicationStore.setState({
      userSettings: {
        ...DEFAULT_USER_SETTINGS,
        emptyFilesWhenPaused: false,
        saveSmallImage: true,
        saveMediumImage: true,
        saveLargeImage: true
      }
    })
    vi.clearAllMocks()
    initFiles()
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

  spotiTest(
    '[S3-M1] sweeps orphaned .Spotilocal*.tmp files on initFiles() without touching non-Spotilocal files',
    async () => {
      const readdirSyncMock = vi.fn(() => [
        '.Spotilocal.txt.1234.1.tmp',
        '.Spotilocal_History.json.5678.2.tmp',
        'Spotilocal.txt',
        '.unrelated.tmp'
      ])
      vi.doMock('node:fs', () => ({
        default: {
          readFileSync: vi.fn(() => {
            const error = new Error('ENOENT: no such file or directory') as NodeJS.ErrnoException
            error.code = 'ENOENT'
            throw error
          }),
          existsSync: vi.fn().mockReturnValue(false)
        },
        mkdirSync: vi.fn(),
        existsSync: vi.fn().mockReturnValue(false),
        readdirSync: readdirSyncMock
      }))
      try {
        const initFiles = await import('./index').then((module) => module.initFiles)
        vi.clearAllMocks()
        initFiles()

        await vi.waitFor(() => {
          expect(fs.unlink).toHaveBeenCalledWith(
            path.join('/mocked-output/dir/Output/', '.Spotilocal.txt.1234.1.tmp')
          )
          expect(fs.unlink).toHaveBeenCalledWith(
            path.join('/mocked-output/dir/Output/', '.Spotilocal_History.json.5678.2.tmp')
          )
        })
        expect(fs.unlink).not.toHaveBeenCalledWith(
          path.join('/mocked-output/dir/Output/', '.unrelated.tmp')
        )
      } finally {
        vi.doMock('node:fs', () => ({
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
      }
    }
  )
})
