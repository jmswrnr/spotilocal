import electron, {
  app,
  BrowserWindow,
  ipcMain,
  components,
  Menu,
  nativeTheme,
  Tray,
  shell,
  dialog,
  powerMonitor,
  net
} from 'electron'
import { join } from 'path'
import { pathToFileURL } from 'node:url'
import icon from '../../resources/icon-16.png?asset'
import appIcon from '../../resources/icon.png?asset'
import {
  handleSpotifyCanvasData,
  handleSpotifyClusterData,
  handleSpotifyEpisodeDataV2,
  handleSpotifyPlayerState,
  handleSpotifyTrackDataV1,
  handleSpotifyTrackDataV2
} from './spotify/api-handlers'
import { extendedMetadataFetcher } from './spotify/extended-metadata'
import { decodeClientTokenResponse, spotifySession } from './spotify/session'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import {
  applicationStore,
  detectHasHistoryFiles,
  remoteStateSlice,
  resolveSettingsWindowMode
} from './state'
import { initAutoUpdate, isSelfUpdateReady, quitAndInstallUpdate } from './auto-update'
import { autoPlacement, computePosition, shift, type Placement } from '@floating-ui/core'
import { ApplicationState, RemoteApplicationState, SettingsWindowMode } from '@shared/types/state'
import { outputDirectory, SETTINGS_WINDOW_SIZE, WINDOWED_SETTINGS_WINDOW_SIZE } from './constants'
import { produce } from 'immer'
import { shallow } from 'zustand/shallow'
import { mkdirSync } from 'node:fs'
import './spotify'
import { initFiles } from './spotify'
import { closeWebWidget, getActiveWebWidgetPort, initWebWidget } from './web-widget'
import { pausePlaybackOnCrash, resetPlaybackState } from './spotify/resolver'
import { SpotifyConnectionWatchdog } from './spotify/connection-watchdog'
import { clearHistory, flushPendingHistoryWrite } from './spotify/file-exports/history'
import { flushAtomicWrites } from './spotify/file-exports/atomic-write'
import { settingsDiskStore } from './disk-storage'
import { sanitizeUserSettingsPatch } from './settings-sanitize'
import {
  buildDevDebugWidgetUrl,
  buildLocalApiPlaygroundUrl,
  classifySpotifyLoginResponse,
  extractBearerToken,
  extractBoundedHeader,
  extractLocalDeviceId,
  extractLocalObserverDevicePrefix,
  extractRegionalSpclientOrigin,
  isAllowedSettingsUrl,
  isAllowedSpotifyNavigationUrl,
  isAllowedSpotifyPermission,
  isAllowedSpotifyTokenHost,
  isSpotifyPlayerOrigin,
  isValidSystemClockOffset,
  resolveSafeDevRendererOrigin,
  resolveSafeExternalReleaseUrl
} from './security'
import { logger } from './logger'

app.commandLine.appendSwitch('wm-window-animations-disabled')

if (is.dev && !app.isPackaged && process.env.SPOTILOCAL_DEBUG_PORT) {
  const debugPort = Number(process.env.SPOTILOCAL_DEBUG_PORT)
  if (Number.isInteger(debugPort) && debugPort > 0 && debugPort <= 65535) {
    app.commandLine.appendSwitch('remote-debugging-address', '127.0.0.1')
    app.commandLine.appendSwitch('remote-debugging-port', String(debugPort))
  }
}

process.on('uncaughtException', (error) => {
  logger.error('main', 'Uncaught exception', error)
})
process.on('unhandledRejection', (reason) => {
  logger.error('main', 'Unhandled promise rejection', reason)
})

let tray: Tray
let spotifyWindow: BrowserWindow
let settingsWindow: BrowserWindow
let settingsWindowMode: SettingsWindowMode = resolveSettingsWindowMode(
  applicationStore.getState().userSettings.dev_windowedMode
)
let isQuitting = false
let isRecreatingSettingsWindow = false
let quitFlushPromise: Promise<void> | null = null
let hasFinishedQuitFlush = false
let isLoggingOut = false
let isTogglingSettings = false
let isModalDialogOpen = false
let hasPositionedWindowedSettings = false
let trayPositionOnWindowOpen: Electron.Rectangle
let lastSettingsBlurAt: number | null = null
let desiredSettingsSize = {
  ...(settingsWindowMode === 'windowed' ? WINDOWED_SETTINGS_WINDOW_SIZE : SETTINGS_WINDOW_SIZE)
}

export { resolveSafeExternalReleaseUrl }

const SETTINGS_FILE_URL = pathToFileURL(join(__dirname, '../renderer/preferences/index.html')).href

const getSafeDevRendererOrigin = (): string | null =>
  is.dev && !app.isPackaged
    ? resolveSafeDevRendererOrigin(process.env['ELECTRON_RENDERER_URL'])
    : null

const isAllowedSettingsWindowUrl = (rawUrl: string): boolean => {
  const devOrigin = getSafeDevRendererOrigin()
  return isAllowedSettingsUrl(rawUrl, {
    expectedFileUrl: SETTINGS_FILE_URL,
    devRendererUrl: devOrigin ?? undefined,
    isDev: Boolean(devOrigin)
  })
}

const isFromSettingsWindow = (event: Electron.IpcMainEvent): boolean =>
  Boolean(
    !isQuitting &&
    settingsWindow &&
    !settingsWindow.isDestroyed() &&
    event.sender === settingsWindow.webContents &&
    event.senderFrame !== null &&
    event.senderFrame.parent === null &&
    isAllowedSettingsWindowUrl(event.senderFrame.url)
  )

const isFromSpotifyWindow = (event: Electron.IpcMainEvent): boolean =>
  Boolean(
    !isQuitting &&
    !isLoggingOut &&
    spotifyWindow &&
    !spotifyWindow.isDestroyed() &&
    event.sender === spotifyWindow.webContents &&
    event.senderFrame !== null &&
    event.senderFrame.parent === null &&
    isSpotifyPlayerOrigin(event.senderFrame.url)
  )

const safeLoadSpotifyUrl = async (url: string, label: string): Promise<boolean> => {
  if (isQuitting || !spotifyWindow || spotifyWindow.isDestroyed()) {
    return false
  }
  try {
    await spotifyWindow.loadURL(url)
    return true
  } catch (error) {
    // ERR_ABORTED is expected when Spotify immediately redirects during OAuth/session restore.
    const code = (error as { code?: string })?.code
    if (code !== 'ERR_ABORTED') {
      logger.warn('spotify', `Failed to load ${label}`, error)
      spotifySession.endCredentialRefresh()
      return false
    }
    return true
  }
}

const safeLoadSpotifyLogin = () => safeLoadSpotifyUrl(__LOGIN_URL__, 'Spotify login URL')

const TRAY_BLUR_DEBOUNCE_MS = 250
const RENDER_CRASH_BACKOFF_MS = [0, 1_000, 5_000, 15_000, 60_000] as const
const RENDER_CRASH_RESET_WINDOW_MS = 60_000

