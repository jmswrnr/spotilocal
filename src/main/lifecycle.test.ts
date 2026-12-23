import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type AnyFn = (...args: unknown[]) => unknown

class FakeWebContents extends EventEmitter {
  id: number
  url = 'https://open.spotify.com/'
  windowOpenHandler: AnyFn | null = null
  session: {
    permissionRequestHandler: AnyFn | null
    permissionCheckHandler: AnyFn | null
    setPermissionRequestHandler: (fn: AnyFn) => void
    setPermissionCheckHandler: (fn: AnyFn) => void
    clearStorageData: ReturnType<typeof vi.fn>
    clearCache: ReturnType<typeof vi.fn>
    clearAuthCache: ReturnType<typeof vi.fn>
    webRequest: {
      beforeSendHeadersListener: AnyFn | null
      headersReceivedListener: AnyFn | null
      completedListener: AnyFn | null
      errorOccurredListener: AnyFn | null
      onBeforeSendHeaders: (filter: unknown, fn: AnyFn) => void
      onHeadersReceived: (fn: AnyFn) => void
      onCompleted: (filter: unknown, fn: AnyFn) => void
      onErrorOccurred: (filter: unknown, fn: AnyFn) => void
    }
  }

  constructor(id: number, sharedSession: FakeWebContents['session']) {
    super()
    this.id = id
    this.session = sharedSession
  }

  setWindowOpenHandler = vi.fn((fn: AnyFn) => {
    this.windowOpenHandler = fn
  })
  getUserAgent = vi.fn(() => 'Mozilla/5.0 Electron/45.5.0 Spotilocal/1.0.0 Chrome/130.0')
  setUserAgent = vi.fn()
  setAudioMuted = vi.fn()
  getURL = vi.fn(() => this.url)
  reload = vi.fn()
  reloadIgnoringCache = vi.fn()
  send = vi.fn()
  isDevToolsOpened = vi.fn(() => false)
  openDevTools = vi.fn()
  closeDevTools = vi.fn()
}

class FakeBrowserWindow extends EventEmitter {
  webContents: FakeWebContents
  destroyed = false
  visible: boolean
  minimized = false
  focused = false
  alwaysOnTop = false
  contentSize: [number, number] = [360, 480]

  loadURL = vi.fn(async (url: string) => {
    this.webContents.url = url
  })
  loadFile = vi.fn(async (filePath: string) => {
    this.webContents.url = pathToFileURL(filePath).href
  })
  destroy = vi.fn(() => {
    this.destroyed = true
    this.visible = false
    this.emit('closed')
  })
  isDestroyed = vi.fn(() => this.destroyed)
  isVisible = vi.fn(() => this.visible)
  show = vi.fn(() => {
    this.visible = true
    this.emit('show')
  })
  hide = vi.fn(() => {
    this.visible = false
    this.emit('hide')
  })
  focus = vi.fn(() => {
    this.focused = true
  })
  blur = vi.fn(() => {
    this.focused = false
    this.emit('blur')
  })
  moveTop = vi.fn()
  isMinimized = vi.fn(() => this.minimized)
  restore = vi.fn(() => {
    this.minimized = false
  })
  isFocused = vi.fn(() => this.focused)
  setMenu = vi.fn()
  setAlwaysOnTop = vi.fn((val: boolean) => {
    this.alwaysOnTop = val
  })
  setBackgroundColor = vi.fn()
  getBounds = vi.fn(() => ({ x: 0, y: 0, width: this.contentSize[0], height: this.contentSize[1] }))
  getContentSize = vi.fn(() => this.contentSize)
  setContentSize = vi.fn((w: number, h: number) => {
    this.contentSize = [w, h]
  })
  getSize = vi.fn(() => this.contentSize)
  setPosition = vi.fn()
  center = vi.fn()

  constructor(
    options: { show?: boolean; webPreferences?: { partition?: string } },
    id: number,
    sharedSession: FakeWebContents['session']
  ) {
    super()
    this.visible = Boolean(options?.show)
    this.webContents = new FakeWebContents(id, sharedSession)
  }
}

class FakeTray extends EventEmitter {
  destroyed = false
  setToolTip = vi.fn()
  setContextMenu = vi.fn()
  getBounds = vi.fn(() => ({ x: 100, y: 0, width: 22, height: 22 }))
  destroy = vi.fn(() => {
    this.destroyed = true
  })
  isDestroyed = vi.fn(() => this.destroyed)
}

const createFakeSession = (): FakeWebContents['session'] => {
  const sessionObj: FakeWebContents['session'] = {
    permissionRequestHandler: null,
    permissionCheckHandler: null,
    setPermissionRequestHandler: (fn: AnyFn) => {
      sessionObj.permissionRequestHandler = fn
    },
    setPermissionCheckHandler: (fn: AnyFn) => {
      sessionObj.permissionCheckHandler = fn
    },
    clearStorageData: vi.fn().mockResolvedValue(undefined),
    clearCache: vi.fn().mockResolvedValue(undefined),
    clearAuthCache: vi.fn().mockResolvedValue(undefined),
    webRequest: {
      beforeSendHeadersListener: null,
      headersReceivedListener: null,
      completedListener: null,
      errorOccurredListener: null,
      onBeforeSendHeaders: (_filter: unknown, fn: AnyFn) => {
        sessionObj.webRequest.beforeSendHeadersListener = fn
      },
      onHeadersReceived: (fn: AnyFn) => {
        sessionObj.webRequest.headersReceivedListener = fn
      },
      onCompleted: (_filter: unknown, fn: AnyFn) => {
        sessionObj.webRequest.completedListener = fn
      },
      onErrorOccurred: (_filter: unknown, fn: AnyFn) => {
        sessionObj.webRequest.errorOccurredListener = fn
      }
    }
  }
  return sessionObj
}

let createdWindows: FakeBrowserWindow[] = []
let createdTrays: FakeTray[] = []
let defaultSession: FakeWebContents['session']
let spotifySession: FakeWebContents['session']
let isOnlineMock = true
let appEmitter: EventEmitter & {
  commandLine: { appendSwitch: ReturnType<typeof vi.fn> }
  isPackaged: boolean
  getPath: ReturnType<typeof vi.fn>
  requestSingleInstanceLock: ReturnType<typeof vi.fn>
  whenReady: ReturnType<typeof vi.fn>
  quit: () => void
  exit: ReturnType<typeof vi.fn>
  dock: { hide: ReturnType<typeof vi.fn> }
  getLoginItemSettings: ReturnType<typeof vi.fn>
  setLoginItemSettings: ReturnType<typeof vi.fn>
}
let ipcMainEmitter: EventEmitter
let powerMonitorEmitter: EventEmitter & { getSystemIdleTime: ReturnType<typeof vi.fn> }
let nativeThemeEmitter: EventEmitter & { shouldUseDarkColors: boolean }
let mockFlushPendingHistoryWrite: () => Promise<void>
let mockFlushAtomicWrites: () => Promise<void>
let mockCloseWebWidget: () => Promise<void>
let mockResetPlaybackState: () => void
let mockPausePlaybackOnCrash: () => void
let mockSettingsFlush: () => boolean

