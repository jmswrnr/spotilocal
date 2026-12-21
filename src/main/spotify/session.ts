import { randomBytes } from 'node:crypto'

export const DEFAULT_SPCLIENT_ORIGIN = 'https://spclient.wg.spotify.com'

const FULL_HEX_DEVICE_ID_RE = /^[0-9a-f]{40}$/i
const LOCAL_DEVICE_PREFIX_RE = /^[0-9a-f]{32,40}$/i

export type SpotifySessionSnapshot = {
  accessToken: string | null
  userAgent: string | null
  clientToken: string | null
  appVersion: string | null
  acceptLanguage: string | null
  spclientOrigin: string
  localDeviceId: string | null
  localDeviceIdPrefix: string | null
}

type LocalDeviceIdListener = (deviceId: string | null) => void
type ResetListener = () => void

/**
 * Shared in-memory Spotify session metadata observed from the hidden web player.
 * Required values (`accessToken`, `userAgent`) gate upstream calls; optional mirrors
 * (`clientToken`, `appVersion`, `acceptLanguage`, regional `spclientOrigin`) are
 * attached best-effort whenever Chromium's own Spotify requests carry them.
 */
export class SpotifySessionStore {
  private accessToken: string | null = null
  private userAgent: string | null = null
  private clientToken: string | null = null
  private appVersion: string | null = null
  private acceptLanguage: string | null = null
  private spclientOrigin: string = DEFAULT_SPCLIENT_ORIGIN
  private localDeviceId: string | null = null
  private localDeviceIdPrefix: string | null = null
  private controllerDeviceId: string = randomBytes(20).toString('hex')
  private readonly localDeviceIdListeners = new Set<LocalDeviceIdListener>()
  private readonly resetListeners = new Set<ResetListener>()

  setAccessToken(token: string | null): void {
    const normalized = typeof token === 'string' && token.length > 0 ? token : null
    if (normalized === this.accessToken) {
      return
    }
    this.accessToken = normalized
  }

  setUserAgent(ua: string | null): void {
    const normalized = typeof ua === 'string' && ua.trim().length > 0 ? ua.trim() : null
    this.userAgent = normalized
  }

  setClientToken(token: string | null): void {
    if (typeof token === 'string' && token.length > 0) {
      this.clientToken = token
    }
  }

  setAppVersion(version: string | null): void {
    if (typeof version === 'string' && version.length > 0) {
      this.appVersion = version
    }
  }

  setAcceptLanguage(language: string | null): void {
    if (typeof language === 'string' && language.length > 0) {
      this.acceptLanguage = language
    }
  }

  setSpclientOrigin(origin: string | null): void {
    // Only upgrade to an observed regional origin; never downgrade back to default wg host.
    if (
      typeof origin === 'string' &&
      origin.startsWith('https://') &&
      origin !== DEFAULT_SPCLIENT_ORIGIN
    ) {
      this.spclientOrigin = origin
    }
  }

  setLocalDeviceId(deviceId: string | null): void {
    if (typeof deviceId === 'string' && FULL_HEX_DEVICE_ID_RE.test(deviceId)) {
      const normalized = deviceId.toLowerCase()
      if (normalized === this.localDeviceId) {
        return
      }
      this.localDeviceId = normalized
      if (this.localDeviceIdPrefix && !normalized.startsWith(this.localDeviceIdPrefix)) {
        this.localDeviceIdPrefix = null
      }
      for (const listener of [...this.localDeviceIdListeners]) {
        try {
          listener(normalized)
        } catch {
          // Isolate subscriber errors.
        }
      }
    }
  }

