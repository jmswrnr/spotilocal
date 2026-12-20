import { app, autoUpdater as electronAutoUpdater } from 'electron'
import electronUpdater, { type AppUpdater } from 'electron-updater'
import { gt, gte, lt, prerelease, valid } from 'semver'
import type { ApplicationState } from '@shared/types/state'
import { applicationStore } from './state'
import {
  checkForGithubUpdate,
  checkHasStableRelease,
  MIN_COMPATIBLE_STABLE_VERSION
} from './update-check'
import { logger } from './logger'

// Full in-app self-update is only wired for the packaged Windows NSIS build:
// the portable build cannot replace itself in place, and the macOS build is not
// yet code-signed (Squirrel.Mac refuses unsigned updates). Everything else falls
// back to a notification that opens the releases page (see update-check.ts).
const canSelfUpdate = (): boolean =>
  Boolean(app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_DIR)

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const isPrereleaseBuild = (): boolean => Boolean(prerelease(__VERSION__))

const parseValidVersion = (raw: unknown): string | null =>
  typeof raw === 'string' ? valid(raw.replace(/^v/, '')) : null

type ChannelState = Pick<ApplicationState, 'hasStableRelease' | 'userSettings'>

const shouldAllowPrerelease = (state: ChannelState = applicationStore.getState()): boolean => {
  const pref = state.userSettings.receiveBetaUpdates
  if (isPrereleaseBuild()) {
    // Beta builds stay on beta until a stable release exists; once one does, an explicit `false` opts out.
    if (!state.hasStableRelease) {
      return true
    }
    return pref !== false
  }
  return pref === true
}

const shouldAllowDowngrade = (state: ChannelState = applicationStore.getState()): boolean =>
  isPrereleaseBuild() && state.hasStableRelease && !shouldAllowPrerelease(state)

const isVersionAllowedForChannel = (version: string | null): boolean => {
  if (!version) {
    return false
  }
  const current = parseValidVersion(__VERSION__)
  if (current) {
    const isUpgrade = gt(version, current)
    const isAllowedDowngrade = shouldAllowDowngrade() && lt(version, current)
    if (!isUpgrade && !isAllowedDowngrade) {
      return false
    }
  }
  const pre = prerelease(version)
  if (!pre) {
    return gte(version, MIN_COMPATIBLE_STABLE_VERSION)
  }
  return shouldAllowPrerelease() && String(pre[0]) === 'beta'
}

// Lazy getter avoids instantiating MacUpdater/AppUpdater on non-self-updating platforms.
const getAutoUpdater = (): AppUpdater => electronUpdater.autoUpdater

let onBeforeQuitForUpdateCallback: (() => void) | undefined
let isInitialized = false
let notifyCheckSeq = 0
let stableCheckSeq = 0
let stagedVersion: string | null = null
let availableVersion: string | null = null
let downloadingVersion: string | null = null
let isSelfCheckInFlight = false
let recheckRequested = false
let isDownloading = false
let downloadSeq = 0
let activeDownloadSeq = 0
let activeDownloadToken: { cancel: () => void } | null = null
let pendingDownloadSettlement: Promise<void> | null = null
let isQuitAndInstallTriggered = false

const runNotifyOnlyUpdateCheck = () => {
  const seq = ++notifyCheckSeq
  checkForGithubUpdate({
    allowPrerelease: shouldAllowPrerelease(),
    allowDowngrade: shouldAllowDowngrade()
  })
    .then((result) => {
      if (seq !== notifyCheckSeq || !result.ok) {
        return
      }
      availableVersion = result.isUpdateAvailable ? parseValidVersion(result.latestVersion) : null
      const patch: Partial<ApplicationState> = {
        isUpdateAvailable: result.isUpdateAvailable,
        updateReleaseUrl: result.releaseUrl
      }
      if (isPrereleaseBuild() && result.hasStableRelease !== null) {
        patch.hasStableRelease = result.hasStableRelease
      }
      applicationStore.setState(patch)
    })
    .catch((error) => {
      logger.error('auto-update', 'github update check failed', error)
    })
}

const refreshHasStableRelease = () => {
  if (!isPrereleaseBuild()) {
    return
  }
  const seq = ++stableCheckSeq
  checkHasStableRelease()
    .then((hasStable) => {
      if (seq !== stableCheckSeq || hasStable === null) {
        return
      }
      applicationStore.setState({ hasStableRelease: hasStable })
    })
    .catch((error) => {
      logger.error('auto-update', 'stable release check failed', error)
    })
}

const syncUpdaterChannel = (autoUpdater: AppUpdater) => {
  const allowPre = shouldAllowPrerelease()
  const allowDown = shouldAllowDowngrade()
  autoUpdater.allowPrerelease = allowPre
  // Explicit channel ensures GitHubProvider filters out alpha/custom/non-semver tags even for
  // stable users who opt into beta. `allowDowngrade = ...` MUST follow `channel = ...`
  // because AppUpdater's channel setter resets allowDowngrade to true.
  autoUpdater.channel = allowPre ? 'beta' : 'latest'
  autoUpdater.allowDowngrade = allowDown
}

