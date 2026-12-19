import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let mockUserDataDir = ''

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => mockUserDataDir)
  }
}))

describe('logger [S3-M7]', () => {
  const tempDirs: string[] = []

  beforeEach(() => {
    vi.clearAllMocks()
    vi.resetModules()
    mockUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotilocal-logger-'))
    tempDirs.push(mockUserDataDir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('caps serialized error/detail payloads at 16 KB', async () => {
    const { logger } = await import('./logger')
    const hugeDetail = 'X'.repeat(40_000)

    logger.info('test-scope', 'huge detail test', hugeDetail)

    const logPath = path.join(mockUserDataDir, 'logs', 'spotilocal.log')
    const content = fs.readFileSync(logPath, 'utf-8')
    expect(content).toContain('[truncated ')
    expect(content.length).toBeLessThan(20_000)

    // Large JSON-serialized objects are also capped
    logger.info('test-scope', 'huge object test', { payload: 'Y'.repeat(40_000) })
    const contentAfter = fs.readFileSync(logPath, 'utf-8')
    expect(contentAfter.length).toBeLessThan(40_000)
  })

  it('rotates at 1 MB and truncates spotilocal.log if spotilocal.log.1 is locked at >= 2 MB', async () => {
    const { logger } = await import('./logger')
    const logsDir = path.join(mockUserDataDir, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    const logPath = path.join(logsDir, 'spotilocal.log')
    const rotatedPath = `${logPath}.1`

    // 1. Normal rotation at >= 1 MB
    fs.writeFileSync(logPath, 'A'.repeat(1024 * 1024 + 10), 'utf-8')
    logger.info('rotate', 'after rotation')
    expect(fs.existsSync(rotatedPath)).toBe(true)
    expect(fs.statSync(rotatedPath).size).toBeGreaterThanOrEqual(1024 * 1024)
    expect(fs.readFileSync(logPath, 'utf-8')).toContain('after rotation')

    // 2. When spotilocal.log.1 is locked (renameSync throws EBUSY/EPERM) and size >= 2 MB,
    // logger truncates spotilocal.log instead of growing unboundedly.
    fs.writeFileSync(logPath, 'B'.repeat(2 * 1024 * 1024 + 10), 'utf-8')
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('locked'), { code: 'EBUSY' })
    })
    const truncateSpy = vi.spyOn(fs, 'truncateSync')

    logger.info('locked-rotate', 'after truncate')

    expect(renameSpy).toHaveBeenCalled()
    expect(truncateSpy).toHaveBeenCalledWith(logPath, 0)
    const finalContent = fs.readFileSync(logPath, 'utf-8')
    expect(finalContent).toContain('after truncate')
    expect(finalContent.length).toBeLessThan(1024)
  })

  it('never throws when detail is a circular null-prototype object or an Error with throwing getters', async () => {
    const { logger } = await import('./logger')
    const circularNullProto = Object.create(null) as Record<string, unknown>
    circularNullProto.self = circularNullProto

    const badError = new Error('boom')
    Object.defineProperty(badError, 'stack', {
      get() {
        throw new Error('stack getter exploded')
      }
    })

    expect(() => logger.info('edge', 'circular null proto', circularNullProto)).not.toThrow()
    expect(() => logger.info('edge', 'bad error', badError)).not.toThrow()

    const logPath = path.join(mockUserDataDir, 'logs', 'spotilocal.log')
    const content = fs.readFileSync(logPath, 'utf-8')
    expect(content).toContain('[unserializable]')
    expect(content).toContain('[unserializable Error]')
  })
})
