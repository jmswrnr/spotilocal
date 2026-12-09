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
})
