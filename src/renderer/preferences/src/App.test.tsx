import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RemoteApplicationState } from '@shared/types/state'

const storeState = vi.hoisted(() => ({
  current: {} as Partial<RemoteApplicationState>
}))

vi.mock('./useReadApplicationState', () => ({
  useRemoteApplicationStore: (selector?: (s: Partial<RemoteApplicationState>) => unknown) =>
    selector ? selector(storeState.current) : storeState.current
}))

vi.mock('react-use-measure', () => ({
  default: () => [() => {}, { width: 268, height: 400 }]
}))

import { App } from './App'

const makeSettingsState = (
  overrides: Partial<RemoteApplicationState> = {}
): Partial<RemoteApplicationState> => ({
  isLoggedIn: true,
  isDevMode: false,
  settingsWindowMode: 'windowed',
  canRunOnStartup: true,
  isUpdateAvailable: false,
  isUpdateDownloaded: false,
  hasStableRelease: true,
  hasHistoryFiles: false,
  webWidgetPortError: false,
  current: null,
  userSettings: {
    saveSmallImage: false,
    saveMediumImage: true,
    saveLargeImage: false,
    saveTextFiles: true,
    textFormat: '{track} - {artist}',
    emptyFilesWhenPaused: true,
    enableHistory: false,
    enableWebWidget: true,
    webWidgetPort: 24872,
    allowExtraMetadata: false,
    allowPlaybackControl: false,
    allowSearch: false,
    runOnStartup: false,
    receiveBetaUpdates: null
  },
  ...overrides
})