const settingsFileUrl = pathToFileURL(join(__dirname, '../renderer/preferences/index.html')).href

const setupMocks = (options?: { isDev?: boolean; isPackaged?: boolean }) => {
  createdWindows = []
  createdTrays = []
  defaultSession = createFakeSession()
  spotifySession = createFakeSession()
  isOnlineMock = true

  let nextWebContentsId = 100
  appEmitter = Object.assign(new EventEmitter(), {
    commandLine: { appendSwitch: vi.fn() },
    isPackaged: options?.isPackaged ?? false,
    getPath: vi.fn(() => '/tmp/spotilocal-lifecycle-test'),
    requestSingleInstanceLock: vi.fn(() => true),
    whenReady: vi.fn(() => Promise.resolve()),
    quit: vi.fn(() => {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true
        }
      }
      appEmitter.emit('before-quit', event)
      if (!event.defaultPrevented) {
        let closedAny = false
        for (const win of createdWindows) {
          if (!win.isDestroyed()) {
            const closeEvent = {
              defaultPrevented: false,
              preventDefault() {
                this.defaultPrevented = true
              }
            }
            win.emit('close', closeEvent)
            if (!closeEvent.defaultPrevented) {
              win.destroy()
              closedAny = true
            }
          }
        }
        if (closedAny && createdWindows.every((w) => w.isDestroyed())) {
          appEmitter.emit('window-all-closed')
        }
      }
    }),
    exit: vi.fn(),
    dock: { hide: vi.fn() },
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: false })),
    setLoginItemSettings: vi.fn()
  })

  ipcMainEmitter = new EventEmitter()
  powerMonitorEmitter = Object.assign(new EventEmitter(), {
    getSystemIdleTime: vi.fn(() => 0)
  })
  nativeThemeEmitter = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false
  })

  const mockFlushHistorySpy = vi.fn(async () => undefined)
  const mockFlushAtomicSpy = vi.fn(async () => undefined)
  const mockCloseWidgetSpy = vi.fn(async () => undefined)
  const mockResetSpy = vi.fn(() => undefined)
  const mockPauseCrashSpy = vi.fn(() => undefined)
  const mockSettingsFlushSpy = vi.fn(() => true)
  mockFlushPendingHistoryWrite = mockFlushHistorySpy
  mockFlushAtomicWrites = mockFlushAtomicSpy
  mockCloseWebWidget = mockCloseWidgetSpy
  mockResetPlaybackState = mockResetSpy
  mockPausePlaybackOnCrash = mockPauseCrashSpy
  mockSettingsFlush = mockSettingsFlushSpy

  const BrowserWindowCtor = vi.fn(function (options: {
    show?: boolean
    webPreferences?: { partition?: string }
  }) {
    const ses = options?.webPreferences?.partition ? spotifySession : defaultSession
    const win = new FakeBrowserWindow(options, ++nextWebContentsId, ses)
    createdWindows.push(win)
    return win
  })

  const TrayCtor = vi.fn(function () {
    const tray = new FakeTray()
    createdTrays.push(tray)
    return tray
  })

  const electronExports = {
    app: appEmitter,
    BrowserWindow: BrowserWindowCtor,
    ipcMain: ipcMainEmitter,
    components: { whenReady: vi.fn(() => Promise.resolve()), WIDEVINE_CDM_ID: 'widevine' },
    Menu: { buildFromTemplate: vi.fn(() => ({})) },
    nativeTheme: nativeThemeEmitter,
    Tray: TrayCtor,
    shell: {
      openExternal: vi.fn().mockResolvedValue(undefined),
      openPath: vi.fn().mockResolvedValue('')
    },
    dialog: {
      showErrorBox: vi.fn(),
      showMessageBox: vi.fn().mockResolvedValue({ response: 0 })
    },
    powerMonitor: powerMonitorEmitter,
    net: { isOnline: () => isOnlineMock },
    screen: {
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
      getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } })
    }
  }

  vi.doMock('electron', () => ({
    default: electronExports,
    ...electronExports
  }))
  vi.doMock('../../resources/icon-16.png?asset', () => ({ default: 'icon-16.png' }))
  vi.doMock('../../resources/icon.png?asset', () => ({ default: 'icon.png' }))
  vi.doMock('@electron-toolkit/utils', () => ({
    electronApp: { setAppUserModelId: vi.fn() },
    is: { dev: options?.isDev ?? false },
    optimizer: { watchWindowShortcuts: vi.fn() }
  }))
  vi.doMock('./spotify/api-handlers', () => ({
    handleSpotifyCanvasData: vi.fn(),
    handleSpotifyClusterData: vi.fn(),
    handleSpotifyEpisodeDataV2: vi.fn(),
    handleSpotifyPlayerState: vi.fn(),
    handleSpotifyTrackDataV1: vi.fn(),
    handleSpotifyTrackDataV2: vi.fn()
  }))
  vi.doMock('./spotify/extended-metadata', () => ({
    extendedMetadataFetcher: {
      setUserAgent: vi.fn(),
      setAccessToken: vi.fn(),
      resetSession: vi.fn(),
      handlePassiveExtendedMetadata: vi.fn(),
      handlePassiveLyricsData: vi.fn()
    }
  }))
  vi.doMock('./auto-update', () => ({
    initAutoUpdate: vi.fn(),
    isSelfUpdateReady: vi.fn(() => false),
    quitAndInstallUpdate: vi.fn()
  }))
  vi.doMock('./spotify', () => ({
    initFiles: vi.fn()
  }))
  vi.doMock('./web-widget', () => ({
    initWebWidget: vi.fn(),
    closeWebWidget: mockCloseWebWidget,
    getActiveWebWidgetPort: vi.fn(() => 24872)
  }))
  vi.doMock('./spotify/file-exports/history', () => ({
    clearHistory: vi.fn().mockResolvedValue(undefined),
    flushPendingHistoryWrite: mockFlushPendingHistoryWrite
  }))
  vi.doMock('./spotify/file-exports/atomic-write', () => ({
    flushAtomicWrites: mockFlushAtomicWrites
  }))
  vi.doMock('./spotify/loaders/history', () => ({
    loadHistoryJson: vi.fn(() => null)
  }))
  vi.doMock('./disk-storage', () => ({
    settingsDiskStore: { store: {}, flush: mockSettingsFlush }
  }))
  vi.doMock('./logger', () => ({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  }))
  vi.doMock('node:fs', () => ({
    default: {
      existsSync: vi.fn(() => false),
      mkdirSync: vi.fn()
    },
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn()
  }))
}

