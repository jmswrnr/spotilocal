import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

describe('atomicWriteFile & atomicDeleteFile', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('writes atomically via a temp file, returns true, and leaves no leftover .tmp files', async () => {
    const { atomicWriteFile } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-atomic-'))
    tempDirs.push(dir)
    const target = path.join(dir, 'Spotilocal.json')

    const ok = await atomicWriteFile(target, '{"ok":true}', 'utf-8')
    expect(ok).toBe(true)
    expect(await fs.readFile(target, 'utf-8')).toBe('{"ok":true}')

    const entries = await fs.readdir(dir)
    expect(entries).toEqual(['Spotilocal.json'])
  })

  it('recreates missing parent directory on ENOENT', async () => {
    const { atomicWriteFile } = await import('./atomic-write')
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-mkdir-'))
    tempDirs.push(baseDir)
    const target = path.join(baseDir, 'deleted-output', 'Spotilocal.txt')

    const ok = await atomicWriteFile(target, 'Recovered', 'utf-8')
    expect(ok).toBe(true)
    expect(await fs.readFile(target, 'utf-8')).toBe('Recovered')
  })

  it('retries rename on transient Windows EBUSY/EPERM errors', async () => {
    const { atomicWriteFile } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-retry-'))
    tempDirs.push(dir)
    const target = path.join(dir, 'Spotilocal.txt')

    const realRename = fs.rename.bind(fs)
    let calls = 0
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      calls += 1
      if (calls === 1) {
        const err = new Error('busy') as NodeJS.ErrnoException
        err.code = 'EBUSY'
        throw err
      }
      if (calls === 2) {
        const err = new Error('perm') as NodeJS.ErrnoException
        err.code = 'EPERM'
        throw err
      }
      return realRename(oldPath, newPath)
    })

    const ok = await atomicWriteFile(target, 'Track - Artist', 'utf-8')
    expect(ok).toBe(true)
    expect(calls).toBe(3)
    expect(await fs.readFile(target, 'utf-8')).toBe('Track - Artist')
  })

  it('serializes concurrent writes and atomicDeleteFile on the same path so deletes cannot be resurrected', async () => {
    const { atomicDeleteFile, atomicWriteFile } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-order-'))
    tempDirs.push(dir)
    const target = path.join(dir, 'Spotilocal.txt')

    const p1 = atomicWriteFile(target, 'first', 'utf-8')
    const p2 = atomicWriteFile(target, 'second', 'utf-8')
    const p3 = atomicDeleteFile(target)
    expect(await Promise.all([p1, p2, p3])).toEqual([true, true, true])

    await expect(fs.access(target)).rejects.toThrow()
    // Deleting a non-existent file succeeds quietly
    expect(await atomicDeleteFile(target)).toBe(true)
  })

  it('cleans up .tmp file, returns false on non-retryable error, and keeps queue unblocked', async () => {
    const { atomicWriteFile } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-fail-'))
    tempDirs.push(dir)
    const target = path.join(dir, 'Spotilocal.txt')

    const spy = vi
      .spyOn(fs, 'rename')
      .mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }))
    expect(await atomicWriteFile(target, 'fail', 'utf-8')).toBe(false)
    expect(await fs.readdir(dir)).toEqual([])

    spy.mockRestore()
    expect(await atomicWriteFile(target, 'after-recovery', 'utf-8')).toBe(true)
    expect(await fs.readFile(target, 'utf-8')).toBe('after-recovery')
  })

  it('[S3-H1] coalesces intermediate writes per path (latest-wins), resolves superseded promises to true, and lets trailing delete/write supersede pending ops', async () => {
    const { atomicDeleteFile, atomicWriteFile } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-coalesce-'))
    tempDirs.push(dir)
    const target = path.join(dir, 'Spotilocal.txt')

    const realRename = fs.rename.bind(fs)
    let releaseFirstRename!: () => void
    let firstRenameStarted = false
    const firstRenameGate = new Promise<void>((resolve) => {
      releaseFirstRename = resolve
    })

    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      if (!firstRenameStarted) {
        firstRenameStarted = true
        await firstRenameGate
      }
      return realRename(oldPath, newPath)
    })

    const writeSpy = vi.spyOn(fs, 'writeFile')

    const p1 = atomicWriteFile(target, 'first', 'utf-8')
    await vi.waitFor(() => {
      expect(firstRenameStarted).toBe(true)
    })

    const p2 = atomicWriteFile(target, 'second-stale', 'utf-8')
    const p3 = atomicWriteFile(target, 'third-stale', 'utf-8')
    const p4 = atomicWriteFile(target, 'fourth-winner', 'utf-8')

    // Superseded pending writes resolve immediately to true without touching disk
    expect(await Promise.all([p2, p3])).toEqual([true, true])

    releaseFirstRename()
    expect(await Promise.all([p1, p4])).toEqual([true, true])
    expect(await fs.readFile(target, 'utf-8')).toBe('fourth-winner')
    expect(writeSpy).toHaveBeenCalledTimes(2)

    // Trailing atomicDeleteFile supersedes a pending atomicWriteFile, and vice versa
    firstRenameStarted = false
    let releaseSecondGate!: () => void
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondGate = resolve
    })
    renameSpy.mockImplementationOnce(async (oldPath, newPath) => {
      firstRenameStarted = true
      await secondGate
      return realRename(oldPath, newPath)
    })

    const d1 = atomicWriteFile(target, 'before-delete', 'utf-8')
    await vi.waitFor(() => {
      expect(firstRenameStarted).toBe(true)
    })
    const d2 = atomicWriteFile(target, 'superseded-by-delete', 'utf-8')
    const d3 = atomicDeleteFile(target)
    expect(await d2).toBe(true)
    releaseSecondGate()
    expect(await Promise.all([d1, d3])).toEqual([true, true])
    await expect(fs.access(target)).rejects.toThrow()

    // Trailing atomicWriteFile supersedes a pending atomicDeleteFile
    firstRenameStarted = false
    let releaseThirdGate!: () => void
    const thirdGate = new Promise<void>((resolve) => {
      releaseThirdGate = resolve
    })
    renameSpy.mockImplementationOnce(async (oldPath, newPath) => {
      firstRenameStarted = true
      await thirdGate
      return realRename(oldPath, newPath)
    })

    const w1 = atomicWriteFile(target, 'will-be-overwritten', 'utf-8')
    await vi.waitFor(() => {
      expect(firstRenameStarted).toBe(true)
    })
    const w2 = atomicDeleteFile(target)
    const w3 = atomicWriteFile(target, 'resurrected-by-newer-write', 'utf-8')
    expect(await w2).toBe(true)
    releaseThirdGate()
    expect(await Promise.all([w1, w3])).toEqual([true, true])
    expect(await fs.readFile(target, 'utf-8')).toBe('resurrected-by-newer-write')
  })

  it('[S3-M1] flushAtomicWrites drains active and pending coalesced writes and unrefs retry timers', async () => {
    const { atomicWriteFile, flushAtomicWrites } = await import('./atomic-write')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spotilocal-flush-'))
    tempDirs.push(dir)
    const target1 = path.join(dir, 'Spotilocal_1.txt')
    const target2 = path.join(dir, 'Spotilocal_2.txt')

    const realRename = fs.rename.bind(fs)
    let releaseBlockedRename!: () => void
    let blockedRenameStarted = false
    const blockedGate = new Promise<void>((resolve) => {
      releaseBlockedRename = resolve
    })

    const unrefCalls: number[] = []
    const realSetTimeout = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const timer = realSetTimeout(fn, ms, ...args)
      const origUnref = timer.unref.bind(timer)
      timer.unref = () => {
        unrefCalls.push(1)
        return origUnref()
      }
      return timer
    }) as typeof setTimeout)

    let renameAttempt = 0
    vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      renameAttempt += 1
      if (renameAttempt === 1) {
        blockedRenameStarted = true
        await blockedGate
        const err = Object.assign(new Error('busy'), { code: 'EBUSY' })
        throw err
      }
      return realRename(oldPath, newPath)
    })

    void atomicWriteFile(target1, 'first', 'utf-8')
    await vi.waitFor(() => {
      expect(blockedRenameStarted).toBe(true)
    })
    void atomicWriteFile(target1, 'coalesced-final', 'utf-8')
    void atomicWriteFile(target2, 'other-file', 'utf-8')

    let flushed = false
    const flushPromise = flushAtomicWrites().then(() => {
      flushed = true
    })
    await Promise.resolve()
    expect(flushed).toBe(false)

    releaseBlockedRename()
    await flushPromise
    expect(flushed).toBe(true)
    expect(unrefCalls.length).toBeGreaterThanOrEqual(1)
    expect(await fs.readFile(target1, 'utf-8')).toBe('coalesced-final')
    expect(await fs.readFile(target2, 'utf-8')).toBe('other-file')
  })
})
