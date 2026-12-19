import fs from 'node:fs/promises'
import path from 'node:path'
import { logger } from '../../logger'

const RETRYABLE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const RETRY_DELAYS_MS = [25, 50, 100, 150, 200, 250, 250]

let tempCounter = 0

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })

type PendingPathOp = {
  task: () => Promise<boolean>
  resolve: (ok: boolean) => void
}

type PathQueueSlot = {
  active: Promise<void>
  pending?: PendingPathOp
}

// Serialize writes and deletes per target path with latest-wins coalescing so rapid updates
// never race out of order or retain stale intermediate buffers/writes.
const writeQueues = new Map<string, PathQueueSlot>()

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
  const existing = writeQueues.get(targetPath)
  if (existing) {
    if (existing.pending) {
      // Supersede the unstarted pending operation cleanly so callers like savedTrackKey
      // do not treat a coalesced intermediate write as a disk failure.
      existing.pending.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      existing.pending = { task, resolve }
    })
  }

  return new Promise<boolean>((resolve) => {
    const slot: PathQueueSlot = {
      active: Promise.resolve()
    }
    const drain = async () => {
      try {
        const firstOk = await task().catch(() => false)
        resolve(firstOk)
        while (slot.pending) {
          const next = slot.pending
          slot.pending = undefined
          const nextOk = await next.task().catch(() => false)
          next.resolve(nextOk)
        }
      } finally {
        if (writeQueues.get(targetPath) === slot) {
          writeQueues.delete(targetPath)
        }
      }
    }
    slot.active = drain()
    writeQueues.set(targetPath, slot)
  })
}

export async function flushAtomicWrites(): Promise<void> {
  while (writeQueues.size > 0) {
    const inFlight = Array.from(writeQueues.values(), (slot) => slot.active)
    await Promise.allSettled(inFlight)
  }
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