const createCrashRecoveryScheduler = (recover: () => void) => {
  let timer: ReturnType<typeof setTimeout> | null = null
  let consecutiveCrashes = 0
  let lastRecoveredAt: number | null = null

  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const schedule = () => {
    if (timer !== null) {
      return
    }
    const now = performance.now()
    if (lastRecoveredAt !== null && now - lastRecoveredAt >= RENDER_CRASH_RESET_WINDOW_MS) {
      consecutiveCrashes = 0
    }
    const delayMs =
      RENDER_CRASH_BACKOFF_MS[Math.min(consecutiveCrashes, RENDER_CRASH_BACKOFF_MS.length - 1)]
    consecutiveCrashes += 1
    if (delayMs === 0) {
      lastRecoveredAt = now
      recover()
      return
    }
    timer = setTimeout(() => {
      timer = null
      lastRecoveredAt = performance.now()
      recover()
    }, delayMs)
    timer.unref?.()
  }

  const isPending = () => timer !== null

  return { schedule, clear, isPending }
}

const getCursorAnchorBounds = (): Electron.Rectangle => {
  const cursor = electron.screen.getCursorScreenPoint()
  return { x: cursor.x, y: cursor.y, width: 1, height: 1 }
}

const getTrayAnchorBounds = (): Electron.Rectangle => {
  const bounds = trayPositionOnWindowOpen || (tray ? tray.getBounds() : undefined)
  if (bounds && (bounds.width > 0 || bounds.height > 0)) {
    return bounds
  }
  return getCursorAnchorBounds()
}

const getAllowedTrayPlacements = (
  anchor: Electron.Rectangle,
  workArea: Electron.Rectangle
): Placement[] => {
  const edgeMargin = 8
  if (anchor.y <= workArea.y + edgeMargin) {
    return ['bottom']
  }
  if (anchor.y + anchor.height >= workArea.y + workArea.height - edgeMargin) {
    return ['top']
  }
  if (anchor.x <= workArea.x + edgeMargin) {
    return ['right']
  }
  if (anchor.x + anchor.width >= workArea.x + workArea.width - edgeMargin) {
    return ['left']
  }
  return ['top', 'bottom', 'left', 'right']
}

const positionWindowToTray = async (window: BrowserWindow, animate: boolean = false) => {
  if (!tray || window.isDestroyed()) {
    return
  }
  const anchor = getTrayAnchorBounds()
  const [windowWidth, windowHeight] = window.getSize()
  const display = electron.screen.getDisplayMatching(anchor)
  const allowedPlacements = getAllowedTrayPlacements(anchor, display.workArea)
  const position = await computePosition(
    anchor,
    { width: windowWidth, height: windowHeight, x: 0, y: 0 },
    {
      platform: {
        getElementRects: (data) => data,
        getDimensions: (element) => element,
        getClippingRect: () => display.workArea
      },
      middleware: [
        autoPlacement({ allowedPlacements }),
        shift({
          padding: 16
        })
      ]
    }
  )
  if (window.isDestroyed()) {
    return
  }
  window.setPosition(Math.floor(position.x), Math.floor(position.y), animate)
}

const WORK_AREA_VERTICAL_MARGIN_PX = 32
const WINDOWED_WORK_AREA_VERTICAL_MARGIN_PX = 80

const getWindowedBackgroundColor = (): string =>
  nativeTheme.shouldUseDarkColors ? '#000000' : '#d2cfde'

const getMaxSettingsHeight = (): number => {
  if (settingsWindowMode === 'windowed') {
    const display =
      settingsWindow && !settingsWindow.isDestroyed()
        ? electron.screen.getDisplayMatching(settingsWindow.getBounds())
        : electron.screen.getPrimaryDisplay()
    return Math.max(200, display.workArea.height - WINDOWED_WORK_AREA_VERTICAL_MARGIN_PX)
  }
  const anchor = tray ? getTrayAnchorBounds() : undefined
  const display = anchor
    ? electron.screen.getDisplayMatching(anchor)
    : electron.screen.getPrimaryDisplay()
  return Math.max(200, display.workArea.height - WORK_AREA_VERTICAL_MARGIN_PX)
}

const applyClampedSettingsSize = (width: number, height: number) => {
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    return
  }
  const w = Math.max(200, Math.min(1200, Math.round(width)))
  const h = Math.max(100, Math.min(getMaxSettingsHeight(), Math.round(height)))
  const [curW, curH] = settingsWindow.getContentSize()
  if (curW === w && curH === h) {
    return
  }
  settingsWindow.setContentSize(w, h)
}

const openOutputDirectory = () => {
  try {
    mkdirSync(outputDirectory, { recursive: true })
  } catch (error) {
    logger.warn('init', 'Failed to ensure output directory exists before opening', error)
  }
  void shell.openPath(outputDirectory).then((err) => {
    if (err) {
      logger.warn('init', `Failed to open output directory: ${err}`)
    }
  })
}

const quitApplication = () => {
  isQuitting = true
  app.quit()
}

const updateLinuxTrayMenu = () => {
  if (process.platform !== 'linux' || !tray || tray.isDestroyed()) {
    return
  }
  const isVisible = Boolean(
    settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()
  )
  const menu = Menu.buildFromTemplate([
    {
      label: isVisible ? 'Hide Spotilocal' : 'Show Spotilocal',
      click: () => void toggleSettingsWindow()
    },
    {
      label: 'Open Output Folder',
      click: () => openOutputDirectory()
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => quitApplication()
    }
  ])
  tray.setContextMenu(menu)
}

const showSettingsWindow = async () => {
  if (isQuitting || isTogglingSettings || !settingsWindow || settingsWindow.isDestroyed()) {
    return
  }
  isTogglingSettings = true
  try {
    if (settingsWindowMode === 'windowed') {
      if (settingsWindow.isMinimized()) {
        settingsWindow.restore()
      }
      applyClampedSettingsSize(desiredSettingsSize.width, desiredSettingsSize.height)
      if (!hasPositionedWindowedSettings) {
        settingsWindow.center()
        hasPositionedWindowedSettings = true
      }
      if (isQuitting || !settingsWindow || settingsWindow.isDestroyed()) {
        return
      }
      settingsWindow.show()
      settingsWindow.moveTop()
      settingsWindow.focus()
      return
    }
    const rawBounds = tray ? tray.getBounds() : { x: 0, y: 0, width: 0, height: 0 }
    trayPositionOnWindowOpen =
      rawBounds.width > 0 || rawBounds.height > 0 ? rawBounds : getCursorAnchorBounds()
    applyClampedSettingsSize(desiredSettingsSize.width, desiredSettingsSize.height)
    await positionWindowToTray(settingsWindow)
    if (isQuitting || !settingsWindow || settingsWindow.isDestroyed()) {
      return
    }
    settingsWindow.show()
  } finally {
    isTogglingSettings = false
  }
}