const cancelActiveDownload = () => {
  activeDownloadSeq = 0
  if (activeDownloadToken) {
    try {
      activeDownloadToken.cancel()
    } catch {
      // Ignore cancellation errors if download already settled.
    }
    activeDownloadToken = null
  }
  downloadingVersion = null
  isDownloading = false
}

const startExplicitDownload = (
  autoUpdater: AppUpdater,
  version: string,
  cancellationToken?: { cancel: () => void }
) => {
  if (isDownloading || stagedVersion === version || !isVersionAllowedForChannel(version)) {
    return
  }
  if (typeof autoUpdater.downloadUpdate !== 'function') {
    return
  }
  const seq = ++downloadSeq
  activeDownloadSeq = seq
  const token = cancellationToken ?? null
  activeDownloadToken = token
  downloadingVersion = version
  isDownloading = true

  const clearIfActive = () => {
    if (activeDownloadSeq === seq) {
      activeDownloadSeq = 0
      activeDownloadToken = null
      downloadingVersion = null
      isDownloading = false
    }
  }

  const beginDownload = () => {
    if (
      activeDownloadSeq !== seq ||
      stagedVersion === version ||
      !isVersionAllowedForChannel(version)
    ) {
      clearIfActive()
      return
    }
    let downloadPromise: Promise<string[]> | undefined
    try {
      downloadPromise = autoUpdater.downloadUpdate(
        cancellationToken as Parameters<AppUpdater['downloadUpdate']>[0]
      )
    } catch (error) {
      logger.error('auto-update', 'download failed', error)
      clearIfActive()
      return
    }
    if (!downloadPromise) {
      clearIfActive()
      return
    }
    const settled = downloadPromise
      .catch((error) => {
        logger.error('auto-update', 'download failed', error)
        if (activeDownloadSeq === seq && stagedVersion !== version) {
          stagedVersion = null
          autoUpdater.autoInstallOnAppQuit = false
          applicationStore.setState({ isUpdateDownloaded: false })
        }
      })
      .then(() => undefined)
      .finally(() => {
        if (pendingDownloadSettlement === settled) {
          pendingDownloadSettlement = null
        }
        clearIfActive()
      })
    pendingDownloadSettlement = settled
  }

  if (pendingDownloadSettlement === null) {
    beginDownload()
    return
  }

  // Wait for any cancelled electron-updater downloadPromise to settle before starting a new
  // download, because AppUpdater.downloadUpdate returns the existing downloadPromise singleton
  // if called while cleanup is still running.
  void (async () => {
    while (pendingDownloadSettlement !== null) {
      await pendingDownloadSettlement
      if (activeDownloadSeq !== seq) {
        return
      }
    }
    beginDownload()
  })()
}

const triggerSelfUpdateCheck = (autoUpdater: AppUpdater) => {
  syncUpdaterChannel(autoUpdater)
  if (isSelfCheckInFlight) {
    recheckRequested = true
    return
  }
  isSelfCheckInFlight = true
  recheckRequested = false
  autoUpdater
    .checkForUpdates()
    .then((result) => {
      if (result?.downloadPromise) {
        void result.downloadPromise.catch((error) => {
          logger.error('auto-update', 'download failed', error)
        })
        return
      }
      const version = parseValidVersion(result?.updateInfo?.version)
      if (result?.isUpdateAvailable === true && version && isVersionAllowedForChannel(version)) {
        startExplicitDownload(autoUpdater, version, result?.cancellationToken)
      }
    })
    .catch((error) => {
      logger.error('auto-update', 'check failed', error)
    })
    .finally(() => {
      isSelfCheckInFlight = false
      if (recheckRequested) {
        recheckRequested = false
        triggerSelfUpdateCheck(autoUpdater)
      }
    })
}