describe('Preferences App', () => {
  beforeEach(() => {
    storeState.current = makeSettingsState()
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      if (
        typeof args[0] === 'string' &&
        args[0].includes('useLayoutEffect does nothing on the server')
      ) {
        return
      }
      console.warn(...args)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('omits "Up to date" when isUpdateAvailable is null and shows it only when explicitly false', () => {
    storeState.current = makeSettingsState({ isUpdateAvailable: null, isUpdateDownloaded: false })
    expect(renderToStaticMarkup(<App />)).not.toContain('Up to date')

    storeState.current = makeSettingsState({ isUpdateAvailable: false, isUpdateDownloaded: false })
    expect(renderToStaticMarkup(<App />)).toContain('Up to date')

    storeState.current = makeSettingsState({ isUpdateAvailable: true, isUpdateDownloaded: false })
    const availableHtml = renderToStaticMarkup(<App />)
    expect(availableHtml).toContain('Update available')
    expect(availableHtml).not.toContain('Up to date')

    storeState.current = makeSettingsState({ isUpdateAvailable: true, isUpdateDownloaded: true })
    const downloadedHtml = renderToStaticMarkup(<App />)
    expect(downloadedHtml).toContain('Restart to update')
    expect(downloadedHtml).not.toContain('Up to date')
  })

  it('locks Beta channel on beta builds until a stable release exists, then unlocks switching to stable', () => {
    vi.stubGlobal('__VERSION__', '2.0.0-beta.0')
    storeState.current = makeSettingsState({ hasStableRelease: false })
    const lockedBetaHtml = renderToStaticMarkup(<App />)
    expect(lockedBetaHtml).toContain('Beta build')
    expect(lockedBetaHtml).toMatch(
      /role="switch"[^>]*aria-checked="true"[^>]*disabled=""[^>]*>.*Beta channel/
    )

    // Once a stable release exists, a fresh beta build is checked and interactive
    storeState.current = makeSettingsState({ hasStableRelease: true })
    const unlockedBetaHtml = renderToStaticMarkup(<App />)
    expect(unlockedBetaHtml).toContain('Beta build')
    expect(unlockedBetaHtml).toMatch(/role="switch"[^>]*aria-checked="true"[^>]*>.*Beta channel/)
    expect(unlockedBetaHtml).not.toMatch(/role="switch"[^>]*disabled=""[^>]*>.*Beta channel/)

    // Opting out on a beta build shows unchecked and interactive
    storeState.current = makeSettingsState({
      hasStableRelease: true,
      userSettings: { ...makeSettingsState().userSettings!, receiveBetaUpdates: false }
    })
    const optedOutBetaHtml = renderToStaticMarkup(<App />)
    expect(optedOutBetaHtml).toContain('Beta build')
    expect(optedOutBetaHtml).toMatch(/role="switch"[^>]*aria-checked="false"[^>]*>.*Beta channel/)

    vi.stubGlobal('__VERSION__', '2.0.0')
    storeState.current = makeSettingsState({ hasStableRelease: true })
    const stableHtml = renderToStaticMarkup(<App />)
    expect(stableHtml).not.toContain('Beta build')
    expect(stableHtml).toMatch(/role="switch"[^>]*aria-checked="false"[^>]*>.*Beta channel/)
  })

  it('controls Delete all history visibility and TextFormatEditor Reset button', () => {
    const defaultHtml = renderToStaticMarkup(<App />)
    expect(defaultHtml).not.toContain('Delete all history')
    expect(defaultHtml).not.toContain('>Reset<')
    expect(defaultHtml).toContain('Copy widget URL')
    expect(defaultHtml).toContain('Logout')

    storeState.current = makeSettingsState({
      isLoggedIn: false,
      hasHistoryFiles: true,
      userSettings: {
        ...makeSettingsState().userSettings!,
        textFormat: '{track} ({album})'
      }
    })
    const customHtml = renderToStaticMarkup(<App />)
    expect(customHtml).toContain('Delete all history')
    expect(customHtml).toContain('>Reset<')
    expect(customHtml).toContain('Login')
  })

  it('collapses the three opt-in Local Server toggles and API playground inside Advanced by default', () => {
    const collapsedOffHtml = renderToStaticMarkup(<App />)
    expect(collapsedOffHtml).toContain('Advanced')
    expect(collapsedOffHtml).toMatch(
      /aria-expanded="false"[^>]*aria-controls="local-server-advanced"/
    )
    expect(collapsedOffHtml).not.toContain('Allow fetching extra metadata')
    expect(collapsedOffHtml).not.toContain('Allow playback control')
    expect(collapsedOffHtml).not.toContain('Allow catalogue search')
    expect(collapsedOffHtml).not.toContain('API playground')

    storeState.current = makeSettingsState({
      userSettings: {
        ...makeSettingsState().userSettings!,
        allowExtraMetadata: true,
        allowPlaybackControl: true,
        allowSearch: false
      }
    })
    const expandedPartialHtml = renderToStaticMarkup(<App initialAdvancedOpen />)
    expect(expandedPartialHtml).toMatch(
      /aria-expanded="true"[^>]*aria-controls="local-server-advanced"/
    )
    expect(expandedPartialHtml).toContain('Extra requests using your Spotify session')
    expect(expandedPartialHtml).toMatch(
      /role="switch"[^>]*aria-checked="true"[^>]*>.*Allow fetching extra metadata/
    )
    expect(expandedPartialHtml).toMatch(
      /role="switch"[^>]*aria-checked="true"[^>]*>.*Allow playback control/
    )
    expect(expandedPartialHtml).toMatch(
      /role="switch"[^>]*aria-checked="false"[^>]*>.*Allow catalogue search/
    )
    expect(expandedPartialHtml).toContain('API playground')
    expect(expandedPartialHtml).not.toMatch(/disabled=""[^>]*>.*API playground/)

    storeState.current = makeSettingsState({ webWidgetPortError: true })
    const portErrorHtml = renderToStaticMarkup(<App initialAdvancedOpen />)
    expect(portErrorHtml).toMatch(/disabled=""[^>]*>.*API playground/)
    expect(portErrorHtml).toMatch(
      /role="switch"[^>]*aria-checked="false"[^>]*>.*Allow fetching extra metadata/
    )
    expect(portErrorHtml).toMatch(
      /role="switch"[^>]*aria-checked="false"[^>]*>.*Allow playback control/
    )
    expect(portErrorHtml).toMatch(
      /role="switch"[^>]*aria-checked="false"[^>]*>.*Allow catalogue search/
    )
  })
})