const toggleSettingsWindow = async () => {
  if (isQuitting || isTogglingSettings || !settingsWindow || settingsWindow.isDestroyed()) {
    return
  }
  if (settingsWindowMode === 'windowed') {
    if (settingsWindow.isVisible() && !settingsWindow.isMinimized() && settingsWindow.isFocused()) {
      settingsWindow.hide()
      return
    }
    await showSettingsWindow()
    return
  }
  if (settingsWindow.isVisible()) {
    settingsWindow.hide()
    return
  }
  // If blur just hid the window from this exact tray click, stay hidden instead of flickering open.
  if (
    lastSettingsBlurAt !== null &&
    performance.now() - lastSettingsBlurAt < TRAY_BLUR_DEBOUNCE_MS
  ) {
    return
  }
  await showSettingsWindow()
}

const sendStateToRenderer = (slice: RemoteApplicationState, force = false) => {
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    return
  }
  if (!force && !settingsWindow.isVisible()) {
    return
  }

  settingsWindow.webContents.send('state-update', slice)
}

const syncLoginItemSettings = (runOnStartup: boolean) => {
  if (!applicationStore.getState().canRunOnStartup) {
    return
  }
  try {
    app.setLoginItemSettings({
      openAtLogin: runOnStartup
    })
  } catch (error) {
    logger.warn('startup', 'Failed to update login item settings', error)
  }
}

