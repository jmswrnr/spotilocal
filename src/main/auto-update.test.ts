import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'

const mockCheckForGithubUpdate = vi.fn()
const mockCheckHasStableRelease = vi.fn()
const mockQuitAndInstall = vi.fn()
const mockCheckForUpdates = vi.fn()
const mockDownloadUpdate = vi.fn()
const electronAutoUpdaterEmitter = new EventEmitter()

class FakeAppUpdater extends EventEmitter {
  autoDownload = false
  autoInstallOnAppQuit = false
  disableWebInstaller = false
  allowPrerelease = false
  allowDowngrade = true
  private _channel: string | null = null
  logger: unknown = null

  get channel() {
    return this._channel
  }
  set channel(val: string | null) {
    this._channel = val
    // Mirror real AppUpdater.js:44 behavior where setting channel resets allowDowngrade to true.
    this.allowDowngrade = true
  }

  checkForUpdates = mockCheckForUpdates
  downloadUpdate = mockDownloadUpdate
  quitAndInstall = mockQuitAndInstall
}

let fakeAutoUpdater: FakeAppUpdater
let mockIsPackaged = true
let mockDiskStore: Record<string, unknown> = {}

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mockIsPackaged
    },
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  },
  autoUpdater: electronAutoUpdaterEmitter
}))

vi.mock('electron-updater', () => ({
  default: {
    get autoUpdater() {
      return fakeAutoUpdater
    }
  }
}))

vi.mock('./update-check', () => ({
  MIN_COMPATIBLE_STABLE_VERSION: '1.0.0',
  checkForGithubUpdate: (...args: unknown[]) => mockCheckForGithubUpdate(...args),
  checkHasStableRelease: (...args: unknown[]) => mockCheckHasStableRelease(...args)
}))

vi.mock('./disk-storage', () => ({
  settingsDiskStore: {
    get store() {
      return mockDiskStore
    },
    set store(value: Record<string, unknown>) {
      mockDiskStore = value
    }
  }
}))

vi.mock('./logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(() => {
      throw new Error('ENOENT')
    }),
    existsSync: vi.fn().mockReturnValue(false)
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

const originalPlatform = process.platform
const originalPortableDir = process.env.PORTABLE_EXECUTABLE_DIR

const setPlatform = (platform: NodeJS.Platform) => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

beforeEach(() => {
  vi.clearAllMocks()
  electronAutoUpdaterEmitter.removeAllListeners()
  mockCheckForGithubUpdate.mockReset()
  mockCheckHasStableRelease.mockReset()
  mockCheckForUpdates.mockReset()
  mockDownloadUpdate.mockReset()
  mockQuitAndInstall.mockReset()
  vi.resetModules()
  vi.stubGlobal('__VERSION__', '1.0.0')
  fakeAutoUpdater = new FakeAppUpdater()
  mockIsPackaged = true
  mockDiskStore = {}
  delete process.env.PORTABLE_EXECUTABLE_DIR
  mockCheckForUpdates.mockResolvedValue({ downloadPromise: Promise.resolve() })
  mockDownloadUpdate.mockResolvedValue([])
  mockCheckForGithubUpdate.mockResolvedValue({
    ok: true,
    isUpdateAvailable: false,
    latestVersion: null,
    releaseUrl: null,
    hasStableRelease: true
  })
  mockCheckHasStableRelease.mockResolvedValue(false)
})

afterEach(() => {
  vi.unstubAllGlobals()
  setPlatform(originalPlatform)
  if (originalPortableDir === undefined) {
    delete process.env.PORTABLE_EXECUTABLE_DIR
  } else {
    process.env.PORTABLE_EXECUTABLE_DIR = originalPortableDir
  }
})