const bootMain = async (options?: { isDev?: boolean; isPackaged?: boolean }) => {
  setupMocks(options)
  const { applicationStore } = await import('./state')
  vi.doMock('./spotify/resolver', () => ({
    pausePlaybackOnCrash: () => {
      mockPausePlaybackOnCrash()
      applicationStore.setState({
        rawIsPlaying: false,
        rawIsBuffering: false,
        rawPlaybackSpeed: 0,
        isPlaying: false,
        playbackSpeed: 0,
        transition: null,
        isStateHealthy: true
      })
      applicationStore.setState({
        serverLastUpdatedAt: undefined,
        isStateHealthy: false
      })
    },
    resetPlaybackState: () => {
      mockResetPlaybackState()
      applicationStore.setState({
        isLoggedIn: false,
        isPlaying: false,
        rawIsPlaying: false,
        isStateHealthy: false
      })
    }
  }))
  await import('./index')
  await vi.waitFor(() => {
    expect(createdWindows).toHaveLength(2)
  })
  const settingsWin = createdWindows[0]
  const spotifyWin = createdWindows[1]
  // Set settingsWin's initial URL as loadFile would
  settingsWin.webContents.url = settingsFileUrl
  return { applicationStore, settingsWin, spotifyWin, tray: createdTrays[0] }
}

const makeSettingsIpcEvent = (settingsWin: FakeBrowserWindow) => ({
  sender: settingsWin.webContents,
  senderFrame: { parent: null, url: settingsFileUrl }
})

const makeSpotifyIpcEvent = (spotifyWin: FakeBrowserWindow, url = 'https://open.spotify.com/') => ({
  sender: spotifyWin.webContents,
  senderFrame: { parent: null, url }
})

const originalPlatform = process.platform
const setPlatform = (platform: NodeJS.Platform) => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
}

