import fs from 'node:fs/promises'
import path from 'node:path'
import { logger } from '../../logger'

const RETRYABLE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const RETRY_DELAYS_MS = [25, 50, 100, 150, 200, 250, 250]

let tempCounter = 0

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Serialize writes and deletes per target path so rapid updates/toggles never race out of order.
const writeQueues = new Map<string, Promise<unknown>>()

const runWithRetry = async (operation: () => Promise<void>): Promise<void> => {
  let lastError: unknown
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      await operation()
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (!code || !RETRYABLE_CODES.has(code) || attempt === RETRY_DELAYS_MS.length) {
        throw error
      }
      await sleep(RETRY_DELAYS_MS[attempt])
    }
  }
  throw lastError
}

const enqueuePathOp = (targetPath: string, task: () => Promise<boolean>): Promise<boolean> => {
  const prev = writeQueues.get(targetPath) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(task)

  writeQueues.set(targetPath, next)
  next.finally(() => {
    if (writeQueues.get(targetPath) === next) {
      writeQueues.delete(targetPath)
    }
  })
  return next
}

const writeTempFile = async (
  tmpPath: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding
) => {
  if (encoding) {
    await fs.writeFile(tmpPath, data, encoding)
  } else {
    await fs.writeFile(tmpPath, data)
  }
}

export const atomicWriteFile = (
  targetPath: string,
  data: string | Uint8Array,
  encoding?: BufferEncoding
): Promise<boolean> =>
  enqueuePathOp(targetPath, async () => {
    const dir = path.dirname(targetPath)
    const base = path.basename(targetPath)
    const tmpPath = path.join(dir, `.${base}.${process.pid}.${++tempCounter}.tmp`)
    try {
      try {
        await writeTempFile(tmpPath, data, encoding)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
          await fs.mkdir(dir, { recursive: true })
          await writeTempFile(tmpPath, data, encoding)
        } else {
          throw error
        }
      }
      await runWithRetry(() => fs.rename(tmpPath, targetPath))
      return true
    } catch (error) {
      await fs.unlink(tmpPath).catch(() => {})
      logger.error('file-export', `Failed atomic write to ${targetPath}`, error)
      return false
    }
  })

export const atomicDeleteFile = (targetPath: string): Promise<boolean> =>
  enqueuePathOp(targetPath, async () => {
    try {
      await runWithRetry(async () => {
        try {
          await fs.unlink(targetPath)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return
          }
          throw error
        }
      })
      return true
    } catch (error) {
      logger.error('file-export', `Failed atomic delete of ${targetPath}`, error)
      return false
    }
  })
