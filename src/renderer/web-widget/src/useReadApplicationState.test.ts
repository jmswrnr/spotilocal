import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SPOTILOCAL_DEFAULT_PORT } from '@spotilocal/client'

const { mockClient, mockCreateSpotilocalClient } = vi.hoisted(() => {
  const client = {
    connect: vi.fn(),
    disconnect: vi.fn()
  }
  return {
    mockClient: client,
    mockCreateSpotilocalClient: vi.fn(() => client)
  }
})

vi.mock('@spotilocal/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@spotilocal/client')>()
  return {
    ...actual,
    createSpotilocalClient: mockCreateSpotilocalClient
  }
})

describe('useReadApplicationState [S4-L1]', () => {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  const stubWindow = {
    location: {
      protocol: 'file:',
      port: '',
      search: ''
    },
    addEventListener: vi.fn((type: string, cb: (event: unknown) => void) => {
      const list = listeners.get(type) ?? []
      list.push(cb)
      listeners.set(type, list)
    })
  }

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    listeners.clear()
    stubWindow.location = { protocol: 'file:', port: '', search: '' }
    vi.stubGlobal('window', stubWindow)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('defaults file:// without __wsport to SPOTILOCAL_DEFAULT_PORT and resolves http/https/query ports cleanly', async () => {
    const { resolveWebWidgetPort } = await import('./useReadApplicationState')

    expect(mockCreateSpotilocalClient).toHaveBeenCalledWith(
      expect.objectContaining({ url: `ws://127.0.0.1:${SPOTILOCAL_DEFAULT_PORT}` })
    )
    expect(resolveWebWidgetPort({ protocol: 'file:', port: '', search: '' })).toBe(
      SPOTILOCAL_DEFAULT_PORT
    )
    expect(resolveWebWidgetPort({ protocol: 'file:', port: '', search: '?__wsport=25000' })).toBe(
      25000
    )
    expect(resolveWebWidgetPort({ protocol: 'http:', port: '', search: '' })).toBe(80)
    expect(resolveWebWidgetPort({ protocol: 'https:', port: '', search: '' })).toBe(443)
    expect(resolveWebWidgetPort({ protocol: 'http:', port: '24872', search: '' })).toBe(24872)
    expect(resolveWebWidgetPort({ protocol: 'http:', port: '', search: '?__wsport=99999' })).toBe(
      SPOTILOCAL_DEFAULT_PORT
    )
  })

  it('disconnects on pagehide and reconnects when restored from bfcache (pageshow persisted)', async () => {
    await import('./useReadApplicationState')
    expect(mockClient.connect).toHaveBeenCalledTimes(1)

    const pagehideHandlers = listeners.get('pagehide') ?? []
    const pageshowHandlers = listeners.get('pageshow') ?? []
    expect(pagehideHandlers.length).toBe(1)
    expect(pageshowHandlers.length).toBe(1)

    pagehideHandlers[0]({})
    expect(mockClient.disconnect).toHaveBeenCalledTimes(1)

    // Initial (non-persisted) pageshow must not trigger an extra connect
    pageshowHandlers[0]({ persisted: false })
    expect(mockClient.connect).toHaveBeenCalledTimes(1)

    // bfcache restore (persisted: true) reconnects cleanly
    pageshowHandlers[0]({ persisted: true })
    expect(mockClient.connect).toHaveBeenCalledTimes(2)
  })
})