describe('main lifecycle, security, and crash recovery integration', () => {
  let prevUncaughtListeners: Array<(...args: unknown[]) => void> = []
  let prevRejectionListeners: Array<(...args: unknown[]) => void> = []

  beforeEach(() => {
    prevUncaughtListeners = process.listeners('uncaughtException') as Array<
      (...args: unknown[]) => void
    >
    prevRejectionListeners = process.listeners('unhandledRejection') as Array<
      (...args: unknown[]) => void
    >
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'))
    vi.resetModules()
    vi.stubGlobal('__VERSION__', '1.0.0')
    vi.stubGlobal('__LOGIN_URL__', 'https://accounts.spotify.com/login')
    vi.stubGlobal('__PLAYER_URL__', 'https://open.spotify.com/')
    vi.stubGlobal('__PLAYER_HOSTNAME__', 'open.spotify.com')
  })

  afterEach(() => {
    setPlatform(originalPlatform)
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.doUnmock('electron')
    for (const listener of process.listeners('uncaughtException') as Array<
      (...args: unknown[]) => void
    >) {
      if (!prevUncaughtListeners.includes(listener)) {
        process.off('uncaughtException', listener)
      }
    }
    for (const listener of process.listeners('unhandledRejection') as Array<
      (...args: unknown[]) => void
    >) {
      if (!prevRejectionListeners.includes(listener)) {
        process.off('unhandledRejection', listener)
      }
    }
  })

  it('H1: quitApplication waits for flushPendingHistoryWrite, flushAtomicWrites, and closeWebWidget before allowing quit even with re-entrant quit/window-all-closed', async () => {
    const { settingsWin, spotifyWin } = await bootMain()

    let resolveHistory!: () => void
    let resolveAtomic!: () => void
    let resolveWidget!: () => void
    vi.mocked(mockFlushPendingHistoryWrite).mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveHistory = r
        })
    )
    vi.mocked(mockFlushAtomicWrites).mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveAtomic = r
        })
    )
    vi.mocked(mockCloseWebWidget).mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveWidget = r
        })
    )

    // Trigger quit via IPC from settings window
    ipcMainEmitter.emit('quit', makeSettingsIpcEvent(settingsWin))

    // Should invoke app.quit() once and NOT destroy windows prematurely before flush settles
    expect(appEmitter.quit).toHaveBeenCalledTimes(1)
    expect(settingsWin.isDestroyed()).toBe(false)
    expect(spotifyWin.isDestroyed()).toBe(false)
    expect(mockFlushPendingHistoryWrite).toHaveBeenCalledTimes(1)
    expect(mockFlushAtomicWrites).toHaveBeenCalledTimes(1)
    expect(mockCloseWebWidget).toHaveBeenCalledTimes(1)
    expect(mockSettingsFlush).toHaveBeenCalledTimes(1)

    // Re-entrant quit / window-all-closed while flush is still pending must be prevented without starting a second flush
    appEmitter.quit()
    appEmitter.emit('window-all-closed')
    expect(mockFlushPendingHistoryWrite).toHaveBeenCalledTimes(1)
    expect(mockSettingsFlush).toHaveBeenCalledTimes(1)
    expect(settingsWin.isDestroyed()).toBe(false)

    // Only once all flush promises settle should hasFinishedQuitFlush allow app.quit() to close windows
    resolveHistory()
    resolveAtomic()
    await Promise.resolve()
    expect(settingsWin.isDestroyed()).toBe(false)

    resolveWidget()
    await vi.waitFor(() => {
      expect(spotifyWin.isDestroyed()).toBe(true)
      expect(settingsWin.isDestroyed()).toBe(true)
    })
    // Second before-quit firing after hasFinishedQuitFlush must NOT re-run settingsDiskStore.flush()
    expect(mockSettingsFlush).toHaveBeenCalledTimes(1)
  })

  it('H1: before-quit flush race resolves after 1500ms timeout if a flush promise hangs', async () => {
    const { settingsWin, spotifyWin } = await bootMain()
    vi.mocked(mockFlushAtomicWrites).mockImplementationOnce(() => new Promise(() => {}))

    ipcMainEmitter.emit('quit', makeSettingsIpcEvent(settingsWin))
    expect(spotifyWin.isDestroyed()).toBe(false)

    await vi.advanceTimersByTimeAsync(1_500)
    await vi.waitFor(() => {
      expect(spotifyWin.isDestroyed()).toBe(true)
      expect(settingsWin.isDestroyed()).toBe(true)
    })
  })

  it('H2 & M7: logout clears cache and authCache and recovers offline login load failures once back online', async () => {
    const { applicationStore, settingsWin, spotifyWin } = await bootMain()
    applicationStore.setState({ isLoggedIn: true, isPlaying: true })

    // Simulate offline failure on post-logout safeLoadSpotifyLogin()
    isOnlineMock = false
    spotifyWin.loadURL.mockImplementation(async (url: string) => {
      spotifyWin.webContents.url = url
      if (url === 'https://accounts.spotify.com/login') {
        spotifyWin.webContents.url = 'chrome-error://chromewebdata/'
        spotifyWin.webContents.emit(
          'did-fail-load',
          {},
          -106,
          'ERR_INTERNET_DISCONNECTED',
          url,
          true
        )
        spotifyWin.webContents.emit('did-finish-load')
      }
    })

    ipcMainEmitter.emit('logout', makeSettingsIpcEvent(settingsWin))
    await vi.waitFor(() => {
      expect(spotifySession.clearStorageData).toHaveBeenCalledTimes(1)
      expect(spotifySession.clearCache).toHaveBeenCalledTimes(1)
      expect(spotifySession.clearAuthCache).toHaveBeenCalledTimes(1)
      expect(mockResetPlaybackState).toHaveBeenCalledTimes(1)
    })

    expect(applicationStore.getState().isLoggedIn).toBe(false)
    spotifyWin.loadURL.mockClear()

    // While offline, watchdog ticks must not attempt load
    await vi.advanceTimersByTimeAsync(30_000)
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()

    // Network comes back online -> watchdog recovers via safeLoadSpotifyLogin()
    isOnlineMock = true
    spotifyWin.loadURL.mockImplementation(async (url: string) => {
      spotifyWin.webContents.url = url
      spotifyWin.webContents.emit('did-finish-load')
    })
    await vi.advanceTimersByTimeAsync(15_000)
    await vi.waitFor(() => {
      expect(spotifyWin.loadURL).toHaveBeenCalledWith('https://accounts.spotify.com/login')
    })
  })

  it('H3: tray blur debounce uses monotonic performance.now() and resists backward Date.now() jumps', async () => {
    // Popover blur-hide debounce applies on macOS/Windows (Linux intentionally uses windowed mode).
    setPlatform('darwin')
    const { settingsWin, tray } = await bootMain()

    // Advance monotonic clock past startup and show settings window
    await vi.advanceTimersByTimeAsync(1_000)
    tray.emit('click')
    await vi.waitFor(() => {
      expect(settingsWin.isVisible()).toBe(true)
    })

    // Blur hides settings window and records lastSettingsBlurAt via performance.now()
    settingsWin.blur()
    expect(settingsWin.isVisible()).toBe(false)

    // Backward wall-clock jump right after blur must NOT break the 250ms debounce
    vi.setSystemTime(Date.now() - 3_600_000)
    tray.emit('click')
    await Promise.resolve()
    expect(settingsWin.isVisible()).toBe(false)

    // After 250ms monotonic time passes, tray click opens settings window again
    await vi.advanceTimersByTimeAsync(260)
    tray.emit('click')
    await vi.waitFor(() => {
      expect(settingsWin.isVisible()).toBe(true)
    })
  })

  it('uses windowed settings mode on Linux so blur does not auto-hide the settings window', async () => {
    setPlatform('linux')
    const { settingsWin, tray } = await bootMain()

    await vi.advanceTimersByTimeAsync(1_000)
    tray.emit('click')
    await vi.waitFor(() => {
      expect(settingsWin.isVisible()).toBe(true)
    })

    settingsWin.blur()
    expect(settingsWin.isVisible()).toBe(true)
  })

  it('M3: will-prevent-unload prevents beforeunload blocking when hidden, logging out, or quitting, but allows it when visible & active', async () => {
    const { settingsWin, spotifyWin } = await bootMain()

    // Hidden spotifyWindow -> prevents beforeunload block
    spotifyWin.visible = false
    const hiddenEvent = { preventDefault: vi.fn() }
    spotifyWin.webContents.emit('will-prevent-unload', hiddenEvent)
    expect(hiddenEvent.preventDefault).toHaveBeenCalledTimes(1)

    // Visible spotifyWindow while not quitting/logging out -> does NOT override beforeunload
    spotifyWin.visible = true
    const visibleEvent = { preventDefault: vi.fn() }
    spotifyWin.webContents.emit('will-prevent-unload', visibleEvent)
    expect(visibleEvent.preventDefault).not.toHaveBeenCalled()

    // Visible spotifyWindow during logout -> prevents beforeunload block
    let resolveBlank!: () => void
    spotifyWin.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveBlank = r
        })
    )
    ipcMainEmitter.emit('logout', makeSettingsIpcEvent(settingsWin))
    const logoutEvent = { preventDefault: vi.fn() }
    spotifyWin.webContents.emit('will-prevent-unload', logoutEvent)
    expect(logoutEvent.preventDefault).toHaveBeenCalledTimes(1)

    resolveBlank()
    await vi.waitFor(() => {
      expect(spotifySession.clearAuthCache).toHaveBeenCalledTimes(1)
    })

    // Visible spotifyWindow while quitting -> prevents beforeunload block
    ipcMainEmitter.emit('quit', makeSettingsIpcEvent(settingsWin))
    const quitEvent = { preventDefault: vi.fn() }
    spotifyWin.webContents.emit('will-prevent-unload', quitEvent)
    expect(quitEvent.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('M4: spotifyWindow render-process-gone pauses/marks playback unhealthy, skips during logout, and applies crash-loop backoff', async () => {
    const { applicationStore, settingsWin, spotifyWin } = await bootMain()
    applicationStore.setState({
      isLoggedIn: true,
      isPlaying: true,
      rawIsPlaying: true,
      isStateHealthy: true
    })

    // Crash 1 -> immediate recovery (0ms backoff) and invokes pausePlaybackOnCrash
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(mockPausePlaybackOnCrash).toHaveBeenCalledTimes(1)
    expect(applicationStore.getState().isPlaying).toBe(false)
    expect(applicationStore.getState().isStateHealthy).toBe(false)
    expect(spotifyWin.loadURL).toHaveBeenCalledTimes(1)

    // Crash 2 right away -> backed off by 1000ms
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(999)
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(spotifyWin.loadURL).toHaveBeenCalledTimes(1)

    // Crash during logout -> ignored (no reload triggered)
    let resolveBlank!: () => void
    spotifyWin.loadURL.mockClear()
    spotifyWin.loadURL.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveBlank = r
        })
    )
    ipcMainEmitter.emit('logout', makeSettingsIpcEvent(settingsWin))
    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'killed', exitCode: 1 })
    expect(spotifyWin.loadURL).toHaveBeenCalledTimes(1) // only about:blank
    resolveBlank()
    await vi.waitFor(() => {
      expect(mockResetPlaybackState).toHaveBeenCalledTimes(1)
    })
  })

  it('[M5] logout isolates clearStorageData/clearCache/clearAuthCache failures so resetPlaybackState and login reload still run', async () => {
    const { applicationStore, settingsWin, spotifyWin } = await bootMain()
    applicationStore.setState({ isLoggedIn: true })
    spotifyWin.hide()
    spotifyWin.loadURL.mockClear()

    spotifySession.clearCache.mockRejectedValueOnce(new Error('EBUSY: HTTP cache locked'))
    spotifySession.clearAuthCache.mockRejectedValueOnce(new Error('EPERM: auth cache locked'))

    ipcMainEmitter.emit('logout', makeSettingsIpcEvent(settingsWin))

    await vi.waitFor(() => {
      expect(mockResetPlaybackState).toHaveBeenCalledTimes(1)
      expect(applicationStore.getState().isLoggedIn).toBe(false)
      expect(spotifyWin.loadURL).toHaveBeenCalledWith(
        expect.stringContaining('accounts.spotify.com')
      )
      expect(spotifyWin.isVisible()).toBe(true)
    })
    expect(spotifySession.clearStorageData).toHaveBeenCalledTimes(1)
    expect(spotifySession.clearCache).toHaveBeenCalledTimes(1)
    expect(spotifySession.clearAuthCache).toHaveBeenCalledTimes(1)
  })

  it('M5: settingsWindow render-process-gone recreates crashed settings window with bounded backoff and ignores old window events', async () => {
    const { settingsWin } = await bootMain()
    const initialCount = createdWindows.length

    // First crash -> immediate recreation (0ms backoff)
    settingsWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(createdWindows.length).toBe(initialCount + 1)
    expect(settingsWin.isDestroyed()).toBe(true)

    const secondSettingsWin = createdWindows[createdWindows.length - 1]
    // Stale event on destroyed old window is ignored
    settingsWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    expect(createdWindows.length).toBe(initialCount + 1)

    // Second crash on new settings window -> backed off by 1000ms
    secondSettingsWin.webContents.emit(
      'render-process-gone',
      {},
      { reason: 'crashed', exitCode: 1 }
    )
    expect(createdWindows.length).toBe(initialCount + 1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(createdWindows.length).toBe(initialCount + 2)
    expect(secondSettingsWin.isDestroyed()).toBe(true)
  })

  it('M7: gates settings permissions, onHeadersReceived webContentsId, and set-system-clock-offset types', async () => {
    const { applicationStore, settingsWin, spotifyWin } = await bootMain()

    // 1. Settings permission request & check handlers
    const reqCb = vi.fn()
    defaultSession.permissionRequestHandler!(
      settingsWin.webContents,
      'clipboard-sanitized-write',
      reqCb,
      { requestingUrl: settingsFileUrl }
    )
    expect(reqCb).toHaveBeenLastCalledWith(true)

    // Reject wrong webContents, wrong permission, and UNC/disallowed origins
    defaultSession.permissionRequestHandler!(
      spotifyWin.webContents,
      'clipboard-sanitized-write',
      reqCb,
      { requestingUrl: settingsFileUrl }
    )
    expect(reqCb).toHaveBeenLastCalledWith(false)

    defaultSession.permissionRequestHandler!(settingsWin.webContents, 'geolocation', reqCb, {
      requestingUrl: settingsFileUrl
    })
    expect(reqCb).toHaveBeenLastCalledWith(false)

    defaultSession.permissionRequestHandler!(
      settingsWin.webContents,
      'clipboard-sanitized-write',
      reqCb,
      { requestingUrl: 'file://evil-host/index.html' }
    )
    expect(reqCb).toHaveBeenLastCalledWith(false)

    expect(
      defaultSession.permissionCheckHandler!(
        settingsWin.webContents,
        'clipboard-sanitized-write',
        'file://',
        { requestingUrl: settingsFileUrl }
      )
    ).toBe(true)
    expect(
      defaultSession.permissionCheckHandler!(
        spotifyWin.webContents,
        'clipboard-sanitized-write',
        'file://',
        { requestingUrl: settingsFileUrl }
      )
    ).toBe(false)
    expect(
      defaultSession.permissionCheckHandler!(
        settingsWin.webContents,
        'clipboard-sanitized-write',
        'https://evil.example',
        {}
      )
    ).toBe(false)

    // 2. onHeadersReceived ignores responses from other webContentsIds
    applicationStore.setState({ isLoggedIn: null })
    const cb = vi.fn()
    spotifySession.webRequest.headersReceivedListener!(
      {
        webContentsId: spotifyWin.webContents.id + 999,
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/login',
        statusCode: 302,
        responseHeaders: { Location: ['https://open.spotify.com/'] }
      },
      cb
    )
    expect(cb).toHaveBeenCalledTimes(1)
    expect(applicationStore.getState().isLoggedIn).toBeNull()

    spotifySession.webRequest.headersReceivedListener!(
      {
        webContentsId: spotifyWin.webContents.id,
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/login',
        statusCode: 302,
        responseHeaders: { Location: ['https://open.spotify.com/'] }
      },
      cb
    )
    expect(applicationStore.getState().isLoggedIn).toBe(true)

    // 3. set-system-clock-offset strictly requires typeof drift === 'number'
    applicationStore.setState({ systemClockOffset: 42 })
    for (const invalid of [null, '', '100', true, false, Number.NaN, Number.POSITIVE_INFINITY]) {
      ipcMainEmitter.emit('set-system-clock-offset', makeSpotifyIpcEvent(spotifyWin), invalid)
      expect(applicationStore.getState().systemClockOffset).toBe(42)
    }
    ipcMainEmitter.emit('set-system-clock-offset', makeSpotifyIpcEvent(spotifyWin), -250)
    expect(applicationStore.getState().systemClockOffset).toBe(-250)
  })

  it('ignores renderer IPCs, webRequest state/token mutations, and window shows during async before-quit flush', async () => {
    const { applicationStore, settingsWin, spotifyWin } = await bootMain()
    const { handleSpotifyPlayerState } = await import('./spotify/api-handlers')
    const { extendedMetadataFetcher } = await import('./spotify/extended-metadata')
    const { dialog } = await import('electron')

    applicationStore.setState({ isLoggedIn: true })
    spotifyWin.hide()

    let resolveFlush!: () => void
    vi.mocked(mockFlushPendingHistoryWrite).mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveFlush = r
        })
    )

    ipcMainEmitter.emit('quit', makeSettingsIpcEvent(settingsWin))
    vi.mocked(handleSpotifyPlayerState).mockClear()
    vi.mocked(extendedMetadataFetcher.setAccessToken).mockClear()
    vi.mocked(dialog.showMessageBox).mockClear()
    spotifyWin.show.mockClear()

    // Emit late settings/Spotify IPCs during the async quit flush window
    const prevPort = applicationStore.getState().userSettings.webWidgetPort
    ipcMainEmitter.emit('set-user-settings', makeSettingsIpcEvent(settingsWin), {
      webWidgetPort: prevPort + 1
    })
    ipcMainEmitter.emit('clear-history', makeSettingsIpcEvent(settingsWin))
    ipcMainEmitter.emit(
      'spotify-player-state',
      makeSpotifyIpcEvent(spotifyWin),
      { is_playing: true, track: { uri: 'spotify:track:late' } },
      undefined,
      'ws'
    )

    // Emit late webRequest hooks -> callbacks MUST still fire, but token/login state must not mutate
    const beforeSendCb = vi.fn()
    spotifySession.webRequest.beforeSendHeadersListener!(
      {
        webContentsId: spotifyWin.webContents.id,
        url: 'https://api.spotify.com/v1/me',
        requestHeaders: { Authorization: 'Bearer late-quit-token' }
      },
      beforeSendCb
    )
    const headersReceivedCb = vi.fn()
    spotifySession.webRequest.headersReceivedListener!(
      {
        webContentsId: spotifyWin.webContents.id,
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/login',
        statusCode: 200,
        responseHeaders: {}
      },
      headersReceivedCb
    )

    expect(beforeSendCb).toHaveBeenCalledTimes(1)
    expect(headersReceivedCb).toHaveBeenCalledTimes(1)
    expect(applicationStore.getState().userSettings.webWidgetPort).toBe(prevPort)
    expect(dialog.showMessageBox).not.toHaveBeenCalled()
    expect(handleSpotifyPlayerState).not.toHaveBeenCalled()
    expect(extendedMetadataFetcher.setAccessToken).not.toHaveBeenCalled()
    const { spotifySession: sessionStore } = await import('./spotify/session')
    expect(sessionStore.getSnapshot().accessToken).toBeNull()
    expect(applicationStore.getState().isLoggedIn).toBe(true)
    expect(spotifyWin.show).not.toHaveBeenCalled()

    resolveFlush()
    await vi.waitFor(() => {
      expect(spotifyWin.isDestroyed()).toBe(true)
    })
  })

  it('defers watchdog recovery while spotifyCrashRecovery backoff timer is pending so crash loops do not double-reload', async () => {
    const { applicationStore, spotifyWin } = await bootMain()
    applicationStore.setState({
      isLoggedIn: true,
      isPlaying: true,
      rawIsPlaying: true,
      isStateHealthy: true
    })

    // Crash 1 (0ms), Crash 2 (1000ms), Crash 3 (5000ms backoff active)
    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })
    await vi.advanceTimersByTimeAsync(1_000)
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.reload.mockClear()
    spotifyWin.webContents.setAudioMuted.mockClear()

    spotifyWin.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 })

    // System resume during the 5000ms crash backoff must NOT bypass backoff or double-load
    powerMonitorEmitter.emit('resume')
    await vi.advanceTimersByTimeAsync(3_500)
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()
    expect(spotifyWin.webContents.reload).not.toHaveBeenCalled()

    // At 5000ms, crash recovery runs once
    await vi.advanceTimersByTimeAsync(1_500)
    expect(spotifyWin.loadURL).toHaveBeenCalledTimes(1)
    expect(spotifyWin.webContents.setAudioMuted).toHaveBeenCalledTimes(1)
    expect(spotifyWin.webContents.setAudioMuted).toHaveBeenCalledWith(true)
  })

  it('escalates sustained /connect-state/v1 401 via login, uses reloadIgnoringCache on error recovery, resets drifted player sub-paths, and recovers unresponsive renderers', async () => {
    const { applicationStore, spotifyWin } = await bootMain()
    applicationStore.setState({ isLoggedIn: true })
    spotifyWin.webContents.url = 'https://open.spotify.com/'
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.reload.mockClear()
    spotifyWin.webContents.reloadIgnoringCache.mockClear()

    // Establish healthy baseline
    ipcMainEmitter.emit('spotify-dealer-status', makeSpotifyIpcEvent(spotifyWin), {
      event: 'open',
      openCount: 1
    })
    ipcMainEmitter.emit(
      'spotify-player-state',
      makeSpotifyIpcEvent(spotifyWin),
      { is_playing: false, timestamp: '1000' },
      undefined,
      'http'
    )

    // 1. Error-driven recovery on root open.spotify.com uses reloadIgnoringCache()
    ipcMainEmitter.emit('spotify-connect-state-error', makeSpotifyIpcEvent(spotifyWin), {
      status: 503,
      method: 'PUT'
    })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(spotifyWin.webContents.reloadIgnoringCache).toHaveBeenCalledTimes(1)
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()

    // Simulate clean reload completing
    spotifyWin.webContents.emit(
      'did-start-navigation',
      {},
      'https://open.spotify.com/',
      false,
      true
    )
    ipcMainEmitter.emit('spotify-dealer-status', makeSpotifyIpcEvent(spotifyWin), {
      event: 'open',
      openCount: 1
    })
    ipcMainEmitter.emit(
      'spotify-player-state',
      makeSpotifyIpcEvent(spotifyWin),
      { is_playing: false, timestamp: '2000' },
      undefined,
      'http'
    )

    // 2. Sustained HTTP 401 escalates directly to safeLoadSpotifyLogin()
    ipcMainEmitter.emit('spotify-connect-state-error', makeSpotifyIpcEvent(spotifyWin), {
      status: 401,
      method: 'PUT'
    })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(spotifyWin.loadURL).toHaveBeenCalledWith('https://accounts.spotify.com/login')

    // 3. Reload recovery from a drifted sub-path resets cleanly to __PLAYER_URL__
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.url = 'https://open.spotify.com/error-route'
    spotifyWin.webContents.emit(
      'did-start-navigation',
      {},
      'https://open.spotify.com/error-route',
      false,
      true
    )
    ipcMainEmitter.emit('spotify-dealer-status', makeSpotifyIpcEvent(spotifyWin), {
      event: 'open',
      openCount: 1
    })
    ipcMainEmitter.emit(
      'spotify-player-state',
      makeSpotifyIpcEvent(spotifyWin),
      { is_playing: false, timestamp: '3000' },
      undefined,
      'http'
    )
    ipcMainEmitter.emit('spotify-connect-state-error', makeSpotifyIpcEvent(spotifyWin), {
      status: 503,
      method: 'PUT'
    })
    await vi.advanceTimersByTimeAsync(35_000)
    expect(spotifyWin.loadURL).toHaveBeenCalledWith('https://open.spotify.com/')

    // 4. Unresponsive renderer escalates to login after 20s unless responsive returns first
    spotifyWin.loadURL.mockClear()
    spotifyWin.webContents.url = 'https://open.spotify.com/'
    spotifyWin.webContents.emit(
      'did-start-navigation',
      {},
      'https://open.spotify.com/',
      false,
      true
    )
    ipcMainEmitter.emit('spotify-dealer-status', makeSpotifyIpcEvent(spotifyWin), {
      event: 'open',
      openCount: 1
    })
    ipcMainEmitter.emit(
      'spotify-player-state',
      makeSpotifyIpcEvent(spotifyWin),
      { is_playing: false, timestamp: '4000' },
      undefined,
      'http'
    )
    spotifyWin.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(10_000)
    spotifyWin.emit('responsive')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(spotifyWin.loadURL).not.toHaveBeenCalled()

    spotifyWin.emit('unresponsive')
    await vi.advanceTimersByTimeAsync(25_000)
    expect(spotifyWin.loadURL).toHaveBeenCalledWith('https://accounts.spotify.com/login')
  })

  it('opens local API playground only when Local Server is enabled and wipes spotifySession token on before-quit', async () => {
    const { settingsWin, spotifyWin, applicationStore } = await bootMain()
    const { shell } = await import('electron')
    const { spotifySession: spotifySessionStore } = await import('./spotify/session')

    expect(ipcMainEmitter.listenerCount('open-api-playground')).toBe(1)
    expect(spotifyWin.webContents.setAudioMuted).toHaveBeenCalledWith(true)

    // Ignored when Local Server is disabled
    ipcMainEmitter.emit('open-api-playground', makeSettingsIpcEvent(settingsWin))
    expect(shell.openExternal).not.toHaveBeenCalled()

    // Opens 127.0.0.1:<port>/debug/ when Local Server is enabled in production
    applicationStore.setState({
      userSettings: {
        ...applicationStore.getState().userSettings,
        enableWebWidget: true
      }
    })
    ipcMainEmitter.emit('open-api-playground', makeSettingsIpcEvent(settingsWin))
    expect(shell.openExternal).toHaveBeenCalledWith('http://127.0.0.1:24872/debug/')

    // Ignored when webWidgetPortError is active
    vi.mocked(shell.openExternal).mockClear()
    applicationStore.setState({ webWidgetPortError: true })
    ipcMainEmitter.emit('open-api-playground', makeSettingsIpcEvent(settingsWin))
    expect(shell.openExternal).not.toHaveBeenCalled()

    // Verify intercepted Bearer token is mirrored to spotifySession (only when logged in) and wiped on before-quit
    applicationStore.setState({ isLoggedIn: true })
    const listener = spotifySession.webRequest.beforeSendHeadersListener
    expect(listener).toBeTypeOf('function')
    const cb = vi.fn()
    const localHex = 'ffac48200d271cc5b72150ebfde90cac4678d4be'
    const localPrefix = localHex.slice(0, 35)
    listener!(
      {
        webContentsId: spotifyWin.webContents.id,
        url: `https://gew1-spclient.spotify.com/connect-state/v1/devices/hobs_${localPrefix}`,
        method: 'PUT',
        requestHeaders: {
          Authorization: 'Bearer test-access-token-1234567890',
          'client-token': 'test-client-token-1234567890',
          'spotify-app-version': '1.2.88.0',
          'accept-language': 'en-US'
        }
      },
      cb
    )
    expect(spotifySessionStore.getSnapshot()).toMatchObject({
      accessToken: 'test-access-token-1234567890',
      clientToken: 'test-client-token-1234567890',
      appVersion: '1.2.88.0',
      acceptLanguage: 'en-US',
      spclientOrigin: 'https://gew1-spclient.spotify.com',
      localDeviceId: null,
      localDeviceIdPrefix: localPrefix
    })
    expect(spotifySessionStore.matchAndPromoteLocalDeviceId(localHex)).toBe(true)
    expect(spotifySessionStore.getSnapshot().localDeviceId).toBe(localHex)
    expect(spotifySessionStore.getSnapshot().userAgent).toBeTruthy()

    ipcMainEmitter.emit('quit', makeSettingsIpcEvent(settingsWin))
    await vi.waitFor(() => {
      expect(spotifyWin.isDestroyed()).toBe(true)
      const snap = spotifySessionStore.getSnapshot()
      expect(snap.accessToken).toBeNull()
      expect(snap.clientToken).toBeNull()
      expect(snap.localDeviceId).toBeNull()
      expect(snap.localDeviceIdPrefix).toBeNull()
      expect(snap.spclientOrigin).toBe('https://spclient.wg.spotify.com')
      expect(snap.userAgent).toBeTruthy()
    })
  })

  it('wipes spotifySession token immediately on logout before async storage teardown and routes open-api-playground safely across dev and packaged builds', async () => {
    const { settingsWin, spotifyWin } = await bootMain()
    const { spotifySession: spotifySessionStore } = await import('./spotify/session')
    const { extendedMetadataFetcher } = await import('./spotify/extended-metadata')

    spotifySessionStore.setAccessToken('logout-token-1234567890')
    let resolveClearStorage!: () => void
    spotifySession.clearStorageData.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveClearStorage = r
        })
    )

    ipcMainEmitter.emit('logout', makeSettingsIpcEvent(settingsWin))
    // Before async clearStorageData even resolves, token is ALREADY wiped!
    expect(spotifySessionStore.getSnapshot().accessToken).toBeNull()
    expect(extendedMetadataFetcher.resetSession).toHaveBeenCalledWith({ wipeToken: true })
    await Promise.resolve()
    resolveClearStorage()
    await vi.waitFor(() => {
      expect(spotifyWin.loadURL).toHaveBeenCalledWith('https://accounts.spotify.com/login')
    })

    // Dev mode positive path: unpacked dev with loopback ELECTRON_RENDERER_URL opens Vite dev playground
    // and loads normalized ${devOrigin}/preferences/index.html (no double slash)
    vi.resetModules()
    vi.stubEnv('ELECTRON_RENDERER_URL', 'http://localhost:5173/')
    try {
      const devBoot = await bootMain({ isDev: true, isPackaged: false })
      const { shell } = await import('electron')
      const devSettingsUrl = 'http://localhost:5173/preferences/index.html'
      expect(devBoot.settingsWin.loadURL).toHaveBeenCalledWith(devSettingsUrl)
      expect(devBoot.settingsWin.loadFile).not.toHaveBeenCalled()
      devBoot.settingsWin.webContents.url = devSettingsUrl
      devBoot.applicationStore.setState({
        userSettings: {
          ...devBoot.applicationStore.getState().userSettings,
          enableWebWidget: true
        }
      })
      ipcMainEmitter.emit('open-api-playground', {
        sender: devBoot.settingsWin.webContents,
        senderFrame: { parent: null, url: devSettingsUrl }
      })
      expect(shell.openExternal).toHaveBeenCalledWith('http://localhost:5173/debug/?__wsport=24872')

      // Packaged build ignores ELECTRON_RENDERER_URL (falls back to loadFile and opens local 127.0.0.1 playground)
      vi.resetModules()
      const packagedBoot = await bootMain({ isDev: true, isPackaged: true })
      const packagedShell = (await import('electron')).shell
      expect(packagedBoot.settingsWin.loadURL).not.toHaveBeenCalled()
      expect(packagedBoot.settingsWin.loadFile).toHaveBeenCalledTimes(1)
      packagedBoot.applicationStore.setState({
        userSettings: {
          ...packagedBoot.applicationStore.getState().userSettings,
          enableWebWidget: true
        }
      })
      ipcMainEmitter.emit('open-api-playground', makeSettingsIpcEvent(packagedBoot.settingsWin))
      expect(packagedShell.openExternal).toHaveBeenCalledWith('http://127.0.0.1:24872/debug/')

      // Non-loopback ELECTRON_RENDERER_URL in unpacked dev is ignored for settingsWindow and playground URL
      vi.resetModules()
      vi.stubEnv('ELECTRON_RENDERER_URL', 'https://evil.example/')
      const unsafeDevBoot = await bootMain({ isDev: true, isPackaged: false })
      const unsafeShell = (await import('electron')).shell
      expect(unsafeDevBoot.settingsWin.loadURL).not.toHaveBeenCalled()
      expect(unsafeDevBoot.settingsWin.loadFile).toHaveBeenCalledTimes(1)
      unsafeDevBoot.applicationStore.setState({
        userSettings: {
          ...unsafeDevBoot.applicationStore.getState().userSettings,
          enableWebWidget: true
        }
      })
      ipcMainEmitter.emit('open-api-playground', makeSettingsIpcEvent(unsafeDevBoot.settingsWin))
      expect(unsafeShell.openExternal).toHaveBeenCalledWith('http://127.0.0.1:24872/debug/')
      ipcMainEmitter.emit(
        'set-user-settings',
        {
          sender: unsafeDevBoot.settingsWin.webContents,
          senderFrame: { parent: null, url: 'https://evil.example/preferences/index.html' }
        },
        { allowPlaybackControl: true }
      )
      expect(unsafeDevBoot.applicationStore.getState().userSettings.allowPlaybackControl).toBe(
        false
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('ignores ERR_ABORTED (-3) on did-fail-load for refreshInFlight, clears it on real load failures, and clamps spoofed receivedAtMs on spotify-client-token', async () => {
    const { spotifyWin } = await bootMain()
    const { spotifySession: spotifySessionStore } = await import('./spotify/session')

    // 1. did-fail-load with ERR_ABORTED (-3) or subframe must NOT end an active credential refresh
    spotifySessionStore.beginCredentialRefresh()
    spotifyWin.webContents.emit(
      'did-fail-load',
      {},
      -3,
      'ERR_ABORTED',
      'https://open.spotify.com/',
      true
    )
    expect(spotifySessionStore.isRefreshingCredentials()).toBe(true)

    spotifyWin.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://open.spotify.com/subframe',
      false
    )
    expect(spotifySessionStore.isRefreshingCredentials()).toBe(true)

    // Real main-frame load failure ends refreshInFlight so waiting API callers unblock immediately
    spotifyWin.webContents.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://open.spotify.com/',
      true
    )
    expect(spotifySessionStore.isRefreshingCredentials()).toBe(false)

    // 2. spotify-client-token clamps out-of-range renderer receivedAtMs to main Date.now()
    const clientTokenBody = new TextEncoder().encode(
      JSON.stringify({
        granted_token: { token: 'ctok-clamped-1234567890', expires_after_seconds: 120 }
      })
    )
    const nowBefore = Date.now()
    ipcMainEmitter.emit(
      'spotify-client-token',
      {
        sender: spotifyWin.webContents,
        senderFrame: { parent: null, url: 'https://open.spotify.com/' }
      },
      {
        contentType: 'application/json',
        body: clientTokenBody,
        receivedAtMs: nowBefore + 365 * 24 * 60 * 60 * 1_000
      }
    )
    const snap = spotifySessionStore.getSnapshot()
    expect(snap.clientToken).toBe('ctok-clamped-1234567890')
    expect(snap.clientTokenExpiresAtLocalMs).toBeGreaterThanOrEqual(nowBefore + 115_000)
    expect(snap.clientTokenExpiresAtLocalMs).toBeLessThanOrEqual(Date.now() + 125_000)

    // 3. onHeadersReceived 401 on api-partner.spotify.com marks tracked accessToken rejected
    const { applicationStore: appStore } = await import('./state')
    appStore.setState({ isLoggedIn: true })
    spotifySessionStore.setAccessToken('partner-401-token-12345', { source: 'api-token' })
    spotifySession.webRequest.beforeSendHeadersListener!(
      {
        id: 777,
        webContentsId: spotifyWin.webContents.id,
        url: 'https://api-partner.spotify.com/pathfinder/v2/query',
        method: 'POST',
        requestHeaders: {
          Authorization: 'Bearer partner-401-token-12345'
        }
      },
      vi.fn()
    )
    spotifySession.webRequest.headersReceivedListener!(
      {
        id: 777,
        webContentsId: spotifyWin.webContents.id,
        resourceType: 'xhr',
        url: 'https://api-partner.spotify.com/pathfinder/v2/query',
        statusCode: 401,
        responseHeaders: {}
      },
      vi.fn()
    )
    expect(spotifySessionStore.getSnapshot().accessToken).toBeNull()

    // 4. onHeadersReceived main-frame HTTP 503 on open.spotify.com ends refreshInFlight immediately
    spotifySessionStore.beginCredentialRefresh()
    expect(spotifySessionStore.isRefreshingCredentials()).toBe(true)
    spotifySession.webRequest.headersReceivedListener!(
      {
        id: 778,
        webContentsId: spotifyWin.webContents.id,
        resourceType: 'mainFrame',
        url: 'https://open.spotify.com/',
        statusCode: 503,
        responseHeaders: {}
      },
      vi.fn()
    )
    expect(spotifySessionStore.isRefreshingCredentials()).toBe(false)
  })
})
