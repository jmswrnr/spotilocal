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
    saveJsonFile: false,
    enableHistory: false,
    enableWebWidget: true,
    webWidgetPort: 24872,
    runOnStartup: false,
    receiveBetaUpdates: false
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

  it('renders Beta channel as checked and disabled on beta builds, and interactive on stable builds', () => {
    vi.stubGlobal('__VERSION__', '2.0.0-beta.0')
    const betaHtml = renderToStaticMarkup(<App />)
    expect(betaHtml).toContain('Beta build')
    expect(betaHtml).toMatch(
      /role="switch"[^>]*aria-checked="true"[^>]*disabled=""[^>]*>.*Beta channel/
    )

    vi.stubGlobal('__VERSION__', '2.0.0')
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
})