  /**
   * Record the hex prefix observed from Harmony's `hobs_<prefix>` observer registration URL.
   * When a 40-hex cluster device matches this prefix, `matchAndPromoteLocalDeviceId()`
   * upgrades `localDeviceId` to the exact 40-hex ID.
   */
  setLocalDeviceIdPrefix(prefix: string | null): void {
    if (typeof prefix !== 'string' || !LOCAL_DEVICE_PREFIX_RE.test(prefix)) {
      return
    }
    const normalized = prefix.toLowerCase()
    if (normalized.length === 40) {
      this.setLocalDeviceId(normalized)
      return
    }
    if (normalized === this.localDeviceIdPrefix || this.localDeviceId?.startsWith(normalized)) {
      return
    }
    if (this.localDeviceId && !this.localDeviceId.startsWith(normalized)) {
      this.localDeviceId = null
    }
    this.localDeviceIdPrefix = normalized
    for (const listener of [...this.localDeviceIdListeners]) {
      try {
        listener(this.localDeviceId ?? normalized)
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  hasLocalDeviceIdentity(): boolean {
    return this.localDeviceId !== null || this.localDeviceIdPrefix !== null
  }

  isLocalDevice(candidateId: string | null | undefined): boolean {
    if (typeof candidateId !== 'string' || !candidateId) {
      return false
    }
    const normalized = candidateId.toLowerCase()
    if (this.localDeviceId !== null) {
      return normalized === this.localDeviceId
    }
    return (
      this.localDeviceIdPrefix !== null &&
      FULL_HEX_DEVICE_ID_RE.test(normalized) &&
      normalized.startsWith(this.localDeviceIdPrefix)
    )
  }

  /**
   * Check whether `candidateId` belongs to Spotilocal's embedded Web Player, silently
   * promoting `localDeviceId` from `localDeviceIdPrefix` to the full 40-hex ID on match
   * without triggering re-entrant listeners (safe to invoke while computing store state).
   */
  matchAndPromoteLocalDeviceId(candidateId: string | null | undefined): boolean {
    if (!this.isLocalDevice(candidateId)) {
      return false
    }
    if (
      this.localDeviceId === null &&
      typeof candidateId === 'string' &&
      FULL_HEX_DEVICE_ID_RE.test(candidateId)
    ) {
      this.localDeviceId = candidateId.toLowerCase()
    }
    return true
  }

  /**
   * Resolve a 40-hex Connect sender (`from`) device ID guaranteed to differ from `targetDeviceId`.
   * Spotify Connect playback clients ignore self-originated `player/command` pushes when
   * `sent_by_device_id === own_device_id`, so `from` must never equal `to`.
   */
  getSenderDeviceId(targetDeviceId: string): string {
    const normalizedTarget = targetDeviceId.trim().toLowerCase()
    if (this.localDeviceId && this.localDeviceId !== normalizedTarget) {
      return this.localDeviceId
    }
    if (this.controllerDeviceId === normalizedTarget) {
      this.controllerDeviceId = randomBytes(20).toString('hex')
    }
    return this.controllerDeviceId
  }

  getSnapshot(): SpotifySessionSnapshot {
    return {
      accessToken: this.accessToken,
      userAgent: this.userAgent,
      clientToken: this.clientToken,
      appVersion: this.appVersion,
      acceptLanguage: this.acceptLanguage,
      spclientOrigin: this.spclientOrigin,
      localDeviceId: this.localDeviceId,
      localDeviceIdPrefix: this.localDeviceIdPrefix
    }
  }

  buildSpotifyHeaders(options?: { contentType?: string }): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'app-platform': 'WebPlayer',
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/'
    }
    if (this.accessToken) {
      headers.Authorization = `Bearer ${this.accessToken}`
    }
    if (this.userAgent) {
      headers['User-Agent'] = this.userAgent
    }
    if (this.clientToken) {
      headers['client-token'] = this.clientToken
    }
    if (this.appVersion) {
      headers['spotify-app-version'] = this.appVersion
    }
    if (this.acceptLanguage) {
      headers['accept-language'] = this.acceptLanguage
    }
    if (options?.contentType) {
      headers['Content-Type'] = options.contentType
    }
    return headers
  }

  subscribeLocalDeviceId(listener: LocalDeviceIdListener): () => void {
    this.localDeviceIdListeners.add(listener)
    return () => {
      this.localDeviceIdListeners.delete(listener)
    }
  }

  subscribeReset(listener: ResetListener): () => void {
    this.resetListeners.add(listener)
    return () => {
      this.resetListeners.delete(listener)
    }
  }

  reset(options?: { wipeToken?: boolean }): void {
    if (options?.wipeToken) {
      this.setAccessToken(null)
    }
    this.clientToken = null
    this.appVersion = null
    this.acceptLanguage = null
    this.spclientOrigin = DEFAULT_SPCLIENT_ORIGIN
    this.localDeviceId = null
    this.localDeviceIdPrefix = null
    if (options?.wipeToken) {
      this.controllerDeviceId = randomBytes(20).toString('hex')
    }
    // Intentionally preserve `userAgent` because spotifyWindow is reused across logout/re-login.
    for (const listener of [...this.resetListeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}

export const spotifySession = new SpotifySessionStore()
