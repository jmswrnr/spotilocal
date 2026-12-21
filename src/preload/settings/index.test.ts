import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ExposedElectronAPI = {
  ipcRenderer: {
    send: (channel: string, ...args: unknown[]) => void
    on: (channel: string, listener: (...args: unknown[]) => void) => () => void
  }
}

const mockExposeInMainWorld = vi.fn()
const mockIpcSend = vi.fn()
const mockIpcOn = vi.fn()
const mockIpcRemoveListener = vi.fn()

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (...args: unknown[]) => mockExposeInMainWorld(...args)
  },
  ipcRenderer: {
    send: (...args: unknown[]) => mockIpcSend(...args),
    on: (...args: unknown[]) => mockIpcOn(...args),
    removeListener: (...args: unknown[]) => mockIpcRemoveListener(...args)
  }
}))

const originalContextIsolatedDescriptor = Object.getOwnPropertyDescriptor(
  process,
  'contextIsolated'
)

const setContextIsolated = (value: boolean) => {
  Object.defineProperty(process, 'contextIsolated', {
    value,
    configurable: true
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.resetModules()
  setContextIsolated(true)
})

afterEach(() => {
  if (originalContextIsolatedDescriptor) {
    Object.defineProperty(process, 'contextIsolated', originalContextIsolatedDescriptor)
  } else {
    delete (process as unknown as Record<string, unknown>).contextIsolated
  }
})

describe('settings preload IPC bridge', () => {
  it('strips IpcRendererEvent before invoking receive listeners and unsubscribes cleanly', async () => {
    await import('./index')

    expect(mockExposeInMainWorld).toHaveBeenCalledWith('electron', expect.any(Object))
    const api = mockExposeInMainWorld.mock.calls[0][1] as ExposedElectronAPI

    const listener = vi.fn()
    const unsubscribe = api.ipcRenderer.on('state-update', listener)

    expect(mockIpcOn).toHaveBeenCalledTimes(1)
    expect(mockIpcOn).toHaveBeenCalledWith('state-update', expect.any(Function))

    const registeredWrapper = mockIpcOn.mock.calls[0][1] as (
      event: unknown,
      ...args: unknown[]
    ) => void
    const fakeIpcEvent = { sender: { send: vi.fn() }, senderId: 1 }
    const payload = { schemaVersion: 2, isPlaying: true }

    registeredWrapper(fakeIpcEvent, payload)

    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith(payload)
    expect(listener.mock.calls[0]).not.toContain(fakeIpcEvent)

    unsubscribe()
    expect(mockIpcRemoveListener).toHaveBeenCalledWith('state-update', registeredWrapper)
  })

  it('enforces send and receive channel allowlists', async () => {
    await import('./index')
    const api = mockExposeInMainWorld.mock.calls[0][1] as ExposedElectronAPI

    const allowedSendChannels = [
      'set-user-settings',
      'get-state',
      'get-update',
      'quit',
      'logout',
      'login',
      'open-output-directory',
      'open-api-playground',
      'clear-history',
      'resize-settings',
      'hide-settings'
    ]
    for (const channel of allowedSendChannels) {
      api.ipcRenderer.send(channel, { ok: true })
    }
    expect(mockIpcSend).toHaveBeenCalledTimes(allowedSendChannels.length)

    // Disallowed send channels are dropped
    mockIpcSend.mockClear()
    api.ipcRenderer.send('spotify-player-state', { hacked: true })
    api.ipcRenderer.send('spotify-logged-in')
    api.ipcRenderer.send('eval-arbitrary')
    expect(mockIpcSend).not.toHaveBeenCalled()

    // Disallowed receive channels are ignored without registering on ipcRenderer
    const listener = vi.fn()
    const unsub = api.ipcRenderer.on('arbitrary-channel', listener)
    expect(mockIpcOn).not.toHaveBeenCalled()
    expect(() => unsub()).not.toThrow()
  })

  it('throws if loaded without contextIsolation', async () => {
    setContextIsolated(false)
    await expect(import('./index')).rejects.toThrow(/contextIsolation/i)
    expect(mockExposeInMainWorld).not.toHaveBeenCalled()
  })
})
