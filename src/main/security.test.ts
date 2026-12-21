import { describe, expect, it } from 'vitest'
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
  MAX_SYSTEM_CLOCK_OFFSET_MS,
  resolveSafeDevRendererOrigin,
  resolveSafeExternalReleaseUrl
} from './security'
import { DEFAULT_RELEASES_URL } from './update-check'

describe('main process security boundaries', () => {
  it('validates Spotify player origin strictly', () => {
    expect(isSpotifyPlayerOrigin('https://open.spotify.com/')).toBe(true)
    expect(isSpotifyPlayerOrigin('https://open.spotify.com/collection/tracks')).toBe(true)

    expect(isSpotifyPlayerOrigin('http://open.spotify.com/')).toBe(false)
    expect(isSpotifyPlayerOrigin('https://open.spotify.com:8443/')).toBe(false)
    expect(isSpotifyPlayerOrigin('https://user@open.spotify.com/')).toBe(false)
    expect(isSpotifyPlayerOrigin('https://accounts.spotify.com/login')).toBe(false)
    expect(isSpotifyPlayerOrigin('https://open.spotify.com.evil.com/')).toBe(false)
    expect(isSpotifyPlayerOrigin('file:///etc/passwd')).toBe(false)
    expect(isSpotifyPlayerOrigin(undefined)).toBe(false)
    expect(isSpotifyPlayerOrigin('')).toBe(false)
  })

  it('allows Spotify player and OAuth/SSO login navigation hosts and blocks untrusted URLs', () => {
    expect(isAllowedSpotifyNavigationUrl('https://open.spotify.com/')).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://accounts.spotify.com/en/login')).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://challenge.spotify.com/c/123')).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://accounts.google.com/o/oauth2/v2/auth')).toBe(true)
    expect(
      isAllowedSpotifyNavigationUrl('https://accounts.youtube.com/accounts/CheckConnection')
    ).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://appleid.apple.com/auth/authorize')).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://idmsa.apple.com/appleauth/auth/signin')).toBe(
      true
    )
    expect(isAllowedSpotifyNavigationUrl('https://www.facebook.com/v18.0/dialog/oauth')).toBe(true)
    expect(isAllowedSpotifyNavigationUrl('https://auth.meta.com/')).toBe(true)

    // Non-auth google.com open-redirect surfaces are blocked
    expect(isAllowedSpotifyNavigationUrl('https://www.google.com/url?q=https://evil.example')).toBe(
      false
    )
    expect(isAllowedSpotifyNavigationUrl('http://open.spotify.com/')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('javascript:alert(1)')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('file:///etc/passwd')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('https://spotify.com.attacker.com/')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('https://evil.example.com/')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('https://open.spotify.com:8443/')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('https://user:pass@accounts.spotify.com/')).toBe(false)
    expect(isAllowedSpotifyNavigationUrl('not-a-url')).toBe(false)
  })

  it('allows only required player permissions on the Spotify player origin', () => {
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'mediaKeySystem')).toBe(true)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'speaker-selection')).toBe(true)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'persistent-storage')).toBe(true)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'storage-access')).toBe(true)
    expect(
      isAllowedSpotifyPermission('https://open.spotify.com/', 'clipboard-sanitized-write')
    ).toBe(true)

    // Sensitive permissions denied even on player origin
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'notifications')).toBe(false)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'geolocation')).toBe(false)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'media')).toBe(false)
    expect(isAllowedSpotifyPermission('https://open.spotify.com/', 'openExternal')).toBe(false)

    // Allowed permissions denied on non-player origins (e.g. OAuth/login pages)
    expect(isAllowedSpotifyPermission('https://accounts.spotify.com/', 'mediaKeySystem')).toBe(
      false
    )
    expect(isAllowedSpotifyPermission('https://evil.example/', 'mediaKeySystem')).toBe(false)
    expect(isAllowedSpotifyPermission(undefined, 'mediaKeySystem')).toBe(false)
  })

  it('sanitizes external GitHub release URLs and falls back to DEFAULT_RELEASES_URL', () => {
    expect(
      resolveSafeExternalReleaseUrl('https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0')
    ).toBe('https://github.com/jmswrnr/spotilocal/releases/tag/v2.0.0')

    expect(resolveSafeExternalReleaseUrl('https://github.com/other/repo/releases/tag/v2.0.0')).toBe(
      DEFAULT_RELEASES_URL
    )
    expect(
      resolveSafeExternalReleaseUrl('http://github.com/jmswrnr/spotilocal/releases/latest')
    ).toBe(DEFAULT_RELEASES_URL)
    expect(
      resolveSafeExternalReleaseUrl('https://github.com:444/jmswrnr/spotilocal/releases/latest')
    ).toBe(DEFAULT_RELEASES_URL)
    expect(
      resolveSafeExternalReleaseUrl('https://user@github.com/jmswrnr/spotilocal/releases/latest')
    ).toBe(DEFAULT_RELEASES_URL)
    expect(resolveSafeExternalReleaseUrl('javascript:alert(1)')).toBe(DEFAULT_RELEASES_URL)
    expect(resolveSafeExternalReleaseUrl(null)).toBe(DEFAULT_RELEASES_URL)
  })

  it('classifies Spotify login HTTP responses without mistaking localized login redirects for logged-in state', () => {
    // Redirect from /login directly to open.spotify.com => logged in
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: __LOGIN_URL__,
        statusCode: 302,
        responseHeaders: { Location: ['https://open.spotify.com/'] }
      })
    ).toBe(true)

    // Redirect from /login to localized /en/login => NOT logged in yet (keep state null/unchanged)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: __LOGIN_URL__,
        statusCode: 302,
        responseHeaders: {
          location: [
            'https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F'
          ]
        }
      })
    ).toBeNull()

    // 200 on localized login page => logged out
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/en/login?continue=https%3A%2F%2Fopen.spotify.com%2F',
        statusCode: 200
      })
    ).toBe(false)

    // 304 Not Modified on /login must be treated as logged out (NOT logged in)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: __LOGIN_URL__,
        statusCode: 304
      })
    ).toBe(false)

    // Redirect without Location header fails closed (null, never true)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: __LOGIN_URL__,
        statusCode: 302
      })
    ).toBeNull()

    // Passwordless, authorize, login.spotify.com, and challenge.spotify.com pages return false on 200
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/en/login-passwordless?continue=https%3A%2F%2Fopen.spotify.com%2F',
        statusCode: 200
      })
    ).toBe(false)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: 'https://accounts.spotify.com/authorize?client_id=abc',
        statusCode: 200
      })
    ).toBe(false)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: 'https://challenge.spotify.com/c/abc',
        statusCode: 200
      })
    ).toBe(false)
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'mainFrame',
        url: 'https://login.spotify.com/sso',
        statusCode: 200
      })
    ).toBe(false)

    // Subframe requests are ignored
    expect(
      classifySpotifyLoginResponse({
        resourceType: 'subFrame',
        url: __LOGIN_URL__,
        statusCode: 200
      })
    ).toBeNull()
  })

  it('strictly allowlists Spotify Bearer token hosts and extracts Authorization headers case-insensitively', () => {
    expect(isAllowedSpotifyTokenHost('https://spclient.wg.spotify.com/extended-metadata/v0')).toBe(
      true
    )
    expect(isAllowedSpotifyTokenHost('https://gae2-spclient.spotify.com/color-lyrics/v2')).toBe(
      true
    )
    expect(isAllowedSpotifyTokenHost('https://api-partner.spotify.com/pathfinder/v2/query')).toBe(
      true
    )
    expect(isAllowedSpotifyTokenHost('https://api.spotify.com/v1/tracks')).toBe(true)

    expect(isAllowedSpotifyTokenHost('http://spclient.wg.spotify.com/extended-metadata/v0')).toBe(
      false
    )
    expect(isAllowedSpotifyTokenHost('https://spclient.wg.spotify.com:8443/')).toBe(false)
    expect(isAllowedSpotifyTokenHost('https://open.spotify.com/')).toBe(false)
    expect(isAllowedSpotifyTokenHost('https://spclient.wg.spotify.com.evil.com/')).toBe(false)
    expect(isAllowedSpotifyTokenHost('https://evil-spclient.spotify.com.attacker.test/')).toBe(
      false
    )
    expect(isAllowedSpotifyTokenHost('not-a-url')).toBe(false)

    expect(extractBearerToken({ Authorization: 'Bearer token_1234567890' })).toBe(
      'token_1234567890'
    )
    expect(extractBearerToken({ authorization: 'bearer   token_abcdef1234  ' })).toBe(
      'token_abcdef1234'
    )
    // Rejects short/malformed/non-Bearer headers
    expect(extractBearerToken({ Authorization: 'Bearer short' })).toBeNull()
    expect(extractBearerToken({ Authorization: 'Basic abc123456789' })).toBeNull()
    expect(extractBearerToken({ Authorization: 'Bearer ' })).toBeNull()
    expect(extractBearerToken({})).toBeNull()
  })

  it('M7: validates settings URLs strictly and blocks Windows UNC file://host/ paths', () => {
    const posixExpected =
      'file:///Applications/Spotilocal/resources/renderer/preferences/index.html'
    expect(
      isAllowedSettingsUrl(posixExpected, { expectedFileUrl: posixExpected, platform: 'darwin' })
    ).toBe(true)
    expect(
      isAllowedSettingsUrl(
        'file:///Applications/Spotilocal/resources/renderer/preferences/index.html?foo=1',
        { expectedFileUrl: posixExpected, platform: 'darwin' }
      )
    ).toBe(true)
    expect(
      isAllowedSettingsUrl(
        'file://evil-host/Applications/Spotilocal/resources/renderer/preferences/index.html',
        {
          expectedFileUrl: posixExpected,
          platform: 'darwin'
        }
      )
    ).toBe(false)
    expect(
      isAllowedSettingsUrl('file:///etc/passwd', {
        expectedFileUrl: posixExpected,
        platform: 'darwin'
      })
    ).toBe(false)

    // Windows case-insensitive path, still blocks UNC hostnames
    const winExpected = 'file:///C:/Program%20Files/Spotilocal/renderer/preferences/index.html'
    expect(
      isAllowedSettingsUrl(
        'file:///c:/program%20files/spotilocal/renderer/preferences/index.html',
        {
          expectedFileUrl: winExpected,
          platform: 'win32'
        }
      )
    ).toBe(true)
    expect(
      isAllowedSettingsUrl(
        'file://attacker-smb/c:/program%20files/spotilocal/renderer/preferences/index.html',
        { expectedFileUrl: winExpected, platform: 'win32' }
      )
    ).toBe(false)
    expect(
      isAllowedSettingsUrl('file://user@localhost/c:/index.html', {
        expectedFileUrl: winExpected,
        platform: 'win32'
      })
    ).toBe(false)

    // Dev mode origin matching
    expect(
      isAllowedSettingsUrl('http://localhost:5173/preferences/index.html', {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'http://localhost:5173',
        isDev: true
      })
    ).toBe(true)
    expect(
      isAllowedSettingsUrl('http://evil.example/preferences/index.html', {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'http://localhost:5173',
        isDev: true
      })
    ).toBe(false)
    expect(
      isAllowedSettingsUrl('http://user:pass@localhost:5173/preferences/index.html', {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'http://localhost:5173',
        isDev: true
      })
    ).toBe(false)
    // Non-loopback devRendererUrl is ignored (never trusted) and falls back to expectedFileUrl
    expect(
      isAllowedSettingsUrl('https://evil.example/preferences/index.html', {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'https://evil.example',
        isDev: true
      })
    ).toBe(false)
    expect(
      isAllowedSettingsUrl(posixExpected, {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'https://evil.example',
        isDev: true
      })
    ).toBe(true)
    expect(
      isAllowedSettingsUrl('http://localhost:5173/preferences/index.html', {
        expectedFileUrl: posixExpected,
        devRendererUrl: 'http://localhost:5173/',
        isDev: true
      })
    ).toBe(true)
    expect(isAllowedSettingsUrl('', { expectedFileUrl: posixExpected })).toBe(false)
  })

  it('M7: validates system clock offset strictly as a bounded finite number', () => {
    expect(isValidSystemClockOffset(0)).toBe(true)
    expect(isValidSystemClockOffset(-1500)).toBe(true)
    expect(isValidSystemClockOffset(MAX_SYSTEM_CLOCK_OFFSET_MS)).toBe(true)
    expect(isValidSystemClockOffset(-MAX_SYSTEM_CLOCK_OFFSET_MS)).toBe(true)

    expect(isValidSystemClockOffset(MAX_SYSTEM_CLOCK_OFFSET_MS + 1)).toBe(false)
    expect(isValidSystemClockOffset(null)).toBe(false)
    expect(isValidSystemClockOffset(undefined)).toBe(false)
    expect(isValidSystemClockOffset('')).toBe(false)
    expect(isValidSystemClockOffset('123')).toBe(false)
    expect(isValidSystemClockOffset(true)).toBe(false)
    expect(isValidSystemClockOffset(false)).toBe(false)
    expect(isValidSystemClockOffset(Number.NaN)).toBe(false)
    expect(isValidSystemClockOffset(Number.POSITIVE_INFINITY)).toBe(false)
    expect(isValidSystemClockOffset(Number.NEGATIVE_INFINITY)).toBe(false)
    expect(isValidSystemClockOffset({})).toBe(false)
  })

  it('extracts regional spclient origins and bounded headers safely', () => {
    expect(
      extractRegionalSpclientOrigin('https://gew1-spclient.spotify.com/connect-state/v1/cluster')
    ).toBe('https://gew1-spclient.spotify.com')
    expect(
      extractRegionalSpclientOrigin('https://spclient.wg.spotify.com/connect-state/v1/cluster')
    ).toBeNull()
    expect(extractRegionalSpclientOrigin('http://gew1-spclient.spotify.com/x')).toBeNull()
    expect(extractRegionalSpclientOrigin('https://gew1-spclient.spotify.com:8443/x')).toBeNull()
    expect(extractRegionalSpclientOrigin('https://user@gew1-spclient.spotify.com/x')).toBeNull()

    expect(
      extractBoundedHeader({ 'Client-Token': '  token-1234567890  ' }, 'client-token', 10, 128)
    ).toBe('token-1234567890')
    expect(extractBoundedHeader({ 'client-token': 'short' }, 'client-token', 10, 128)).toBeNull()
    expect(
      extractBoundedHeader({ 'client-token': 'bad\r\nheader-value' }, 'client-token', 1, 128)
    ).toBeNull()

    const hex40 = 'ffac48200d271cc5b72150ebfde90cac4678d4be'
    expect(
      extractLocalDeviceId(`https://gew1-spclient.spotify.com/connect-state/v1/devices/${hex40}`)
    ).toBe(hex40)
    expect(
      extractLocalDeviceId(
        `https://spclient.wg.spotify.com/track-playback/v1/devices/${hex40.toUpperCase()}/state`
      )
    ).toBe(hex40)
    expect(
      extractLocalDeviceId(
        `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${hex40}/to/${'1'.repeat(40)}`
      )
    ).toBe(hex40)
    expect(
      extractLocalDeviceId(
        `https://gew1-spclient.spotify.com/connect-state/v1/devices/hobs_${hex40.slice(0, 35)}`
      )
    ).toBeNull()
    expect(
      extractLocalObserverDevicePrefix(
        `https://gew1-spclient.spotify.com/connect-state/v1/devices/hobs_${hex40.slice(0, 35).toUpperCase()}`
      )
    ).toBe(hex40.slice(0, 35))
    expect(
      extractLocalObserverDevicePrefix(
        `https://gew1-spclient.spotify.com/connect-state/v1/devices/hobs_${hex40.slice(0, 12)}`
      )
    ).toBeNull()
    expect(
      extractLocalObserverDevicePrefix(
        `https://evil.example/connect-state/v1/devices/hobs_${hex40.slice(0, 35)}`
      )
    ).toBeNull()
    expect(
      extractLocalDeviceId(`https://evil.example/connect-state/v1/devices/${hex40}`)
    ).toBeNull()
  })

  it('validates loopback dev renderer origins and builds safe debug widget URLs', () => {
    expect(resolveSafeDevRendererOrigin('http://localhost:5173/preferences/')).toBe(
      'http://localhost:5173'
    )
    expect(resolveSafeDevRendererOrigin('http://127.0.0.1:5173')).toBe('http://127.0.0.1:5173')
    expect(resolveSafeDevRendererOrigin('http://[::1]:5173')).toBe('http://[::1]:5173')
    expect(resolveSafeDevRendererOrigin('https://evil.example:5173')).toBeNull()
    expect(resolveSafeDevRendererOrigin('http://user:pass@localhost:5173')).toBeNull()
    expect(resolveSafeDevRendererOrigin('file:///tmp/index.html')).toBeNull()
    expect(resolveSafeDevRendererOrigin(undefined)).toBeNull()

    expect(buildDevDebugWidgetUrl('http://localhost:5173', 25000)).toBe(
      'http://localhost:5173/debug/?__wsport=25000'
    )
    expect(buildDevDebugWidgetUrl('http://[::1]:5173/', 0)).toBe(
      'http://[::1]:5173/debug/?__wsport=24872'
    )
    expect(buildDevDebugWidgetUrl('http://localhost:5173', null)).toBe(
      'http://localhost:5173/debug/?__wsport=24872'
    )
    expect(buildDevDebugWidgetUrl('https://evil.example', 24872)).toBeNull()

    expect(buildLocalApiPlaygroundUrl(24872)).toBe('http://127.0.0.1:24872/debug/')
    expect(buildLocalApiPlaygroundUrl(65535)).toBe('http://127.0.0.1:65535/debug/')
    expect(buildLocalApiPlaygroundUrl(0)).toBeNull()
    expect(buildLocalApiPlaygroundUrl(70000)).toBeNull()
    expect(buildLocalApiPlaygroundUrl(null)).toBeNull()
  })
})