describe('auto-update orchestration', () => {
  it('enables NSIS self-updater on packaged win32, sets disableWebInstaller, channel, and allowDowngrade=false', async () => {
    setPlatform('win32')
    const { initAutoUpdate, isSelfUpdateReady, quitAndInstallUpdate } =
      await import('./auto-update')
    const { applicationStore } = await import('./state')

    const onBeforeQuit = vi.fn()
    initAutoUpdate({ onBeforeQuitForUpdate: onBeforeQuit })

    expect(fakeAutoUpdater.disableWebInstaller).toBe(true)
    expect(fakeAutoUpdater.autoDownload).toBe(false)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(fakeAutoUpdater.channel).toBe('latest')
    expect(fakeAutoUpdater.allowDowngrade).toBe(false)
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(1)

    // Download completes -> arms autoInstallOnAppQuit and sets isSelfUpdateReady()
    fakeAutoUpdater.emit('update-available', { version: '2.0.0' })
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(false)

    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
    expect(isSelfUpdateReady()).toBe(true)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)

    quitAndInstallUpdate()
    expect(onBeforeQuit).toHaveBeenCalledTimes(1)
    expect(mockQuitAndInstall).toHaveBeenCalledWith(false, true)
  })

  it('disarms autoInstallOnAppQuit when opting out of Beta channel and clears stale isUpdateDownloaded on newer update/error', async () => {
    setPlatform('win32')
    const { initAutoUpdate } = await import('./auto-update')
    const { applicationStore } = await import('./state')

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    initAutoUpdate()

    expect(fakeAutoUpdater.channel).toBe('beta')
    expect(fakeAutoUpdater.allowPrerelease).toBe(true)
    expect(fakeAutoUpdater.allowDowngrade).toBe(false)

    // Beta downloaded -> autoInstallOnAppQuit armed
    fakeAutoUpdater.emit('update-available', { version: '2.1.0-beta.1' })
    fakeAutoUpdater.emit('update-downloaded', { version: '2.1.0-beta.1' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)

    // User opts OUT of Beta channel -> immediately disarms autoInstallOnAppQuit and clears beta banner
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))
    expect(fakeAutoUpdater.channel).toBe('latest')
    expect(fakeAutoUpdater.allowPrerelease).toBe(false)
    expect(fakeAutoUpdater.allowDowngrade).toBe(false)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(false)
    expect(applicationStore.getState().isUpdateAvailable).toBe(false)
    expect(applicationStore.getState().updateReleaseUrl).toBeNull()

    // Even if a stale beta update-available or download finishes late, it must NOT arm banner or autoInstallOnAppQuit
    fakeAutoUpdater.emit('update-available', { version: '2.1.0-beta.2' })
    expect(applicationStore.getState().isUpdateAvailable).toBe(false)
    expect(applicationStore.getState().updateReleaseUrl).toBeNull()
    fakeAutoUpdater.emit('update-downloaded', { version: '2.1.0-beta.2' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(false)

    // Newer stable update starting clears previous staged state
    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    fakeAutoUpdater.emit('update-available', { version: '2.0.1' })
    expect(applicationStore.getState().isUpdateDownloaded).toBe(false)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)

    // Already-staged 2.0.1 survives a transient offline check error when NOT downloading
    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.1' })
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    fakeAutoUpdater.emit('error', new Error('periodic check offline'))
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('queues recheck on beta toggle during in-flight check, cancels disallowed download, and disarms on download error', async () => {
    setPlatform('win32')
    let resolveFirstCheck!: (v: unknown) => void
    const cancelSpy = vi.fn()
    let rejectDownload!: (e: Error) => void

    mockCheckForUpdates
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstCheck = resolve
          })
      )
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.1.0-beta.1' },
        cancellationToken: { cancel: cancelSpy }
      })
      .mockResolvedValueOnce({
        isUpdateAvailable: false,
        updateInfo: { version: '2.0.0' }
      })

    mockDownloadUpdate.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDownload = reject
        })
    )

    const { initAutoUpdate } = await import('./auto-update')
    const { applicationStore } = await import('./state')
    initAutoUpdate()
    // Second initAutoUpdate call must be a no-op (idempotent)
    initAutoUpdate()
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(1)

    // Toggle Beta ON while first check is still in flight -> queues follow-up check
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(1)

    resolveFirstCheck({ isUpdateAvailable: false })
    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(2)
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
    })

    // Opt out of Beta while beta download is in flight -> cancels token and rechecks
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    rejectDownload(new Error('cancelled'))
    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(3)
    })
    // Third check returned isUpdateAvailable: false with updateInfo.version set -> must NOT call downloadUpdate
    expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('catches rejected downloadPromise from checkForUpdates without unhandled rejection', async () => {
    setPlatform('win32')
    mockCheckForUpdates.mockImplementationOnce(async () => ({
      downloadPromise: Promise.reject(new Error('network drop'))
    }))
    const { initAutoUpdate } = await import('./auto-update')
    initAutoUpdate()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(mockCheckForUpdates).toHaveBeenCalledTimes(1)
  })

  it('uses notify-only GitHub check on macOS/Portable, preserves banner on transient failure, and ignores stale toggle responses', async () => {
    setPlatform('darwin')
    const { initAutoUpdate, isSelfUpdateReady } = await import('./auto-update')
    const { applicationStore } = await import('./state')

    mockCheckForGithubUpdate.mockResolvedValueOnce({
      ok: true,
      isUpdateAvailable: true,
      latestVersion: '2.0.0',
      releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
      hasStableRelease: true
    })

    initAutoUpdate()
    await vi.waitFor(() => {
      expect(applicationStore.getState().isUpdateAvailable).toBe(true)
    })
    expect(isSelfUpdateReady()).toBe(false)
    expect(mockCheckForUpdates).not.toHaveBeenCalled()

    // Rapid toggle race: slow beta request resolves AFTER fast stable error/ok response
    let resolveSlow!: (v: unknown) => void
    mockCheckForGithubUpdate
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve
          })
      )
      .mockResolvedValueOnce({
        ok: false,
        isUpdateAvailable: false,
        latestVersion: null,
        releaseUrl: null,
        hasStableRelease: null
      })

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))

    // Transient failure (ok: false) must preserve the existing update banner
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)

    // Stale first response resolving late must be ignored
    resolveSlow({
      ok: true,
      isUpdateAvailable: false,
      latestVersion: null,
      releaseUrl: null,
      hasStableRelease: true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)
  })

  it('stays on beta channel when running a prerelease build with no stable release yet', async () => {
    setPlatform('win32')
    vi.stubGlobal('__VERSION__', '2.0.0-beta.0')
    try {
      mockCheckHasStableRelease.mockResolvedValueOnce(false)
      mockCheckForUpdates.mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.0.0-beta.1' }
      })
      const { initAutoUpdate } = await import('./auto-update')
      const { applicationStore } = await import('./state')

      expect(applicationStore.getState().userSettings.receiveBetaUpdates).toBeNull()
      expect(applicationStore.getState().hasStableRelease).toBe(false)

      initAutoUpdate()
      expect(fakeAutoUpdater.allowPrerelease).toBe(true)
      expect(fakeAutoUpdater.channel).toBe('beta')
      expect(fakeAutoUpdater.allowDowngrade).toBe(false)

      // Next beta release is accepted and downloaded
      await vi.waitFor(() => {
        expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
      })
      fakeAutoUpdater.emit('update-available', { version: '2.0.0-beta.1' })
      expect(applicationStore.getState().isUpdateAvailable).toBe(true)

      // Non-beta prereleases (e.g. alpha) are still rejected
      fakeAutoUpdater.emit('update-available', { version: '2.0.0-alpha.9' })
      expect(applicationStore.getState().isUpdateAvailable).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('allows switching from a beta build back to stable once a stable release exists, and cancels downgrade if re-enabled', async () => {
    setPlatform('win32')
    vi.stubGlobal('__VERSION__', '2.1.0-beta.0')
    try {
      mockCheckHasStableRelease.mockResolvedValueOnce(true)
      const { initAutoUpdate } = await import('./auto-update')
      const { applicationStore } = await import('./state')

      initAutoUpdate()
      await vi.waitFor(() => {
        expect(applicationStore.getState().hasStableRelease).toBe(true)
      })

      // Fresh beta install (receiveBetaUpdates: null) stays on beta and does NOT auto-downgrade
      expect(fakeAutoUpdater.channel).toBe('beta')
      expect(fakeAutoUpdater.allowPrerelease).toBe(true)
      expect(fakeAutoUpdater.allowDowngrade).toBe(false)

      // User explicitly turns off Beta channel -> switches to latest with allowDowngrade=true
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, receiveBetaUpdates: false }
      }))
      expect(fakeAutoUpdater.channel).toBe('latest')
      expect(fakeAutoUpdater.allowPrerelease).toBe(false)
      expect(fakeAutoUpdater.allowDowngrade).toBe(true)

      // Older stable 2.0.0 is accepted and staged
      fakeAutoUpdater.emit('update-available', { version: '2.0.0' })
      fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
      expect(applicationStore.getState().isUpdateAvailable).toBe(true)
      expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
      expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)

      // User changes mind and turns Beta back ON -> disarms 2.0.0 downgrade immediately
      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, receiveBetaUpdates: true }
      }))
      expect(fakeAutoUpdater.channel).toBe('beta')
      expect(fakeAutoUpdater.allowPrerelease).toBe(true)
      expect(fakeAutoUpdater.allowDowngrade).toBe(false)
      expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)
      expect(applicationStore.getState().isUpdateDownloaded).toBe(false)
      expect(applicationStore.getState().isUpdateAvailable).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('detects hasStableRelease on notify-only beta builds and passes allowDowngrade=true when opted out', async () => {
    setPlatform('darwin')
    vi.stubGlobal('__VERSION__', '2.1.0-beta.0')
    try {
      mockCheckForGithubUpdate
        .mockResolvedValueOnce({
          ok: true,
          isUpdateAvailable: false,
          latestVersion: '2.1.0-beta.0',
          releaseUrl: null,
          hasStableRelease: true
        })
        .mockResolvedValueOnce({
          ok: true,
          isUpdateAvailable: true,
          latestVersion: '2.0.0',
          releaseUrl: 'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0',
          hasStableRelease: true
        })

      const { initAutoUpdate } = await import('./auto-update')
      const { applicationStore } = await import('./state')

      initAutoUpdate()
      await vi.waitFor(() => {
        expect(applicationStore.getState().hasStableRelease).toBe(true)
      })
      expect(mockCheckForGithubUpdate).toHaveBeenNthCalledWith(1, {
        allowPrerelease: true,
        allowDowngrade: false
      })

      applicationStore.setState((s) => ({
        userSettings: { ...s.userSettings, receiveBetaUpdates: false }
      }))
      await vi.waitFor(() => {
        expect(applicationStore.getState().isUpdateAvailable).toBe(true)
      })
      expect(mockCheckForGithubUpdate).toHaveBeenNthCalledWith(2, {
        allowPrerelease: false,
        allowDowngrade: true
      })
      expect(applicationStore.getState().updateReleaseUrl).toBe(
        'https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0'
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('normalizes persisted receiveBetaUpdates=false to null on stable builds so future manual beta installs do not auto-downgrade', async () => {
    mockDiskStore = { receiveBetaUpdates: false }
    vi.stubGlobal('__VERSION__', '2.0.0')
    try {
      const { applicationStore } = await import('./state')
      expect(applicationStore.getState().userSettings.receiveBetaUpdates).toBeNull()
      expect(applicationStore.getState().hasStableRelease).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects legacy 0.x stable downgrades in self-updater even if allowDowngrade is active', async () => {
    setPlatform('win32')
    mockDiskStore = { receiveBetaUpdates: false }
    vi.stubGlobal('__VERSION__', '1.0.0-beta.0')
    try {
      mockCheckHasStableRelease.mockResolvedValueOnce(true)
      mockCheckForUpdates.mockResolvedValue({
        isUpdateAvailable: true,
        updateInfo: { version: '0.1.1' }
      })

      const { initAutoUpdate } = await import('./auto-update')
      const { applicationStore } = await import('./state')
      initAutoUpdate()
      await vi.waitFor(() => {
        expect(applicationStore.getState().hasStableRelease).toBe(true)
      })

      fakeAutoUpdater.emit('update-available', { version: '0.1.1' })
      expect(applicationStore.getState().isUpdateAvailable).toBe(false)
      expect(mockDownloadUpdate).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('M1: late rejection or delayed error from a cancelled/superseded download (even without cancellationToken) does not disarm a subsequent channel download', async () => {
    setPlatform('win32')
    let rejectDownload1!: (err: Error) => void
    let resolveDownload2!: (val: unknown) => void

    mockCheckForUpdates
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.1.0-beta.1' }
        // No cancellationToken (undefined -> previously activeDownloadToken === null collided!)
      })
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.0.0' }
        // Also no cancellationToken
      })

    mockDownloadUpdate
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectDownload1 = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDownload2 = resolve
          })
      )

    const { initAutoUpdate, isSelfUpdateReady } = await import('./auto-update')
    const { applicationStore } = await import('./state')
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    initAutoUpdate()

    await vi.waitFor(() => {
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
    })

    // User opts out of beta while beta download 1 is in flight -> cancels download 1 and starts stable download 2
    // once download 1 settles (avoiding AppUpdater.downloadPromise singleton collision)
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))

    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(2)
    })
    // Download 2 waits for download 1 to settle before invoking autoUpdater.downloadUpdate
    expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)

    // Download 1 rejects (cancelled/failed) -> download 2 starts immediately
    rejectDownload1(new Error('cancelled'))
    await vi.waitFor(() => {
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(2)
    })

    // A delayed 'error' event from electron-updater after download 2 is active must not disarm download 2
    fakeAutoUpdater.emit('error', new Error('delayed abort from cancelled download 1'))
    await new Promise((r) => setTimeout(r, 10))

    // Stable download 2 completes -> must still arm staged state & autoInstallOnAppQuit!
    fakeAutoUpdater.emit('update-available', { version: '2.0.0' })
    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
    resolveDownload2([])
    await new Promise((r) => setTimeout(r, 10))

    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    expect(isSelfUpdateReady()).toBe(true)

    // Subsequent late error from download 1 must not disarm staged 2.0.0
    fakeAutoUpdater.emit('error', new Error('stray late error'))
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
  })

  it('M1: delayed error event during active channel download with cancellationToken does not disarm staged update', async () => {
    setPlatform('win32')
    const cancelSpy1 = vi.fn()
    let rejectDownload1!: (err: Error) => void

    mockCheckForUpdates
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.1.0-beta.1' },
        cancellationToken: { cancel: cancelSpy1 }
      })
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.0.0' },
        cancellationToken: { cancel: vi.fn() }
      })

    mockDownloadUpdate
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectDownload1 = reject
          })
      )
      .mockImplementationOnce(() => new Promise(() => {}))

    const { initAutoUpdate } = await import('./auto-update')
    const { applicationStore } = await import('./state')

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    initAutoUpdate()

    await vi.waitFor(() => {
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
    })

    // Opt out of beta -> cancels download 1 and waits for download 1 to settle before starting download 2
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))
    expect(cancelSpy1).toHaveBeenCalledTimes(1)

    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(2)
    })
    expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)

    // Download 1 rejects as cancelled -> download 2 starts cleanly
    rejectDownload1(new Error('cancelled'))
    await vi.waitFor(() => {
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(2)
    })

    // Delayed error event from download 1 arrives while download 2 is in flight
    fakeAutoUpdater.emit('error', new Error('aborted'))
    await new Promise((r) => setTimeout(r, 10))

    // Stale disallowed beta event arriving late while stable download 2 is in flight must be ignored
    fakeAutoUpdater.emit('update-downloaded', { version: '2.1.0-beta.1' })

    // Stable download 2 completes -> arms cleanly
    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)
    expect(applicationStore.getState().isUpdateAvailable).toBe(true)
  })

  it('[M3] late disallowed update-available preserves an already-staged valid update, while disallowed update-downloaded still disarms autoInstallOnAppQuit', async () => {
    setPlatform('win32')
    mockCheckForUpdates.mockResolvedValueOnce({
      isUpdateAvailable: true,
      updateInfo: { version: '2.0.0' },
      cancellationToken: { cancel: vi.fn() }
    })
    mockDownloadUpdate.mockResolvedValueOnce(['installer.exe'])

    const { initAutoUpdate, isSelfUpdateReady } = await import('./auto-update')
    const { applicationStore } = await import('./state')

    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))
    initAutoUpdate()

    await vi.waitFor(() => {
      expect(mockDownloadUpdate).toHaveBeenCalledTimes(1)
    })

    // Valid stable 2.0.0 finishes downloading and is staged
    fakeAutoUpdater.emit('update-downloaded', { version: '2.0.0' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(isSelfUpdateReady()).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)

    // A stray disallowed update-available event (does not touch downloadedUpdateHelper) must NOT wipe staged 2.0.0
    fakeAutoUpdater.emit('update-available', { version: '2.1.0-beta.1' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
    expect(isSelfUpdateReady()).toBe(true)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(true)

    // By contrast, a disallowed update-downloaded event means electron-updater overwrote
    // its pending installer file with the disallowed build -> MUST disarm autoInstallOnAppQuit!
    fakeAutoUpdater.emit('update-downloaded', { version: '2.1.0-beta.1' })
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(isSelfUpdateReady()).toBe(false)
    expect(applicationStore.getState().isUpdateDownloaded).toBe(false)
  })

  it('guards quitAndInstallUpdate against double invocation so NSIS installer is only launched once', async () => {
    setPlatform('win32')
    const { initAutoUpdate, quitAndInstallUpdate } = await import('./auto-update')
    const onBeforeQuit = vi.fn()
    initAutoUpdate({ onBeforeQuitForUpdate: onBeforeQuit })

    quitAndInstallUpdate()
    quitAndInstallUpdate()

    expect(onBeforeQuit).toHaveBeenCalledTimes(1)
    expect(mockQuitAndInstall).toHaveBeenCalledTimes(1)
    expect(mockQuitAndInstall).toHaveBeenCalledWith(false, true)
  })

  it('awaits AppUpdater downloadPromise singleton settlement on channel flip and handles rapid double-flip without collision', async () => {
    setPlatform('win32')
    let activeUpdaterPromise: Promise<string[]> | null = null
    let rejectDownload1!: (err: Error) => void
    let resolveDownload2!: (files: string[]) => void
    let startedCount = 0

    // Mirror real AppUpdater.js:442: returning the existing downloadPromise if called before settlement
    mockDownloadUpdate.mockImplementation(() => {
      if (activeUpdaterPromise !== null) {
        return activeUpdaterPromise
      }
      startedCount += 1
      if (startedCount === 1) {
        const p = new Promise<string[]>((_resolve, reject) => {
          rejectDownload1 = reject
        }).finally(() => {
          activeUpdaterPromise = null
        })
        activeUpdaterPromise = p
        return p
      }
      const p = new Promise<string[]>((resolve) => {
        resolveDownload2 = resolve
      }).finally(() => {
        activeUpdaterPromise = null
      })
      activeUpdaterPromise = p
      return p
    })

    const cancel1 = vi.fn()
    const cancel2 = vi.fn()
    mockCheckForUpdates
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.1.0-beta.1' },
        cancellationToken: { cancel: cancel1 }
      })
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.0.0' },
        cancellationToken: { cancel: cancel2 }
      })
      .mockResolvedValueOnce({
        isUpdateAvailable: true,
        updateInfo: { version: '2.1.0-beta.2' },
        cancellationToken: { cancel: vi.fn() }
      })

    const { initAutoUpdate, isSelfUpdateReady } = await import('./auto-update')
    const { applicationStore } = await import('./state')
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    initAutoUpdate()

    await vi.waitFor(() => {
      expect(startedCount).toBe(1)
    })

    // Flip Beta OFF -> cancels download 1, checks for 2.0.0, queues behind download 1 settlement
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: false }
    }))
    expect(cancel1).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(2)
    })
    expect(startedCount).toBe(1)

    // Flip Beta back ON BEFORE download 1 settles -> supersedes queued 2.0.0 and checks for 2.1.0-beta.2
    applicationStore.setState((s) => ({
      userSettings: { ...s.userSettings, receiveBetaUpdates: true }
    }))
    await vi.waitFor(() => {
      expect(mockCheckForUpdates).toHaveBeenCalledTimes(3)
    })
    expect(startedCount).toBe(1)

    // Download 1 finishes cancelling -> ONLY 2.1.0-beta.2 starts (never the superseded 2.0.0!)
    rejectDownload1(new Error('cancelled'))
    await vi.waitFor(() => {
      expect(startedCount).toBe(2)
    })
    expect(mockDownloadUpdate).toHaveBeenCalledTimes(2)

    fakeAutoUpdater.emit('update-downloaded', { version: '2.1.0-beta.2' })
    resolveDownload2(['beta2.exe'])
    await new Promise((r) => setTimeout(r, 10))
    expect(isSelfUpdateReady()).toBe(true)
    expect(fakeAutoUpdater.autoInstallOnAppQuit).toBe(true)
  })
})
