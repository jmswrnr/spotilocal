import {
  ApplicationState,
  DEFAULT_PLAYBACK_RESTRICTIONS,
  RemoteApplicationState,
  SettingsWindowMode,
  SPOTILOCAL_SCHEMA_VERSION,
  UserExposedState
} from '@shared/types/state'
import { app } from 'electron'
import fs from 'node:fs'
import { prerelease } from 'semver'
import { create } from 'zustand'
import { subscribeWithSelector } from 'zustand/middleware'
import { settingsDiskStore } from './disk-storage'
import { shallow } from 'zustand/shallow'
import {
  DEFAULT_USER_SETTINGS,
  historyCsvOutput,
  historyJsonOutput,
  historyTxtOutput
} from './constants'
import { loadHistoryJson } from './spotify/loaders/history'
import { is } from '@electron-toolkit/utils'
import { sanitizeUserSettingsPatch } from './settings-sanitize'
import { logger } from './logger'

export const userStateSlice = (state: RemoteApplicationState): UserExposedState => ({
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isPlaying: state.isPlaying,
  isTransitionPreview: state.isTransitionPreview,
  shuffleMode: state.shuffleMode,
  repeatMode: state.repeatMode,
  positionMs: state.positionMs,
  durationMs: state.durationMs,
  playbackSpeed: state.playbackSpeed,
  lastUpdatedAt: state.lastUpdatedAt,
  context: state.context,
  device: state.device,
  restrictions: state.restrictions,
  current: state.current,
  transition: state.transition,
  queue: state.queue,
  previous: state.previous
})

export const resolveSettingsWindowMode = (devWindowedMode?: boolean): SettingsWindowMode =>
  process.platform === 'linux' || (is.dev && Boolean(devWindowedMode)) ? 'windowed' : 'popover'

export const remoteStateSlice = (state: ApplicationState): RemoteApplicationState => ({
  isDevMode: state.isDevMode,
  settingsWindowMode: resolveSettingsWindowMode(state.userSettings.dev_windowedMode),
  isUpdateAvailable: state.isUpdateAvailable,
  updateReleaseUrl: state.updateReleaseUrl,
  isUpdateDownloaded: state.isUpdateDownloaded,
  hasStableRelease: state.hasStableRelease,
  isLoggedIn: state.isLoggedIn,
  canRunOnStartup: state.canRunOnStartup,
  hasHistoryFiles: state.hasHistoryFiles,
  userSettings: state.userSettings,
  webWidgetPortError: state.webWidgetPortError,
  ...userStateSlice(state)
})

const historyJson = loadHistoryJson()

const detectCanRunOnStartup = (): boolean => {
  try {
    return (
      Boolean(app?.isPackaged) &&
      (process.platform === 'win32' || process.platform === 'darwin') &&
      !process.env.PORTABLE_EXECUTABLE_DIR
    )
  } catch {
    return false
  }
}

export const detectHasHistoryFiles = (): boolean => {
  try {
    return (
      fs.existsSync(historyJsonOutput) ||
      fs.existsSync(historyTxtOutput) ||
      fs.existsSync(historyCsvOutput)
    )
  } catch {
    return false
  }
}

const isCurrentBuildPrerelease = (): boolean =>
  Boolean(typeof __VERSION__ === 'string' && prerelease(__VERSION__))

const loadPersistedUserSettings = () => {
  try {
    const loaded = {
      ...DEFAULT_USER_SETTINGS,
      ...sanitizeUserSettingsPatch(settingsDiskStore.store, {
        allowLegacyUnsetPort: true,
        allowDevSettings: is.dev
      })
    }
    // On a stable build, an explicit beta opt-out (`false`) is equivalent to default (`null`).
    // Clearing it prevents a future manual beta install from immediately offering a downgrade.
    if (!isCurrentBuildPrerelease() && loaded.receiveBetaUpdates === false) {
      loaded.receiveBetaUpdates = null
    }
    return loaded
  } catch (error) {
    logger.error('settings', 'Failed to read persisted settings; using defaults', error)
    return { ...DEFAULT_USER_SETTINGS }
  }
}

const initialUserSettings = loadPersistedUserSettings()

export const applicationStore = create<ApplicationState>()(
  subscribeWithSelector((_set) => ({
    schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
    isDevMode: is.dev,
    settingsWindowMode: resolveSettingsWindowMode(initialUserSettings.dev_windowedMode),
    isUpdateAvailable: null,
    updateReleaseUrl: null,
    isUpdateDownloaded: false,
    hasStableRelease: !isCurrentBuildPrerelease(),
    isLoggedIn: null,
    canRunOnStartup: detectCanRunOnStartup(),
    hasHistoryFiles: detectHasHistoryFiles(),
    isPlaying: false,
    isTransitionPreview: false,
    shuffleMode: 'off',
    repeatMode: 'off',
    positionMs: 0,
    durationMs: 0,
    playbackSpeed: 0,
    lastUpdatedAt: null,
    context: null,
    device: null,
    restrictions: DEFAULT_PLAYBACK_RESTRICTIONS,
    activeDeviceId: null,
    connectDevices: [],
    connectDeviceAliasMap: {},
    current: null,
    transition: null,
    queue: [],
    previous: [],
    rawIsTransitionPreview: false,
    rawIsPlaying: false,
    rawIsBuffering: false,
    rawPositionMs: 0,
    rawDurationMs: 0,
    rawPlaybackSpeed: 0,
    isStateHealthy: false,
    systemClockOffset: 0,
    userSettings: initialUserSettings,
    trackMap: historyJson?.trackMap || {},
    albumMap: historyJson?.albumMap || {},
    artistMap: historyJson?.artistMap || {},
    episodeMap: {},
    imageUriUrlMap: {},
    canvasMap: {},
    webWidgetPortError: false,
    playbackHistory: historyJson?.history || [],
    latestStoredPlaybackId: historyJson?.latestPlaybackId
  }))
)

applicationStore.subscribe(
  (state) => state.userSettings,
  (userSettings) => {
    try {
      settingsDiskStore.store = userSettings
    } catch (error) {
      logger.error('settings', 'Failed to persist user settings to disk', error)
    }
  },
  { equalityFn: shallow }
)
