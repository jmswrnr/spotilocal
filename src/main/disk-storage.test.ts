import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockStoreCtor = vi.fn()
const mockLoggerError = vi.fn()

vi.mock('electron-store', () => ({
  default: class MockStore {
    constructor(opts: unknown) {
      return mockStoreCtor(opts)
    }
  }
}))

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: mockLoggerError }
}))

describe('disk-storage fallback resilience', () => {
  beforeEach(() => {
    vi.resetModules()
    mockStoreCtor.mockReset()
    mockLoggerError.mockReset()
  })

  it('returns the backing electron-store directly when initialization succeeds', async () => {
    const backing = { store: { webWidgetPort: 24872 } }
    mockStoreCtor.mockReturnValueOnce(backing)

    const { settingsDiskStore } = await import('./disk-storage')
    expect(settingsDiskStore.store).toEqual({ webWidgetPort: 24872 })
    settingsDiskStore.store = { webWidgetPort: 30000 }
    expect(backing.store).toEqual({ webWidgetPort: 30000 })
    expect(mockLoggerError).not.toHaveBeenCalled()
  })

  it('falls back to in-memory storage if initialization fails and recovers on a later write', async () => {
    const recoveredBacking = { store: {} as Record<string, unknown> }
    mockStoreCtor
      .mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied')
      })
      .mockReturnValueOnce(recoveredBacking)

    const { settingsDiskStore } = await import('./disk-storage')
    expect(settingsDiskStore.store).toEqual({})
    expect(mockLoggerError).toHaveBeenCalledTimes(1)

    // Writing retries Store creation and persists into the recovered backing store
    settingsDiskStore.store = { enableHistory: true }
    expect(recoveredBacking.store).toEqual({ enableHistory: true })
    expect(settingsDiskStore.store).toEqual({ enableHistory: true })
  })

  it('keeps in-memory state when persisting to the backing store throws', async () => {
    const throwingBacking = {
      get store() {
        return { saveTextFiles: true }
      },
      set store(_val: Record<string, unknown>) {
        throw new Error('ENOSPC: no space left on device')
      }
    }
    mockStoreCtor
      .mockImplementationOnce(() => {
        throw new Error('corrupt file')
      })
      .mockReturnValueOnce(throwingBacking)

    const { settingsDiskStore } = await import('./disk-storage')
    expect(() => {
      settingsDiskStore.store = { saveTextFiles: false }
    }).not.toThrow()
    expect(mockLoggerError).toHaveBeenCalledTimes(2)
  })

  it('[S3-M5] wraps runtime get/set errors even when initial Store succeeds, retains in-memory state, and retries with unrefed timer', async () => {
    vi.useFakeTimers()
    try {
      let persisted: unknown = { webWidgetPort: 24872 }
      let failGet = false
      let failSetCount = 2

      const runtimeFlakyBacking = {
        get store(): unknown {
          if (failGet) {
            throw new Error('EACCES: runtime read failed')
          }
          return persisted
        },
        set store(val: unknown) {
          if (failSetCount > 0) {
            failSetCount -= 1
            throw new Error('EBUSY: file locked')
          }
          persisted = val
        }
      }
      mockStoreCtor.mockReturnValueOnce(runtimeFlakyBacking)

      const { settingsDiskStore } = await import('./disk-storage')
      expect(settingsDiskStore.store).toEqual({ webWidgetPort: 24872 })

      // Runtime get error returns last known valid fallback without throwing
      failGet = true
      expect(() => settingsDiskStore.store).not.toThrow()
      expect(settingsDiskStore.store).toEqual({ webWidgetPort: 24872 })
      expect(mockLoggerError).toHaveBeenCalled()

      // Non-object payload from backing store is ignored safely
      failGet = false
      persisted = ['corrupt']
      expect(settingsDiskStore.store).toEqual({ webWidgetPort: 24872 })

      // Transient runtime write failure keeps latest in-memory state and recovers via retry timer
      settingsDiskStore.store = { enableHistory: true, webWidgetPort: 31000 }
      expect(settingsDiskStore.store).toEqual({ enableHistory: true, webWidgetPort: 31000 })

      // Retry #1 still fails (failSetCount was 2: initial + 1st retry), retry #2 succeeds
      await vi.advanceTimersByTimeAsync(250)
      expect(persisted).not.toEqual({ enableHistory: true, webWidgetPort: 31000 })

      await vi.advanceTimersByTimeAsync(1000)
      expect(persisted).toEqual({ enableHistory: true, webWidgetPort: 31000 })
      expect(settingsDiskStore.store).toEqual({ enableHistory: true, webWidgetPort: 31000 })
    } finally {
      vi.useRealTimers()
    }
  })

  it('avoids redundant startup disk reads and flushes pending failed writes synchronously on quit', async () => {
    vi.useFakeTimers()
    try {
      let readCount = 0
      let writeCount = 0
      let failNextWrite = true
      let persisted: unknown = { webWidgetPort: 24872 }

      mockStoreCtor.mockReturnValueOnce({
        get store(): unknown {
          readCount += 1
          return persisted
        },
        set store(val: unknown) {
          writeCount += 1
          if (failNextWrite) {
            failNextWrite = false
            throw new Error('EBUSY: transient lock')
          }
          persisted = val
        }
      })

      const { settingsDiskStore } = await import('./disk-storage')
      // Importing module must not eagerly read backingStore.store before first access
      expect(readCount).toBe(0)
      expect(settingsDiskStore.store).toEqual({ webWidgetPort: 24872 })
      expect(readCount).toBe(1)

      // Initial write fails and schedules retry timer
      settingsDiskStore.store = { webWidgetPort: 32000 }
      expect(writeCount).toBe(1)
      expect(persisted).toEqual({ webWidgetPort: 24872 })

      // flush() persists immediately and clears the pending retry timer
      expect(settingsDiskStore.flush()).toBe(true)
      expect(writeCount).toBe(2)
      expect(persisted).toEqual({ webWidgetPort: 32000 })

      // Advancing timers does not re-persist
      await vi.advanceTimersByTimeAsync(10_000)
      expect(writeCount).toBe(2)
      expect(settingsDiskStore.flush()).toBe(true)
      expect(writeCount).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })
})