const startSelfUpdater = () => {
  const autoUpdater = getAutoUpdater()
  autoUpdater.logger = {
    info: (message?: unknown) => logger.info('electron-updater', String(message ?? '')),
    warn: (message?: unknown) => logger.warn('electron-updater', String(message ?? '')),
    error: (message?: unknown) => logger.error('electron-updater', String(message ?? '')),
    debug: () => {}
  }
  // Download explicitly only after verifying the advertised version is allowed for the active channel.
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = false
  autoUpdater.disableWebInstaller = true
  syncUpdaterChannel(autoUpdater)

  autoUpdater.on('update-available', (info) => {
    const version = parseValidVersion(info?.version)
    if (!isVersionAllowedForChannel(version)) {
      if (
        (isDownloading &&
          downloadingVersion !== version &&
          isVersionAllowedForChannel(downloadingVersion)) ||
        (stagedVersion !== null &&
          stagedVersion !== version &&
          isVersionAllowedForChannel(stagedVersion))
      ) {
        return
      }
      availableVersion = null
      stagedVersion = null
      autoUpdater.autoInstallOnAppQuit = false
      applicationStore.setState({
        isUpdateAvailable: false,
        isUpdateDownloaded: false,
        updateReleaseUrl: null
      })
      return
    }
    availableVersion = version
    if (stagedVersion !== version) {
      stagedVersion = null
      autoUpdater.autoInstallOnAppQuit = false
    }
    applicationStore.setState({
      isUpdateAvailable: true,
      isUpdateDownloaded: stagedVersion !== null && stagedVersion === version,
      updateReleaseUrl: version
        ? `https://github.com/jmswrnr/spotilocal/releases/tag/v${version}`
        : null
    })
  })
  autoUpdater.on('update-not-available', () => {
    availableVersion = null
    stagedVersion = null
    autoUpdater.autoInstallOnAppQuit = false
    applicationStore.setState({
      isUpdateAvailable: false,
      isUpdateDownloaded: false,
      updateReleaseUrl: null
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    const version = parseValidVersion(info?.version)
    if (!isVersionAllowedForChannel(version)) {
      // Channel changed while this download was still in flight — disarm install-on-quit,
      // unless a newer allowed download is already in flight.
      if (
        isDownloading &&
        downloadingVersion !== version &&
        isVersionAllowedForChannel(downloadingVersion)
      ) {
        return
      }
      isDownloading = false
      downloadingVersion = null
      activeDownloadToken = null
      activeDownloadSeq = 0
      availableVersion = null
      stagedVersion = null
      autoUpdater.autoInstallOnAppQuit = false
      applicationStore.setState({
        isUpdateAvailable: false,
        isUpdateDownloaded: false,
        updateReleaseUrl: null
      })
      return
    }
    isDownloading = false
    downloadingVersion = null
    activeDownloadToken = null
    activeDownloadSeq = 0
    availableVersion = version
    stagedVersion = version
    autoUpdater.autoInstallOnAppQuit = true
    applicationStore.setState({
      isUpdateAvailable: true,
      isUpdateDownloaded: true
    })
  })
  electronAutoUpdater.on('before-quit-for-update', () => {
    onBeforeQuitForUpdateCallback?.()
  })
  autoUpdater.on('error', (error) => {
    // Download failure cleanup is owned by startExplicitDownload's sequence-guarded promise handlers
    // so neither periodic check errors nor delayed errors from a cancelled download disarm an active download.
    logger.error('auto-update', 'updater error', error)
  })

  triggerSelfUpdateCheck(autoUpdater)
  refreshHasStableRelease()
  const interval = setInterval(() => {
    triggerSelfUpdateCheck(autoUpdater)
    refreshHasStableRelease()
  }, UPDATE_CHECK_INTERVAL_MS)
  interval.unref?.()
}

export const initAutoUpdate = (options?: { onBeforeQuitForUpdate?: () => void }) => {
  if (isInitialized) {
    return
  }
  isInitialized = true
  onBeforeQuitForUpdateCallback = options?.onBeforeQuitForUpdate
  const selfUpdate = canSelfUpdate()
  if (selfUpdate) {
    startSelfUpdater()
  } else {
    runNotifyOnlyUpdateCheck()
    const interval = setInterval(runNotifyOnlyUpdateCheck, UPDATE_CHECK_INTERVAL_MS)
    interval.unref?.()
  }

  // Re-check immediately whenever the effective beta channel flips (either via user toggle
  // or when a beta build discovers a stable release is available while already opted out).
  applicationStore.subscribe(
    (state) => shouldAllowPrerelease(state),
    () => {
      const stagedDisallowed = stagedVersion !== null && !isVersionAllowedForChannel(stagedVersion)
      const availableDisallowed =
        availableVersion !== null && !isVersionAllowedForChannel(availableVersion)
      const downloadDisallowed = isDownloading && !isVersionAllowedForChannel(downloadingVersion)
      if (selfUpdate) {
        const autoUpdater = getAutoUpdater()
        if (stagedDisallowed || availableDisallowed || downloadDisallowed) {
          cancelActiveDownload()
          if (stagedDisallowed) {
            stagedVersion = null
            autoUpdater.autoInstallOnAppQuit = false
          }
          if (availableDisallowed || stagedDisallowed) {
            availableVersion = null
            applicationStore.setState({
              isUpdateAvailable: false,
              isUpdateDownloaded: false,
              updateReleaseUrl: null
            })
          }
        }
        triggerSelfUpdateCheck(autoUpdater)
      } else {
        if (availableDisallowed) {
          availableVersion = null
          applicationStore.setState({
            isUpdateAvailable: false,
            updateReleaseUrl: null
          })
        }
        runNotifyOnlyUpdateCheck()
      }
    }
  )
}

// True only when a downloaded update is staged and ready to install in place.
export const isSelfUpdateReady = (): boolean =>
  canSelfUpdate() && applicationStore.getState().isUpdateDownloaded === true

export const quitAndInstallUpdate = () => {
  if (!canSelfUpdate() || isQuitAndInstallTriggered) {
    return
  }
  isQuitAndInstallTriggered = true
  // Ensure close-prevention & beforeunload guards don't block electron-updater from quitting.
  onBeforeQuitForUpdateCallback?.()
  try {
    // isSilent=false shows installer UI, isForceRunAfter=true relaunches after install.
    getAutoUpdater().quitAndInstall(false, true)
  } catch (error) {
    isQuitAndInstallTriggered = false
    throw error
  }
}
