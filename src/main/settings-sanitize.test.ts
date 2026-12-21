import { describe, expect, it, vi } from 'vitest'

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import { sanitizeUserSettingsPatch } from './settings-sanitize'
import { isAllowedSpotifyImageUrl, isSafeSpotifyKey, spotifyImageToUrl } from './spotify/image-url'

describe('sanitizeUserSettingsPatch', () => {
  it('accepts valid boolean, textFormat, and webWidgetPort values and rejects invalid/unknown keys', () => {
    const patch = sanitizeUserSettingsPatch({
      saveTextFiles: true,
      allowExtraMetadata: true,
      allowPlaybackControl: true,
      allowSearch: true,
      enableHistory: 'yes',
      webWidgetPort: 24872,
      textFormat: '{artist} - {track}',
      unknownKey: 'injected',
      dev_showSpotifyPlayer: true,
      dev_windowedMode: true
    })
    expect(patch).toEqual({
      saveTextFiles: true,
      allowExtraMetadata: true,
      allowPlaybackControl: true,
      allowSearch: true,
      webWidgetPort: 24872,
      textFormat: '{artist} - {track}'
    })
    expect(
      sanitizeUserSettingsPatch({
        allowExtraMetadata: 'yes',
        allowPlaybackControl: 1,
        allowSearch: null
      })
    ).toEqual({})
  })

  it('rejects prototype pollution, non-objects, out-of-range ports, and oversized textFormat', () => {
    expect(sanitizeUserSettingsPatch(null)).toEqual({})
    expect(sanitizeUserSettingsPatch(['saveTextFiles'])).toEqual({})
    expect(
      sanitizeUserSettingsPatch({
        webWidgetPort: 70000,
        textFormat: 'x'.repeat(501)
      })
    ).toEqual({})
    expect(
      sanitizeUserSettingsPatch({
        webWidgetPort: -1
      })
    ).toEqual({})
    expect(
      sanitizeUserSettingsPatch(
        { webWidgetPort: -1, dev_showSpotifyPlayer: true, dev_windowedMode: true },
        { allowLegacyUnsetPort: true, allowDevSettings: true }
      )
    ).toEqual({
      webWidgetPort: 0,
      dev_showSpotifyPlayer: true,
      dev_windowedMode: true
    })

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"enableHistory":true}')
    const sanitized = sanitizeUserSettingsPatch(protoPayload)
    expect(sanitized).toEqual({ enableHistory: true })
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('accepts boolean or null for receiveBetaUpdates and rejects other types', () => {
    expect(sanitizeUserSettingsPatch({ receiveBetaUpdates: true })).toEqual({
      receiveBetaUpdates: true
    })
    expect(sanitizeUserSettingsPatch({ receiveBetaUpdates: false })).toEqual({
      receiveBetaUpdates: false
    })
    expect(sanitizeUserSettingsPatch({ receiveBetaUpdates: null })).toEqual({
      receiveBetaUpdates: null
    })
    expect(sanitizeUserSettingsPatch({ receiveBetaUpdates: 'beta' })).toEqual({})
  })
})

describe('Spotify image URL and key validation', () => {
  it('allows only HTTPS Spotify CDN hosts and valid spotify:image: URIs', () => {
    expect(isAllowedSpotifyImageUrl('https://i.scdn.co/image/abc123')).toBe(true)
    expect(isAllowedSpotifyImageUrl('https://image-cdn-ak.spotifycdn.com/image/xyz')).toBe(true)
    expect(isAllowedSpotifyImageUrl('http://i.scdn.co/image/abc123')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://127.0.0.1/secret')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://evil.example/https://i.scdn.co/image/a')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://i.scdn.co:8443/image/abc')).toBe(false)
    expect(isAllowedSpotifyImageUrl('file:///etc/passwd')).toBe(false)

    expect(spotifyImageToUrl('spotify:image:ab67616d0000b2731234')).toBe(
      'https://i.scdn.co/image/ab67616d0000b2731234'
    )
    expect(spotifyImageToUrl('https://evil.example/?x=spotify:image:abc')).toBeNull()
  })

  it('rejects prototype/builtin property names as map keys', () => {
    expect(isSafeSpotifyKey('spotify:track:123')).toBe(true)
    expect(isSafeSpotifyKey('__proto__')).toBe(false)
    expect(isSafeSpotifyKey('constructor')).toBe(false)
    expect(isSafeSpotifyKey('prototype')).toBe(false)
    expect(isSafeSpotifyKey('')).toBe(false)
  })
})
