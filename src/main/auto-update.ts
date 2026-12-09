import { app, autoUpdater as electronAutoUpdater } from 'electron'
import electronUpdater, { type AppUpdater } from 'electron-updater'
import { prerelease, valid } from 'semver'
import { applicationStore } from './state'
import { checkForGithubUpdate } from './update-check'
import { logger } from './logger'

// Full in-app self-update is only wired for the packaged Windows NSIS build:
// the portable build cannot replace itself in place, and the macOS build is not
// yet code-signed (Squirrel.Mac refuses unsigned updates). Everything else falls
// back to a notification that opens the releases page (see update-check.ts).
const canSelfUpdate = (): boolean =>
  Boolean(app.isPackaged && process.platform === 'win32' && !process.env.PORTABLE_EXECUTABLE_DIR)

const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const isPrereleaseBuild = (): boolean => Boolean(prerelease(__VERSION__))

const shouldAllowPrerelease = (): boolean =>
  isPrereleaseBuild() || Boolean(applicationStore.getState().userSettings.receiveBetaUpdates)

const isVersionAllowedForChannel = (version: string | null): boolean => {
  if (!version) {
    return false
  }
  const pre = prerelease(version)
  if (!pre) {
    return true
  }
  return shouldAllowPrerelease() && String(pre[0]) === 'beta'
}

// Lazy getter avoids instantiating MacUpdater/AppUpdater on non-self-updating platforms.
const getAutoUpdater = (): AppUpdater => electronUpdater.autoUpdater

let onBeforeQuitForUpdateCallback: (() => void) | undefined
let isInitialized = false
let notifyCheckSeq = 0
let stagedVersion: string | null = null
let availableVersion: string | null = null
let isSelfCheckInFlight = false
let recheckRequested = false
let isDownloading = false
let activeDownloadToken: { cancel: () => void } | null = null

const parseValidVersion = (raw: unknown): string | null =>
  typeof raw === 'string' ? valid(raw.replace(/^v/, '')) : null

const runNotifyOnlyUpdateCheck = () => {
  const seq = ++notifyCheckSeq
  checkForGithubUpdate({ allowPrerelease: shouldAllowPrerelease() })
    .then((result) => {
      if (seq !== notifyCheckSeq || !result.ok) {
        return
      }
      availableVersion = result.isUpdateAvailable ? parseValidVersion(result.latestVersion) : null
      applicationStore.setState({
        isUpdateAvailable: result.isUpdateAvailable,
        updateReleaseUrl: result.releaseUrl
      })
    })
    .catch((error) => {
      logger.error('auto-update', 'github update check failed', error)
    })
}

const syncUpdaterChannel = (autoUpdater: AppUpdater) => {
  const allowPre = shouldAllowPrerelease()
  autoUpdater.allowPrerelease = allowPre
  // Explicit channel ensures GitHubProvider filters out alpha/custom/non-semver tags even for
  // stable users who opt into beta. `allowDowngrade = false` MUST follow `channel = ...`
  // because AppUpdater's channel setter resets allowDowngrade to true.
  autoUpdater.channel = allowPre ? 'beta' : 'latest'
  autoUpdater.allowDowngrade = false
}

const cancelActiveDownload = () => {
  if (activeDownloadToken) {
    try {
      activeDownloadToken.cancel()
    } catch {
      // Ignore cancellation errors if download already settled.
    }
    activeDownloadToken = null
  }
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
  const downloadPromise =
    typeof autoUpdater.downloadUpdate === 'function'
      ? autoUpdater.downloadUpdate(cancellationToken as Parameters<AppUpdater['downloadUpdate']>[0])
      : undefined
  if (!downloadPromise) {
    return
  }
  const token = cancellationToken ?? null
  activeDownloadToken = token
  isDownloading = true
  downloadPromise
    .catch((error) => {
      logger.error('auto-update', 'download failed', error)
      if (activeDownloadToken === token && stagedVersion !== version) {
        stagedVersion = null
        autoUpdater.autoInstallOnAppQuit = false
        applicationStore.setState({ isUpdateDownloaded: false })
      }
    })
    .finally(() => {
      if (activeDownloadToken === token) {
        activeDownloadToken = null
        isDownloading = false
      }
    })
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
    isDownloading = false
    activeDownloadToken = null
    const version = parseValidVersion(info?.version)
    if (!isVersionAllowedForChannel(version)) {
      // User opted out of Beta while this beta download was still in flight — disarm install-on-quit.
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
    // Only disarm staged download state if a download itself errored (pending/ was cleared).
    // A transient offline error during a subsequent periodic check must NOT disarm an already-staged update.
    if (isDownloading) {
      isDownloading = false
      activeDownloadToken = null
      stagedVersion = null
      autoUpdater.autoInstallOnAppQuit = false
      applicationStore.setState({ isUpdateDownloaded: false })
    }
    logger.error('auto-update', 'updater error', error)
  })

  triggerSelfUpdateCheck(autoUpdater)
  const interval = setInterval(() => triggerSelfUpdateCheck(autoUpdater), UPDATE_CHECK_INTERVAL_MS)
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

  // Re-check immediately whenever the user toggles "Receive beta updates" in Preferences.
  applicationStore.subscribe(
    (state) => state.userSettings.receiveBetaUpdates,
    () => {
      const stagedDisallowed = stagedVersion !== null && !isVersionAllowedForChannel(stagedVersion)
      const availableDisallowed =
        availableVersion !== null && !isVersionAllowedForChannel(availableVersion)
      if (selfUpdate) {
        const autoUpdater = getAutoUpdater()
        if (
          stagedDisallowed ||
          availableDisallowed ||
          (isDownloading && !shouldAllowPrerelease())
        ) {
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
  if (!canSelfUpdate()) {
    return
  }
  // Ensure close-prevention & beforeunload guards don't block electron-updater from quitting.
  onBeforeQuitForUpdateCallback?.()
  // isSilent=false shows installer UI, isForceRunAfter=true relaunches after install.
  getAutoUpdater().quitAndInstall(false, true)
}