const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      void showSettingsWindow()
    }
  })

  app.whenReady().then(async () => {
    electronApp.setAppUserModelId('com.spotilocal.app')

    // Register before creating any BrowserWindow so production reload/zoom shortcuts are blocked.
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    if (process.platform === 'darwin') {
      app.dock?.hide()
    }

    try {
      initFiles()
    } catch (error) {
      logger.error('init', 'Error creating output files', error)
      dialog.showErrorBox('Spotilocal Initialization Error', 'Error creating output files')
    }
    initWebWidget()
    try {
      await components.whenReady([components.WIDEVINE_CDM_ID])
    } catch (error) {
      logger.error('init', 'Unable to load required Widevine CDM components', error)
      dialog.showErrorBox(
        'Spotilocal Initialization Error',
        'Unable to load required Widevine CDM components'
      )
      return app.exit(1)
    }

    // Reconcile runOnStartup setting with OS login item state on packaged installed builds.
    if (applicationStore.getState().canRunOnStartup) {
      try {
        const osLogin = app.getLoginItemSettings().openAtLogin
        if (osLogin !== applicationStore.getState().userSettings.runOnStartup) {
          syncLoginItemSettings(applicationStore.getState().userSettings.runOnStartup)
        }
      } catch (error) {
        logger.warn('startup', 'Failed to read login item settings', error)
      }
    }

    initAutoUpdate({
      onBeforeQuitForUpdate: () => {
        isQuitting = true
      }
    })

    const settingsCrashRecovery = createCrashRecoveryScheduler(() => {
      if (
        isQuitting ||
        isRecreatingSettingsWindow ||
        !settingsWindow ||
        settingsWindow.isDestroyed()
      ) {
        return
      }
      recreateSettingsWindow(settingsWindowMode, true)
    })

    const createSettingsWindow = (mode: SettingsWindowMode): BrowserWindow => {
      const isWindowed = mode === 'windowed'
      const defaultSize = isWindowed ? WINDOWED_SETTINGS_WINDOW_SIZE : SETTINGS_WINDOW_SIZE
      const win = new BrowserWindow({
        ...defaultSize,
        title: `Spotilocal v${__VERSION__}`,
        icon: process.platform === 'linux' ? appIcon : undefined,
        useContentSize: true,
        alwaysOnTop: !isWindowed,
        fullscreenable: false,
        maximizable: false,
        frame: isWindowed,
        resizable: isWindowed || is.dev,
        minWidth: isWindowed ? 280 : SETTINGS_WINDOW_SIZE.width,
        maxWidth: isWindowed ? 420 : undefined,
        minHeight: 200,
        show: false,
        skipTaskbar: !isWindowed,
        transparent: !isWindowed,
        backgroundColor: isWindowed ? getWindowedBackgroundColor() : undefined,
        hasShadow: isWindowed,
        roundedCorners: isWindowed,
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          devTools: is.dev,
          preload: join(__dirname, '../preload/settings.js')
        }
      })
      win.setMenu(null)
      if (isWindowed) {
        win.on('page-title-updated', (event) => {
          event.preventDefault()
        })
      }
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      win.webContents.on('will-attach-webview', (event) => {
        event.preventDefault()
      })
      win.webContents.on('will-navigate', (event, targetUrl) => {
        if (isAllowedSettingsWindowUrl(targetUrl)) {
          return
        }
        event.preventDefault()
      })
      win.webContents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
        if (isMainFrame && !isAllowedSettingsWindowUrl(targetUrl)) {
          event.preventDefault()
        }
      })
      win.webContents.session.setPermissionRequestHandler(
        (webContents, permission, callback, details) => {
          const origin = details?.requestingUrl || webContents?.getURL() || ''
          callback(
            Boolean(
              settingsWindow &&
              !settingsWindow.isDestroyed() &&
              webContents === settingsWindow.webContents &&
              permission === 'clipboard-sanitized-write' &&
              isAllowedSettingsWindowUrl(origin)
            )
          )
        }
      )
      win.webContents.session.setPermissionCheckHandler(
        (webContents, permission, requestingOrigin, details) => {
          const origin =
            details?.requestingUrl ||
            (requestingOrigin && requestingOrigin !== 'file://' ? requestingOrigin : '') ||
            webContents?.getURL() ||
            ''
          return Boolean(
            settingsWindow &&
            !settingsWindow.isDestroyed() &&
            webContents === settingsWindow.webContents &&
            permission === 'clipboard-sanitized-write' &&
            isAllowedSettingsWindowUrl(origin)
          )
        }
      )
      win.webContents.on('render-process-gone', (_event, details) => {
        logger.error('settings', 'Settings renderer process exited unexpectedly', details)
        if (
          isQuitting ||
          isRecreatingSettingsWindow ||
          settingsWindow !== win ||
          win.isDestroyed()
        ) {
          return
        }
        settingsCrashRecovery.schedule()
      })
      win.on('close', (event) => {
        if (!isQuitting && !isRecreatingSettingsWindow) {
          event.preventDefault()
          win.hide()
        }
      })
      if (!is.dev && !isWindowed) {
        win.on('blur', () => {
          if (isModalDialogOpen) {
            return
          }
          lastSettingsBlurAt = performance.now()
          win.hide()
        })
      }
      win.on('show', () => {
        const hasHistoryFiles = detectHasHistoryFiles()
        if (applicationStore.getState().hasHistoryFiles !== hasHistoryFiles) {
          applicationStore.setState({ hasHistoryFiles })
        }
        sendStateToRenderer(remoteStateSlice(applicationStore.getState()), true)
        updateLinuxTrayMenu()
      })
      win.on('hide', () => {
        updateLinuxTrayMenu()
      })
      const devOrigin = getSafeDevRendererOrigin()
      if (devOrigin) {
        void win.loadURL(`${devOrigin}/preferences/index.html`)
      } else {
        void win.loadFile(join(__dirname, '../renderer/preferences/index.html'))
      }
      return win
    }

    const recreateSettingsWindow = (nextMode: SettingsWindowMode, force = false) => {
      if (!force && nextMode === settingsWindowMode) {
        return
      }
      if (!force) {
        settingsCrashRecovery.clear()
      }
      const previousWindow = settingsWindow
      const wasVisible = Boolean(
        previousWindow && !previousWindow.isDestroyed() && previousWindow.isVisible()
      )
      isRecreatingSettingsWindow = true
      try {
        settingsWindowMode = nextMode
        desiredSettingsSize = {
          ...(nextMode === 'windowed' ? WINDOWED_SETTINGS_WINDOW_SIZE : SETTINGS_WINDOW_SIZE)
        }
        hasPositionedWindowedSettings = false
        const nextWindow = createSettingsWindow(nextMode)
        settingsWindow = nextWindow
        if (previousWindow && !previousWindow.isDestroyed()) {
          previousWindow.destroy()
        }
        if (wasVisible) {
          nextWindow.once('ready-to-show', () => {
            if (settingsWindow === nextWindow && !nextWindow.isDestroyed()) {
              void showSettingsWindow()
            }
          })
        }
      } finally {
        isRecreatingSettingsWindow = false
      }
      updateLinuxTrayMenu()
    }

    nativeTheme.on('updated', () => {
      if (settingsWindowMode === 'windowed' && settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.setBackgroundColor(getWindowedBackgroundColor())
      }
    })

    settingsWindow = createSettingsWindow(settingsWindowMode)

    if (process.platform === 'linux') {
      settingsWindow.once('ready-to-show', () => {
        if (settingsWindow && !settingsWindow.isDestroyed()) {
          void showSettingsWindow()
        }
      })
    }

    tray = new Tray(icon)
    tray.on('click', () => void toggleSettingsWindow())
    if (process.platform !== 'linux') {
      tray.on('right-click', () => void toggleSettingsWindow())
    }
    tray.setToolTip('Spotilocal')
    updateLinuxTrayMenu()

    const devModeShowSpotifyWindow =
      (is.dev && applicationStore.getState().userSettings.dev_showSpotifyPlayer) ?? false

    spotifyWindow = new BrowserWindow({
      width: 1280,
      height: 800,
      icon: process.platform === 'linux' ? appIcon : undefined,
      show: devModeShowSpotifyWindow ?? false,
      webPreferences: {
        sandbox: true,
        devTools: is.dev,
        backgroundThrottling: false,
        partition: 'persist:spotify',
        contextIsolation: false,
        preload: join(__dirname, '../preload/spotify.js')
      }
    })
    spotifyWindow.setMenu(null)
    // Spotilocal's hidden background window is an observer only and cannot reliably play
    // Widevine-protected Spotify streams without VMP signing; keep its audio muted.
    spotifyWindow.webContents.setAudioMuted(true)

    // Derive a clean Chromium UA dynamically instead of hardcoding a stale Chrome version.
    const cleanUserAgent = spotifyWindow.webContents
      .getUserAgent()
      .replace(/\s*(Electron|Spotilocal)\/\S+/gi, '')
    spotifyWindow.webContents.setUserAgent(cleanUserAgent)
    spotifySession.setUserAgent(cleanUserAgent)
    spotifySession.setSystemClockOffsetProvider(() => applicationStore.getState().systemClockOffset)

    const trackedAuthRequests = new Map<
      number,
      { accessToken: string | null; clientToken: string | null; host: string }
    >()
    const trackOutgoingAuthRequest = (
      requestId: number,
      entry: { accessToken: string | null; clientToken: string | null; host: string }
    ) => {
      if (trackedAuthRequests.has(requestId)) {
        trackedAuthRequests.delete(requestId)
      } else if (trackedAuthRequests.size >= 512) {
        const oldest = trackedAuthRequests.keys().next().value
        if (oldest !== undefined) {
          trackedAuthRequests.delete(oldest)
        }
      }
      trackedAuthRequests.set(requestId, entry)
    }

    // Prevent unexpected popups, webviews, and arbitrary off-origin navigations.
    spotifyWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    spotifyWindow.webContents.on('will-attach-webview', (event) => {
      event.preventDefault()
    })
    spotifyWindow.webContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedSpotifyNavigationUrl(targetUrl)) {
        logger.warn('spotify', `Blocked navigation to disallowed URL: ${targetUrl}`)
        event.preventDefault()
      }
    })
    spotifyWindow.webContents.on('will-redirect', (event, targetUrl, _isInPlace, isMainFrame) => {
      if (isMainFrame && !isAllowedSpotifyNavigationUrl(targetUrl)) {
        logger.warn('spotify', `Blocked redirect to disallowed URL: ${targetUrl}`)
        event.preventDefault()
      }
    })
    spotifyWindow.webContents.on('will-prevent-unload', (event) => {
      if (
        isQuitting ||
        isLoggingOut ||
        !spotifyWindow ||
        spotifyWindow.isDestroyed() ||
        !spotifyWindow.isVisible()
      ) {
        event.preventDefault()
      }
    })
    spotifyWindow.webContents.session.setPermissionRequestHandler(
      (webContents, permission, callback, details) => {
        const origin = details?.requestingUrl || webContents.getURL()
        callback(isAllowedSpotifyPermission(origin, permission))
      }
    )
    spotifyWindow.webContents.session.setPermissionCheckHandler(
      (webContents, permission, requestingOrigin) => {
        const origin = requestingOrigin || webContents?.getURL()
        return isAllowedSpotifyPermission(origin, permission)
      }
    )

    spotifyWindow.webContents.session.webRequest.onBeforeSendHeaders(
      { urls: ['https://*.spotify.com/*'] },
      (details, callback) => {
        try {
          if (
            !isQuitting &&
            !isLoggingOut &&
            spotifyWindow &&
            !spotifyWindow.isDestroyed() &&
            details.webContentsId === spotifyWindow.webContents.id &&
            applicationStore.getState().isLoggedIn !== false &&
            isAllowedSpotifyTokenHost(details.url)
          ) {
            const isConfirmedLoggedIn = applicationStore.getState().isLoggedIn === true
            const token = extractBearerToken(details.requestHeaders)
            if (token && isConfirmedLoggedIn) {
              spotifySession.setAccessToken(token, { source: 'header' })
            }
            if (details.method?.toUpperCase() !== 'OPTIONS') {
              const clientToken = extractBoundedHeader(
                details.requestHeaders,
                'client-token',
                10,
                4096
              )
              if (clientToken) {
                spotifySession.setClientToken(clientToken, { source: 'header' })
              }
              if (token || clientToken) {
                let host = ''
                try {
                  host = new URL(details.url).hostname.toLowerCase()
                } catch {
                  // Ignore invalid URL.
                }
                if (host) {
                  trackOutgoingAuthRequest(details.id, {
                    accessToken: token,
                    clientToken,
                    host
                  })
                }
              }
              const appVersion = extractBoundedHeader(
                details.requestHeaders,
                'spotify-app-version',
                1,
                128
              )
              if (appVersion) {
                spotifySession.setAppVersion(appVersion)
              }
              const acceptLanguage = extractBoundedHeader(
                details.requestHeaders,
                'accept-language',
                1,
                256
              )
              if (acceptLanguage) {
                spotifySession.setAcceptLanguage(acceptLanguage)
              }
              const regionalOrigin = extractRegionalSpclientOrigin(details.url)
              if (regionalOrigin) {
                spotifySession.setSpclientOrigin(regionalOrigin)
              }
              const localDeviceId = extractLocalDeviceId(details.url)
              if (localDeviceId) {
                spotifySession.setLocalDeviceId(localDeviceId)
              } else {
                const localObserverPrefix = extractLocalObserverDevicePrefix(details.url)
                if (localObserverPrefix) {
                  spotifySession.setLocalDeviceIdPrefix(localObserverPrefix)
                }
              }
            }
          }
        } finally {
          callback({})
        }
      }
    )

    spotifyWindow.webContents.session.webRequest.onCompleted(
      { urls: ['https://*.spotify.com/*'] },
      (details) => {
        trackedAuthRequests.delete(details.id)
      }
    )
    spotifyWindow.webContents.session.webRequest.onErrorOccurred(
      { urls: ['https://*.spotify.com/*'] },
      (details) => {
        trackedAuthRequests.delete(details.id)
      }
    )

    const spotifyCrashRecovery = createCrashRecoveryScheduler(() => {
      if (!isQuitting && !isLoggingOut && spotifyWindow && !spotifyWindow.isDestroyed()) {
        spotifyWindow.webContents.setAudioMuted(true)
        void safeLoadSpotifyLogin()
      }
    })

    const spotifyWatchdog = new SpotifyConnectionWatchdog({
      isOnline: () => {
        try {
          return net.isOnline()
        } catch {
          return true
        }
      },
      getSystemIdleTime: () => powerMonitor.getSystemIdleTime(),
      getPlaybackSnapshot: () => {
        const s = applicationStore.getState()
        return {
          isLoggedIn: s.isLoggedIn,
          isPlaying: s.isPlaying,
          positionMs: s.positionMs,
          durationMs: s.durationMs,
          playbackSpeed: s.playbackSpeed,
          lastUpdatedAt: s.lastUpdatedAt
        }
      },
      isSpotifyPlayerPage: () =>
        Boolean(
          spotifyWindow &&
          !spotifyWindow.isDestroyed() &&
          isSpotifyPlayerOrigin(spotifyWindow.webContents.getURL())
        ),
      isBusy: () =>
        isQuitting ||
        isLoggingOut ||
        spotifyCrashRecovery.isPending() ||
        !spotifyWindow ||
        spotifyWindow.isDestroyed(),
      recover: async (mode, reason) => {
        if (isQuitting || isLoggingOut || !spotifyWindow || spotifyWindow.isDestroyed()) {
          return
        }
        spotifyCrashRecovery.clear()
        if (applicationStore.getState().isLoggedIn === true) {
          spotifySession.beginCredentialRefresh()
        }
        const currentUrl = spotifyWindow.webContents.getURL()
        if (mode === 'reload' && isSpotifyPlayerOrigin(currentUrl)) {
          let pathname = '/'
          try {
            pathname = new URL(currentUrl).pathname
          } catch {
            // Fall through to reload.
          }
          if (pathname !== '/' && pathname !== '') {
            await safeLoadSpotifyUrl(__PLAYER_URL__, 'Spotify player URL')
            return
          }
          const isErrorDriven =
            reason === 'dealer-disconnected' ||
            reason === 'dealer-silent' ||
            reason === 'connect-state-error' ||
            reason === 'connect-bootstrap-timeout' ||
            reason === 'playing-overrun' ||
            reason === 'auth-token-rejected'
          try {
            if (
              isErrorDriven &&
              typeof spotifyWindow.webContents.reloadIgnoringCache === 'function'
            ) {
              spotifyWindow.webContents.reloadIgnoringCache()
            } else {
              spotifyWindow.webContents.reload()
            }
          } catch (error) {
            spotifySession.endCredentialRefresh()
            throw error
          }
          return
        }
        await safeLoadSpotifyLogin()
      },
      log: {
        info: (message, detail) => logger.info('spotify', message, detail),
        warn: (message, detail) => logger.warn('spotify', message, detail)
      }
    })

    spotifySession.setAuthRecoveryHandler(() => spotifyWatchdog.requestAuthRecovery())

    spotifyWindow.webContents.session.webRequest.onHeadersReceived((details, callback) => {
      const tracked = trackedAuthRequests.get(details.id)
      if (tracked) {
        trackedAuthRequests.delete(details.id)
      }
      if (
        !isQuitting &&
        !isLoggingOut &&
        spotifyWindow &&
        !spotifyWindow.isDestroyed() &&
        details.webContentsId === spotifyWindow.webContents.id
      ) {
        if (
          details.statusCode === 401 &&
          tracked?.accessToken &&
          (tracked.host === 'api.spotify.com' ||
            tracked.host === 'api-partner.spotify.com' ||
            tracked.host === 'spclient.wg.spotify.com' ||
            /^[a-z0-9-]+-spclient\.spotify\.com$/i.test(tracked.host))
        ) {
          spotifySession.markAccessTokenRejected(tracked.accessToken)
        }
        const loginClassification = classifySpotifyLoginResponse(details)
        if (loginClassification !== null) {
          const wasLoggedIn = applicationStore.getState().isLoggedIn
          if (wasLoggedIn !== loginClassification) {
            logger.info('spotify', 'Spotify login state changed', {
              from: wasLoggedIn,
              to: loginClassification
            })
          }
          if (loginClassification === false) {
            spotifySession.endCredentialRefresh()
          }
          if (loginClassification === false && wasLoggedIn === true) {
            resetPlaybackState()
          } else if (wasLoggedIn !== loginClassification) {
            applicationStore.setState({ isLoggedIn: loginClassification })
          }
        } else if (
          details.resourceType === 'mainFrame' &&
          details.statusCode >= 400 &&
          isSpotifyPlayerOrigin(details.url)
        ) {
          spotifySession.endCredentialRefresh()
          spotifyWatchdog.onMainFrameHttpError(details.statusCode, details.url)
        }
      }
      callback({ cancel: false, responseHeaders: details.responseHeaders })
    })

    const handleSystemSuspend = () => spotifyWatchdog.onSuspend()
    const handleSystemResume = () => spotifyWatchdog.onResume()
    const handleScreenLock = () => spotifyWatchdog.onLockScreen()
    const handleScreenUnlock = () => spotifyWatchdog.onUnlockScreen()

    powerMonitor.on('suspend', handleSystemSuspend)
    powerMonitor.on('resume', handleSystemResume)
    powerMonitor.on('lock-screen', handleScreenLock)
    powerMonitor.on('unlock-screen', handleScreenUnlock)
    spotifyWatchdog.start()

    void safeLoadSpotifyLogin()

    spotifyWindow.webContents.on('did-start-navigation', (_event, url, isInPlace, isMainFrame) => {
      if (!spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      spotifyWatchdog.onDidStartNavigation(isSpotifyPlayerOrigin(url), isMainFrame, isInPlace)
    })

    spotifyWindow.webContents.on(
      'did-fail-load',
      (_event, errorCode, _errorDescription, validatedURL, isMainFrame) => {
        if (isMainFrame && errorCode !== -3) {
          spotifySession.endCredentialRefresh()
        }
        spotifyWatchdog.onDidFailLoad(errorCode, isMainFrame, validatedURL)
      }
    )

    spotifyWindow.webContents.on('did-finish-load', () => {
      if (!spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      spotifyWatchdog.onDidFinishLoad(
        isAllowedSpotifyNavigationUrl(spotifyWindow.webContents.getURL()),
        true
      )
    })

    spotifyWindow.on('unresponsive', () => {
      if (isQuitting || isLoggingOut || !spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      spotifyWatchdog.onUnresponsive()
    })

    spotifyWindow.on('responsive', () => {
      if (isQuitting || !spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      spotifyWatchdog.onResponsive()
    })

    spotifyWindow.webContents.on('render-process-gone', (_event, details) => {
      logger.error('spotify', 'Spotify renderer process exited unexpectedly', details)
      spotifySession.endCredentialRefresh()
      spotifyWatchdog.onRenderProcessGone()
      if (isQuitting || isLoggingOut || !spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      if (applicationStore.getState().isLoggedIn === true) {
        pausePlaybackOnCrash()
      }
      spotifyCrashRecovery.schedule()
    })

    spotifyWindow.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault()
        spotifyWindow.hide()
      }
    })

    spotifyWindow.on('show', () => {
      if (is.dev && !spotifyWindow.webContents.isDevToolsOpened()) {
        spotifyWindow.webContents.openDevTools({ mode: 'detach' })
      }
    })

    spotifyWindow.on('hide', () => {
      if (is.dev && spotifyWindow.webContents.isDevToolsOpened()) {
        spotifyWindow.webContents.closeDevTools()
      }
    })

    const showAndFocusSpotifyWindow = () => {
      if (isQuitting || !spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      if (spotifyWindow.isMinimized()) {
        spotifyWindow.restore()
      }
      spotifyWindow.show()
      spotifyWindow.moveTop()
      spotifyWindow.focus()
    }

    const syncSpotifyWindowVisibility = ({
      isLoggedIn,
      dev_showSpotifyPlayer
    }: {
      isLoggedIn: boolean | null
      dev_showSpotifyPlayer?: boolean
    }) => {
      if (isQuitting || isLoggingOut || !spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      const shouldShow = (is.dev && Boolean(dev_showSpotifyPlayer)) || isLoggedIn === false
      const shouldHide = !shouldShow

      if (shouldShow && !spotifyWindow.isVisible()) {
        showAndFocusSpotifyWindow()
      } else if (shouldHide && spotifyWindow.isVisible()) {
        spotifyWindow.hide()
      }
    }

    applicationStore.subscribe(
      (state) => ({
        isLoggedIn: state.isLoggedIn,
        dev_showSpotifyPlayer: state.userSettings.dev_showSpotifyPlayer
      }),
      syncSpotifyWindowVisibility,
      { equalityFn: shallow }
    )

    applicationStore.subscribe(
      (state) => state.userSettings.runOnStartup,
      (runOnStartup) => syncLoginItemSettings(runOnStartup)
    )

    applicationStore.subscribe(
      (state) => resolveSettingsWindowMode(state.userSettings.dev_windowedMode),
      (nextMode) => recreateSettingsWindow(nextMode)
    )

    applicationStore.subscribe(remoteStateSlice, (slice) => sendStateToRenderer(slice), {
      equalityFn: shallow
    })

    ipcMain.on('set-user-settings', (event, rawPatch: unknown) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      const patch = sanitizeUserSettingsPatch(rawPatch)
      if (Object.keys(patch).length === 0) {
        return
      }
      applicationStore.setState(
        produce<ApplicationState>((state) => {
          state.userSettings = {
            ...state.userSettings,
            ...patch
          }
        })
      )
    })

    ipcMain.on('get-state', (event) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      sendStateToRenderer(remoteStateSlice(applicationStore.getState()), true)
    })

    ipcMain.on('get-update', (event) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      if (isSelfUpdateReady()) {
        // Downloaded Windows update staged — relaunch into the installer.
        quitAndInstallUpdate()
        return
      }
      const url = resolveSafeExternalReleaseUrl(applicationStore.getState().updateReleaseUrl)
      void shell.openExternal(url)
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.blur()
      }
    })

    ipcMain.on('quit', (event) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      quitApplication()
    })

    ipcMain.on('logout', async (event) => {
      if (!isFromSettingsWindow(event) || isLoggingOut) {
        return
      }
      isLoggingOut = true
      trackedAuthRequests.clear()
      spotifySession.reset({ wipeToken: true })
      extendedMetadataFetcher.resetSession({ wipeToken: true })
      spotifyCrashRecovery.clear()
      spotifyWatchdog.onLogoutStart()
      let didResetSessionForLogin = false
      try {
        if (spotifyWindow && !spotifyWindow.isDestroyed()) {
          // Tear down open.spotify.com before clearing storage so live Dealer WS / in-flight
          // fetches cannot emit post-logout IPCs.
          try {
            await spotifyWindow.loadURL('about:blank')
          } catch {
            // Best-effort teardown.
          }
          if (!spotifyWindow.isDestroyed()) {
            try {
              await spotifyWindow.webContents.session.clearStorageData()
            } catch (error) {
              logger.warn('spotify', 'Failed to clear Spotify storage data during logout', error)
            }
          }
          if (!spotifyWindow.isDestroyed()) {
            try {
              await spotifyWindow.webContents.session.clearCache()
            } catch (error) {
              logger.warn('spotify', 'Failed to clear Spotify cache during logout', error)
            }
          }
          if (!spotifyWindow.isDestroyed()) {
            try {
              await spotifyWindow.webContents.session.clearAuthCache()
            } catch (error) {
              logger.warn('spotify', 'Failed to clear Spotify auth cache during logout', error)
            }
          }
        }
        resetPlaybackState()
        spotifyWatchdog.onLogoutEnd()
        didResetSessionForLogin = true
        if (spotifyWindow && !spotifyWindow.isDestroyed()) {
          await safeLoadSpotifyLogin()
        }
      } catch (error) {
        logger.warn('spotify', 'Failed during logout', error)
      } finally {
        isLoggingOut = false
        if (!didResetSessionForLogin) {
          spotifyWatchdog.onLogoutEnd()
        }
      }
      if (!isQuitting && applicationStore.getState().isLoggedIn !== true) {
        showAndFocusSpotifyWindow()
      }
      if (!isQuitting && settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.blur()
      }
    })

    ipcMain.on('login', async (event) => {
      if (!isFromSettingsWindow(event) || isLoggingOut) {
        return
      }
      if (!spotifyWindow || spotifyWindow.isDestroyed()) {
        return
      }
      await safeLoadSpotifyLogin()
      if (!isQuitting && applicationStore.getState().isLoggedIn !== true) {
        showAndFocusSpotifyWindow()
      }
    })

    ipcMain.on('spotify-logged-in', (event) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      applicationStore.setState({
        isLoggedIn: true
      })
    })

    ipcMain.on('spotify-session-token', (event, payload) => {
      if (
        !isFromSpotifyWindow(event) ||
        applicationStore.getState().isLoggedIn === false ||
        !payload ||
        typeof payload !== 'object'
      ) {
        return
      }
      const rec = payload as {
        accessToken?: unknown
        expiresAtMs?: unknown
        serverDateMs?: unknown
      }
      if (
        typeof rec.accessToken !== 'string' ||
        rec.accessToken.length < 10 ||
        rec.accessToken.length > 4096 ||
        /[\s\r\n\0]/.test(rec.accessToken)
      ) {
        return
      }
      const expiresAtMs =
        typeof rec.expiresAtMs === 'number' && Number.isFinite(rec.expiresAtMs)
          ? rec.expiresAtMs
          : null
      const serverDateMs =
        typeof rec.serverDateMs === 'number' && Number.isFinite(rec.serverDateMs)
          ? rec.serverDateMs
          : null
      spotifySession.setAccessToken(rec.accessToken, {
        expiresAtMs,
        serverDateMs,
        source: 'api-token'
      })
    })

    ipcMain.on('spotify-client-token', (event, payload) => {
      if (
        !isFromSpotifyWindow(event) ||
        applicationStore.getState().isLoggedIn === false ||
        !payload ||
        typeof payload !== 'object'
      ) {
        return
      }
      const rec = payload as {
        contentType?: unknown
        body?: unknown
        receivedAtMs?: unknown
      }
      const bodyBytes =
        rec.body instanceof Uint8Array
          ? rec.body
          : rec.body instanceof ArrayBuffer
            ? new Uint8Array(rec.body)
            : null
      if (!bodyBytes || bodyBytes.byteLength === 0 || bodyBytes.byteLength > 64 * 1024) {
        return
      }
      const contentType = typeof rec.contentType === 'string' ? rec.contentType : ''
      const decoded = decodeClientTokenResponse(contentType, bodyBytes)
      if (!decoded) {
        return
      }
      const mainNow = Date.now()
      const receivedAtMs =
        typeof rec.receivedAtMs === 'number' &&
        Number.isFinite(rec.receivedAtMs) &&
        Math.abs(rec.receivedAtMs - mainNow) <= 60_000
          ? rec.receivedAtMs
          : mainNow
      const expiresAtMs =
        decoded.expiresAfterSeconds !== null
          ? receivedAtMs + decoded.expiresAfterSeconds * 1_000
          : null
      spotifySession.setClientToken(decoded.token, {
        expiresAtMs,
        source: 'clienttoken'
      })
    })

    ipcMain.on('spotify-dealer-token', (event, rawToken) => {
      if (
        !isFromSpotifyWindow(event) ||
        applicationStore.getState().isLoggedIn === false ||
        typeof rawToken !== 'string' ||
        rawToken.length < 10 ||
        rawToken.length > 4096 ||
        /[\s\r\n\0]/.test(rawToken)
      ) {
        return
      }
      spotifySession.setAccessToken(rawToken, { source: 'dealer-ws' })
    })

    ipcMain.on('spotify-track-data', (event, tracks) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      handleSpotifyTrackDataV1(tracks)
    })

    ipcMain.on('spotify-track-data-v2', (event, tracks) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      handleSpotifyTrackDataV2(tracks)
    })

    ipcMain.on('spotify-episode-data-v2', (event, episodes) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      handleSpotifyEpisodeDataV2(episodes)
    })

    ipcMain.on('spotify-canvas-data', (event, canvas) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      handleSpotifyCanvasData(canvas)
    })

    ipcMain.on('spotify-extended-metadata', (event, rawBytes) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      if (rawBytes instanceof Uint8Array) {
        extendedMetadataFetcher.handlePassiveExtendedMetadata(rawBytes)
      } else if (rawBytes instanceof ArrayBuffer) {
        extendedMetadataFetcher.handlePassiveExtendedMetadata(new Uint8Array(rawBytes))
      }
    })

    ipcMain.on('spotify-lyrics-data', (event, payload) => {
      if (!isFromSpotifyWindow(event) || !payload || typeof payload !== 'object') {
        return
      }
      extendedMetadataFetcher.handlePassiveLyricsData(
        payload as { trackUri?: unknown; status?: unknown; payload?: unknown }
      )
    })

    ipcMain.on('spotify-dealer-status', (event, payload) => {
      if (!isFromSpotifyWindow(event) || !payload || typeof payload !== 'object') {
        return
      }
      const status = payload as {
        event?: unknown
        openCount?: unknown
        code?: unknown
        wasClean?: unknown
      }
      const openCount =
        typeof status.openCount === 'number' &&
        Number.isFinite(status.openCount) &&
        status.openCount >= 0
          ? Math.floor(status.openCount)
          : 0
      if (status.event === 'open') {
        spotifyWatchdog.onDealerOpen(openCount)
      } else if (status.event === 'activity') {
        spotifyWatchdog.onDealerActivity(openCount)
      } else if (status.event === 'close') {
        const code =
          typeof status.code === 'number' && Number.isFinite(status.code)
            ? Math.floor(status.code)
            : undefined
        const wasClean = typeof status.wasClean === 'boolean' ? status.wasClean : undefined
        spotifyWatchdog.onDealerClose(openCount, { code, wasClean })
      }
    })

    ipcMain.on('spotify-connect-state-error', (event, payload) => {
      if (!isFromSpotifyWindow(event) || !payload || typeof payload !== 'object') {
        return
      }
      const rec = payload as { status?: unknown; method?: unknown }
      const status =
        typeof rec.status === 'number' && Number.isFinite(rec.status) && rec.status >= 0
          ? Math.floor(rec.status)
          : 0
      const method =
        typeof rec.method === 'string' && rec.method.length <= 16 ? rec.method : undefined
      spotifyWatchdog.onConnectStateError(status, method)
    })

    ipcMain.on('spotify-connect-state-unexpected', (event, payload) => {
      if (!isFromSpotifyWindow(event) || !payload || typeof payload !== 'object') {
        return
      }
      const rec = payload as { status?: unknown; method?: unknown }
      const status =
        typeof rec.status === 'number' && Number.isFinite(rec.status) && rec.status >= 0
          ? Math.floor(rec.status)
          : 200
      const method =
        typeof rec.method === 'string' && rec.method.length <= 16 ? rec.method : undefined
      spotifyWatchdog.onConnectStateUnexpected(status, method)
    })

    ipcMain.on('spotify-network-online', (event) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      spotifyWatchdog.onNetworkOnline()
    })

    ipcMain.on('spotify-player-state', (event, player_state, cluster, source) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      const resolvedSource = source === 'http' ? 'http' : 'ws'
      handleSpotifyPlayerState(player_state, cluster, resolvedSource)
      spotifyWatchdog.onConnectStateReceived(resolvedSource)
    })

    ipcMain.on('spotify-cluster-data', (event, cluster, source) => {
      if (!isFromSpotifyWindow(event)) {
        return
      }
      const resolvedSource = source === 'http' ? 'http' : 'ws'
      handleSpotifyClusterData(cluster, resolvedSource)
      spotifyWatchdog.onConnectStateReceived(resolvedSource)
    })

    ipcMain.on('set-system-clock-offset', (event, drift) => {
      if (!isFromSpotifyWindow(event) || !isValidSystemClockOffset(drift)) {
        return
      }
      applicationStore.setState({
        systemClockOffset: drift
      })
    })

    ipcMain.on('open-output-directory', (event) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      openOutputDirectory()
    })

    ipcMain.on('open-api-playground', (event) => {
      if (!isFromSettingsWindow(event) || isQuitting) {
        return
      }
      const state = applicationStore.getState()
      if (!state.userSettings.enableWebWidget || state.webWidgetPortError) {
        return
      }
      const activePort = getActiveWebWidgetPort() ?? state.userSettings.webWidgetPort
      const playgroundUrl = getSafeDevRendererOrigin()
        ? buildDevDebugWidgetUrl(process.env['ELECTRON_RENDERER_URL'], activePort)
        : buildLocalApiPlaygroundUrl(activePort)
      if (!playgroundUrl) {
        return
      }
      void shell.openExternal(playgroundUrl).catch((error) => {
        logger.warn('web-widget', 'Failed to open API playground URL', error)
      })
    })

    ipcMain.on('clear-history', async (event) => {
      if (!isFromSettingsWindow(event) || isModalDialogOpen) {
        return
      }
      isModalDialogOpen = true
      const hadSettingsWindow = Boolean(settingsWindow && !settingsWindow.isDestroyed())
      try {
        if (hadSettingsWindow && settingsWindowMode === 'popover') {
          settingsWindow.setAlwaysOnTop(false)
        }
        const historyEnabled = applicationStore.getState().userSettings.enableHistory
        const detail = historyEnabled
          ? 'This will permanently erase all saved playback history in Spotilocal_History.{json,txt,csv} and clear session recent tracks. This cannot be undone.'
          : 'This will permanently delete Spotilocal_History.{json,txt,csv} from disk and clear session recent tracks. This cannot be undone.'
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          title: 'Delete All History',
          message: 'Delete all track history?',
          detail,
          buttons: ['Cancel', 'Delete All History'],
          defaultId: 0,
          cancelId: 0
        })
        if (!isQuitting && response === 1) {
          await clearHistory()
        }
      } catch (error) {
        logger.warn('history', 'Failed to confirm or clear history', error)
      } finally {
        isModalDialogOpen = false
        if (!isQuitting && settingsWindow && !settingsWindow.isDestroyed()) {
          if (settingsWindowMode === 'popover') {
            settingsWindow.setAlwaysOnTop(true)
          }
          if (settingsWindow.isVisible()) {
            settingsWindow.focus()
          }
        }
      }
    })

    ipcMain.on('hide-settings', (event) => {
      if (!isFromSettingsWindow(event) || is.dev || settingsWindowMode !== 'popover') {
        return
      }
      settingsWindow.hide()
    })

    ipcMain.on('resize-settings', (event, width: number, height: number) => {
      if (!isFromSettingsWindow(event)) {
        return
      }
      const requestedW = Math.max(200, Math.min(1200, Math.round(Number(width) || 0)))
      const h = Math.max(100, Math.min(2000, Math.round(Number(height) || 0)))
      const w =
        settingsWindowMode === 'windowed' && settingsWindow && !settingsWindow.isDestroyed()
          ? Math.max(280, Math.min(420, settingsWindow.getContentSize()[0] || requestedW))
          : requestedW
      desiredSettingsSize = { width: w, height: h }
      applyClampedSettingsSize(w, h)
      if (settingsWindowMode === 'popover' && settingsWindow.isVisible()) {
        void positionWindowToTray(settingsWindow)
      }
    })

    app.on('window-all-closed', () => {
      if (!isRecreatingSettingsWindow) {
        app.quit()
      }
    })

    app.on('before-quit', (event) => {
      isQuitting = true
      spotifyCrashRecovery.clear()
      settingsCrashRecovery.clear()
      spotifyWatchdog.stop()
      trackedAuthRequests.clear()
      spotifySession.reset({ wipeToken: true })
      extendedMetadataFetcher.resetSession({ wipeToken: true })
      powerMonitor.off('suspend', handleSystemSuspend)
      powerMonitor.off('resume', handleSystemResume)
      powerMonitor.off('lock-screen', handleScreenLock)
      powerMonitor.off('unlock-screen', handleScreenUnlock)
      if (tray && !tray.isDestroyed()) {
        tray.destroy()
      }
      if (!hasFinishedQuitFlush) {
        event.preventDefault()
        if (!quitFlushPromise) {
          settingsDiskStore.flush?.()
          let flushTimeout: ReturnType<typeof setTimeout> | undefined
          const flushPromise = Promise.allSettled([
            flushPendingHistoryWrite(),
            flushAtomicWrites(),
            closeWebWidget()
          ])
          const timeoutPromise = new Promise<void>((resolve) => {
            flushTimeout = setTimeout(resolve, 1_500)
            flushTimeout.unref?.()
          })
          quitFlushPromise = Promise.race([flushPromise, timeoutPromise])
            .then(() => undefined)
            .finally(() => {
              if (flushTimeout !== undefined) {
                clearTimeout(flushTimeout)
              }
              hasFinishedQuitFlush = true
              app.quit()
            })
        }
      }
    })
  })
}
