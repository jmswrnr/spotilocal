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
})
