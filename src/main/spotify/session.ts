import { randomBytes } from 'node:crypto'
import { ProtoReader } from './extended-metadata/proto-reader'

export const DEFAULT_SPCLIENT_ORIGIN = 'https://spclient.wg.spotify.com'

const FULL_HEX_DEVICE_ID_RE = /^[0-9a-f]{40}$/i
const LOCAL_DEVICE_PREFIX_RE = /^[0-9a-f]{32,40}$/i
const MIN_VALID_SERVER_TIMESTAMP_MS = 1_577_836_800_000 // 2020-01-01T00:00:00Z
const TOKEN_BLOCKLIST_TTL_MS = 10 * 60_000
const MAX_BLOCKLIST_ENTRIES = 64
const REFRESH_IN_FLIGHT_TTL_MS = 15_000
const DEFAULT_ACCESS_TOKEN_SKEW_MS = 30_000
const DEFAULT_CLIENT_TOKEN_SKEW_MS = 60_000
const MAX_CLIENT_TOKEN_TTL_SECONDS = 365 * 24 * 60 * 60

export type SpotifyAccessTokenSource = 'api-token' | 'dealer-ws' | 'header'
export type SpotifyClientTokenSource = 'clienttoken' | 'header'

const ACCESS_SOURCE_TRUST: Record<SpotifyAccessTokenSource, number> = {
  'api-token': 3,
  'dealer-ws': 2,
  header: 1
}

const CLIENT_SOURCE_TRUST: Record<SpotifyClientTokenSource, number> = {
  clienttoken: 2,
  header: 1
}

export type SpotifyAccessTokenMeta = {
  expiresAtMs?: number | null
  serverDateMs?: number | null
  source?: SpotifyAccessTokenSource
}

export type SpotifyClientTokenMeta = {
  expiresAtMs?: number | null
  source?: SpotifyClientTokenSource
}

export type SpotifySessionSnapshot = {
  accessToken: string | null
  accessTokenExpiresAtServerMs: number | null
  userAgent: string | null
  clientToken: string | null
  clientTokenExpiresAtLocalMs: number | null
  appVersion: string | null
  acceptLanguage: string | null
  spclientOrigin: string
  localDeviceId: string | null
  localDeviceIdPrefix: string | null
}

export type DecodedClientTokenPayload = {
  token: string
  expiresAfterSeconds: number | null
}

export type WaitForFreshCredentialsOptions = {
  staleAccessToken?: string | null
  staleClientToken?: string | null
  requireClientToken?: boolean
  waitForClientTokenMs?: number
  timeoutMs?: number
  signal?: AbortSignal
}

type LocalDeviceIdListener = (deviceId: string | null) => void
type ResetListener = () => void
type CredentialsListener = () => void
type AuthRecoveryHandler = () => boolean | void

const isValidTokenString = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length >= 10 &&
  value.length <= 4096 &&
  !/[\s\r\n\0]/.test(value)

const isValidServerEpochMs = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > MIN_VALID_SERVER_TIMESTAMP_MS

const isValidTtlSeconds = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value > 0 &&
  value <= MAX_CLIENT_TOKEN_TTL_SECONDS

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Decode Spotify's `POST https://clienttoken.spotify.com/v1/clienttoken` response
 * (JSON or protobuf wire format). Returns `null` if malformed or missing a granted token.
 */
export const decodeClientTokenResponse = (
  contentType: string,
  body: Uint8Array
): DecodedClientTokenPayload | null => {
  if (!(body instanceof Uint8Array) || body.byteLength === 0 || body.byteLength > 64 * 1024) {
    return null
  }
  const ct = typeof contentType === 'string' ? contentType.toLowerCase() : ''

  const tryDecodeJson = (): DecodedClientTokenPayload | null => {
    try {
      const text = new TextDecoder('utf-8').decode(body)
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed)) {
        return null
      }
      const granted = isRecord(parsed.granted_token)
        ? parsed.granted_token
        : isRecord(parsed.grantedToken)
          ? parsed.grantedToken
          : null
      if (!granted || !isValidTokenString(granted.token)) {
        return null
      }
      const rawExpires = granted.expires_after_seconds ?? granted.expiresAfterSeconds
      const expiresAfterSeconds = isValidTtlSeconds(rawExpires) ? Math.floor(rawExpires) : null
      return { token: granted.token, expiresAfterSeconds }
    } catch {
      return null
    }
  }

  const tryDecodeProto = (): DecodedClientTokenPayload | null => {
    try {
      const reader = new ProtoReader(body)
      while (reader.hasMore()) {
        const tag = reader.readTag()
        if (!tag) break
        // ClientTokenResponse: field 2 = GrantedTokenResponse granted_token
        if (tag.fieldNumber === 2 && tag.wireType === 2) {
          const sub = reader.readSubReader()
          let token: string | null = null
          let expiresAfterSeconds: number | null = null
          while (sub.hasMore()) {
            const subTag = sub.readTag()
            if (!subTag) break
            if (subTag.fieldNumber === 1 && subTag.wireType === 2) {
              const candidate = sub.readString()
              if (isValidTokenString(candidate)) {
                token = candidate
              }
            } else if (subTag.fieldNumber === 2 && subTag.wireType === 0) {
              const rawTtl = sub.readInt32()
              if (isValidTtlSeconds(rawTtl)) {
                expiresAfterSeconds = rawTtl
              }
            } else {
              sub.skipField(subTag.wireType)
            }
          }
          if (token) {
            return { token, expiresAfterSeconds }
          }
        } else {
          reader.skipField(tag.wireType)
        }
      }
      return null
    } catch {
      return null
    }
  }

  if (ct.includes('json')) {
    return tryDecodeJson()
  }
  if (ct.includes('protobuf') || ct.includes('octet-stream')) {
    return tryDecodeProto()
  }
  // Unknown/missing content-type: sniff leading '{' for JSON, else protobuf.
  const firstByte = body[0]
  return firstByte === 0x7b
    ? (tryDecodeJson() ?? tryDecodeProto())
    : (tryDecodeProto() ?? tryDecodeJson())
}

/**
 * Shared in-memory Spotify session metadata observed from the hidden web player.
 * Tracks direct `/api/token` and `/v1/clienttoken` expiries, guards against stale-header
 * rollbacks or rejected tokens, and coordinates auth recovery across Search, Lookup,
 * Playback Commands, and Extended Metadata.
 */
export class SpotifySessionStore {
  private accessToken: string | null = null
  private accessTokenExpiresAtServerMs: number | null = null
  private accessTokenSource: SpotifyAccessTokenSource | null = null
  private accessTokenClockOffsetFallbackMs: number | null = null
  private hasEverHadToken = false

  private userAgent: string | null = null
  private clientToken: string | null = null
  private clientTokenExpiresAtLocalMs: number | null = null
  private clientTokenSource: SpotifyClientTokenSource | null = null
  private appVersion: string | null = null
  private acceptLanguage: string | null = null
  private spclientOrigin: string = DEFAULT_SPCLIENT_ORIGIN
  private localDeviceId: string | null = null
  private localDeviceIdPrefix: string | null = null
  private controllerDeviceId: string = randomBytes(20).toString('hex')

  private refreshInFlight = false
  private refreshStartedAtMs = 0

  private readonly rejectedAccessTokens = new Map<string, number>()
  private readonly supersededAccessTokens = new Map<string, number>()
  private readonly rejectedClientTokens = new Map<string, number>()
  private readonly supersededClientTokens = new Map<string, number>()

  private readonly localDeviceIdListeners = new Set<LocalDeviceIdListener>()
  private readonly resetListeners = new Set<ResetListener>()
  private readonly credentialListeners = new Set<CredentialsListener>()
  private readonly refreshEndListeners = new Set<CredentialsListener>()

  private getSystemClockOffset: () => number
  private authRecoveryHandler: AuthRecoveryHandler | null = null

  constructor(
    getSystemClockOffset: () => number = () => 0,
    private readonly nowMs: () => number = () => Date.now()
  ) {
    this.getSystemClockOffset = getSystemClockOffset
  }

  setSystemClockOffsetProvider(provider: () => number): void {
    this.getSystemClockOffset = provider
  }

  setAuthRecoveryHandler(handler: AuthRecoveryHandler | null): void {
    this.authRecoveryHandler = handler
  }

  hasAuthRecoveryHandler(): boolean {
    return this.authRecoveryHandler !== null
  }

  requestAuthRecovery(): boolean {
    if (!this.authRecoveryHandler) {
      return false
    }
    try {
      return this.authRecoveryHandler() === true
    } catch {
      return false
    }
  }

  private effectiveServerNowMs(): number {
    const now = this.nowMs()
    const systemOffset = this.getSystemClockOffset()
    if (typeof systemOffset === 'number' && Number.isFinite(systemOffset) && systemOffset !== 0) {
      return now - systemOffset
    }
    if (this.accessTokenClockOffsetFallbackMs !== null) {
      return now - this.accessTokenClockOffsetFallbackMs
    }
    return now
  }

  private pruneBlocklist(map: Map<string, number>, now: number): void {
    for (const [key, expiresAt] of map) {
      if (expiresAt <= now) {
        map.delete(key)
      }
    }
    while (map.size > MAX_BLOCKLIST_ENTRIES) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  private isBlocklisted(map: Map<string, number>, token: string, now: number): boolean {
    const expiresAt = map.get(token)
    if (expiresAt === undefined) {
      return false
    }
    if (expiresAt <= now) {
      map.delete(token)
      return false
    }
    return true
  }

  private addBlocklisted(map: Map<string, number>, token: string, now: number): void {
    map.delete(token)
    map.set(token, now + TOKEN_BLOCKLIST_TTL_MS)
    this.pruneBlocklist(map, now)
  }

  private notifyCredentialListeners(): void {
    for (const listener of [...this.credentialListeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private notifyRefreshEndListeners(): void {
    for (const listener of [...this.refreshEndListeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  setAccessToken(token: string | null, meta?: SpotifyAccessTokenMeta): boolean {
    const normalized = typeof token === 'string' && token.length > 0 ? token : null
    if (!normalized) {
      if (this.accessToken === null && this.accessTokenExpiresAtServerMs === null) {
        return false
      }
      this.accessToken = null
      this.accessTokenExpiresAtServerMs = null
      this.accessTokenSource = null
      this.notifyCredentialListeners()
      return true
    }

    const now = this.nowMs()
    if (
      this.isBlocklisted(this.rejectedAccessTokens, normalized, now) ||
      this.isBlocklisted(this.supersededAccessTokens, normalized, now)
    ) {
      return false
    }

    const source: SpotifyAccessTokenSource = meta?.source ?? 'header'
    const incomingExpiresAtMs = isValidServerEpochMs(meta?.expiresAtMs) ? meta.expiresAtMs : null

    if (normalized === this.accessToken) {
      if (isValidServerEpochMs(meta?.serverDateMs)) {
        this.accessTokenClockOffsetFallbackMs = now - meta.serverDateMs
      }
      let changed = false
      const currentTrust = this.accessTokenSource ? ACCESS_SOURCE_TRUST[this.accessTokenSource] : 0
      const incomingTrust = ACCESS_SOURCE_TRUST[source]
      if (incomingTrust > currentTrust) {
        this.accessTokenSource = source
        changed = true
      }
      if (
        incomingExpiresAtMs !== null &&
        (this.accessTokenExpiresAtServerMs === null ||
          incomingExpiresAtMs > this.accessTokenExpiresAtServerMs)
      ) {
        this.accessTokenExpiresAtServerMs = incomingExpiresAtMs
        changed = true
      }
      if (changed) {
        if (this.refreshInFlight && this.isAccessTokenUsable()) {
          this.refreshInFlight = false
          this.refreshStartedAtMs = 0
        }
        this.notifyCredentialListeners()
      }
      return false
    }

    // Never downgrade from a current token with known later expiry to an older explicit expiry.
    if (
      this.accessToken !== null &&
      this.accessTokenExpiresAtServerMs !== null &&
      incomingExpiresAtMs !== null &&
      incomingExpiresAtMs < this.accessTokenExpiresAtServerMs
    ) {
      return false
    }

    if (isValidServerEpochMs(meta?.serverDateMs)) {
      this.accessTokenClockOffsetFallbackMs = now - meta.serverDateMs
    }

    if (this.accessToken !== null) {
      this.addBlocklisted(this.supersededAccessTokens, this.accessToken, now)
    }

    this.accessToken = normalized
    this.accessTokenExpiresAtServerMs = incomingExpiresAtMs
    this.accessTokenSource = source
    this.hasEverHadToken = true
    if (this.isAccessTokenUsable()) {
      this.refreshInFlight = false
      this.refreshStartedAtMs = 0
    }
    this.notifyCredentialListeners()
    return true
  }

  markAccessTokenRejected(token: string | null | undefined): boolean {
    if (typeof token !== 'string' || token.length === 0) {
      return false
    }
    const now = this.nowMs()
    this.addBlocklisted(this.rejectedAccessTokens, token, now)
    if (this.accessToken === token) {
      this.accessToken = null
      this.accessTokenExpiresAtServerMs = null
      this.accessTokenSource = null
      this.notifyCredentialListeners()
      return true
    }
    return false
  }

  isAccessTokenUsable(skewMs: number = DEFAULT_ACCESS_TOKEN_SKEW_MS): boolean {
    if (!this.accessToken) {
      return false
    }
    const now = this.nowMs()
    if (this.isBlocklisted(this.rejectedAccessTokens, this.accessToken, now)) {
      return false
    }
    if (this.accessTokenExpiresAtServerMs !== null) {
      return this.accessTokenExpiresAtServerMs - Math.max(0, skewMs) > this.effectiveServerNowMs()
    }
    return true
  }

  hasEverHadAccessToken(): boolean {
    return this.hasEverHadToken
  }

  setUserAgent(ua: string | null): void {
    const normalized = typeof ua === 'string' && ua.trim().length > 0 ? ua.trim() : null
    this.userAgent = normalized
  }

  setClientToken(token: string | null, meta?: SpotifyClientTokenMeta): boolean {
    if (token === null) {
      this.clearClientToken()
      return false
    }
    if (typeof token !== 'string' || token.length === 0) {
      return false
    }

    const now = this.nowMs()
    if (
      this.isBlocklisted(this.rejectedClientTokens, token, now) ||
      this.isBlocklisted(this.supersededClientTokens, token, now)
    ) {
      return false
    }

    const source: SpotifyClientTokenSource = meta?.source ?? 'header'
    const incomingExpiresAtMs =
      typeof meta?.expiresAtMs === 'number' &&
      Number.isFinite(meta.expiresAtMs) &&
      meta.expiresAtMs > 0
        ? meta.expiresAtMs
        : null

    if (token === this.clientToken) {
      let changed = false
      const currentTrust = this.clientTokenSource ? CLIENT_SOURCE_TRUST[this.clientTokenSource] : 0
      if (CLIENT_SOURCE_TRUST[source] > currentTrust) {
        this.clientTokenSource = source
        changed = true
      }
      if (
        incomingExpiresAtMs !== null &&
        (this.clientTokenExpiresAtLocalMs === null ||
          incomingExpiresAtMs > this.clientTokenExpiresAtLocalMs)
      ) {
        this.clientTokenExpiresAtLocalMs = incomingExpiresAtMs
        changed = true
      }
      if (changed) {
        this.notifyCredentialListeners()
      }
      return false
    }

    if (
      this.clientToken !== null &&
      this.clientTokenExpiresAtLocalMs !== null &&
      incomingExpiresAtMs !== null &&
      incomingExpiresAtMs < this.clientTokenExpiresAtLocalMs
    ) {
      return false
    }

    if (this.clientToken !== null) {
      this.addBlocklisted(this.supersededClientTokens, this.clientToken, now)
    }

    this.clientToken = token
    this.clientTokenExpiresAtLocalMs = incomingExpiresAtMs
    this.clientTokenSource = source
    this.notifyCredentialListeners()
    return true
  }

  clearClientToken(): void {
    if (this.clientToken === null && this.clientTokenExpiresAtLocalMs === null) {
      return
    }
    this.clientToken = null
    this.clientTokenExpiresAtLocalMs = null
    this.clientTokenSource = null
    this.notifyCredentialListeners()
  }

  markClientTokenRejected(token: string | null | undefined): boolean {
    if (typeof token !== 'string' || token.length === 0) {
      return false
    }
    const now = this.nowMs()
    this.addBlocklisted(this.rejectedClientTokens, token, now)
    if (this.clientToken === token) {
      this.clientToken = null
      this.clientTokenExpiresAtLocalMs = null
      this.clientTokenSource = null
      this.notifyCredentialListeners()
      return true
    }
    return false
  }

  isClientTokenUsable(skewMs: number = DEFAULT_CLIENT_TOKEN_SKEW_MS): boolean {
    if (!this.clientToken) {
      return false
    }
    const now = this.nowMs()
    if (this.isBlocklisted(this.rejectedClientTokens, this.clientToken, now)) {
      return false
    }
    if (this.clientTokenExpiresAtLocalMs !== null) {
      return this.clientTokenExpiresAtLocalMs - Math.max(0, skewMs) > now
    }
    return true
  }

  beginCredentialRefresh(): void {
    this.refreshInFlight = true
    this.refreshStartedAtMs = this.nowMs()
  }

  endCredentialRefresh(): void {
    if (!this.refreshInFlight) {
      return
    }
    this.refreshInFlight = false
    this.refreshStartedAtMs = 0
    this.notifyRefreshEndListeners()
    this.notifyCredentialListeners()
  }

  isRefreshingCredentials(): boolean {
    if (!this.refreshInFlight) {
      return false
    }
    const elapsed = this.nowMs() - this.refreshStartedAtMs
    if (elapsed >= REFRESH_IN_FLIGHT_TTL_MS || elapsed < -REFRESH_IN_FLIGHT_TTL_MS) {
      this.refreshInFlight = false
      this.refreshStartedAtMs = 0
      return false
    }
    return true
  }

  waitForFreshCredentials(options: WaitForFreshCredentialsOptions = {}): Promise<boolean> {
    const {
      staleAccessToken = null,
      staleClientToken = null,
      requireClientToken = false,
      waitForClientTokenMs,
      timeoutMs = 8_000,
      signal
    } = options

    const isAccessReady = (): boolean =>
      this.isAccessTokenUsable() && (!staleAccessToken || this.accessToken !== staleAccessToken)

    const isClientReady = (): boolean =>
      this.isClientTokenUsable() && (!staleClientToken || this.clientToken !== staleClientToken)

    const isSatisfied = (): boolean => {
      if (!isAccessReady()) {
        return false
      }
      if (requireClientToken && !isClientReady()) {
        return false
      }
      return true
    }

    if (signal?.aborted) {
      const err = new Error('Credential wait aborted')
      err.name = 'AbortError'
      return Promise.reject(err)
    }

    // If access token is already usable and we only want a brief cold-boot grace wait for
    // client-token (non-mandatory), wait up to waitForClientTokenMs and resolve true even if
    // client-token doesn't arrive in time.
    const clientOnlyGraceWait =
      !requireClientToken &&
      typeof waitForClientTokenMs === 'number' &&
      waitForClientTokenMs > 0 &&
      isAccessReady() &&
      !isClientReady()

    if (isSatisfied() && !clientOnlyGraceWait) {
      return Promise.resolve(true)
    }

    const effectiveTimeoutMs = clientOnlyGraceWait ? waitForClientTokenMs : Math.max(0, timeoutMs)
    if (effectiveTimeoutMs <= 0) {
      return Promise.resolve(isSatisfied() || clientOnlyGraceWait)
    }

    return new Promise<boolean>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let unsubCreds: (() => void) | null = null
      let unsubRefreshEnd: (() => void) | null = null
      let unsubReset: (() => void) | null = null

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        unsubCreds?.()
        unsubCreds = null
        unsubRefreshEnd?.()
        unsubRefreshEnd = null
        unsubReset?.()
        unsubReset = null
        signal?.removeEventListener('abort', onAbort)
      }

      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        cleanup()
        resolve(value)
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        cleanup()
        const err = new Error('Credential wait aborted')
        err.name = 'AbortError'
        reject(err)
      }

      const check = () => {
        if (clientOnlyGraceWait) {
          if (!isAccessReady()) {
            finish(false)
            return
          }
          if (isClientReady()) {
            finish(true)
          }
          return
        }
        if (isSatisfied()) {
          finish(true)
        }
      }

      const onRefreshEnd = () => {
        finish(clientOnlyGraceWait ? isAccessReady() : isSatisfied())
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      unsubCreds = this.subscribeCredentials(check)
      this.refreshEndListeners.add(onRefreshEnd)
      unsubRefreshEnd = () => {
        this.refreshEndListeners.delete(onRefreshEnd)
      }
      unsubReset = this.subscribeReset(() => {
        finish(false)
      })

      check()
      if (!settled) {
        timer = setTimeout(() => {
          finish(clientOnlyGraceWait ? isAccessReady() : isSatisfied())
        }, effectiveTimeoutMs)
        timer.unref?.()
      }
    })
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
      accessTokenExpiresAtServerMs: this.accessTokenExpiresAtServerMs,
      userAgent: this.userAgent,
      clientToken: this.clientToken,
      clientTokenExpiresAtLocalMs: this.clientTokenExpiresAtLocalMs,
      appVersion: this.appVersion,
      acceptLanguage: this.acceptLanguage,
      spclientOrigin: this.spclientOrigin,
      localDeviceId: this.localDeviceId,
      localDeviceIdPrefix: this.localDeviceIdPrefix
    }
  }

  buildSpotifyHeaders(options?: { contentType?: string; accept?: string }): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: options?.accept ?? 'application/json',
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
    if (this.clientToken && this.isClientTokenUsable(0)) {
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

  subscribeCredentials(listener: CredentialsListener): () => void {
    this.credentialListeners.add(listener)
    return () => {
      this.credentialListeners.delete(listener)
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
      this.accessToken = null
      this.accessTokenExpiresAtServerMs = null
      this.accessTokenSource = null
      this.accessTokenClockOffsetFallbackMs = null
      this.hasEverHadToken = false
      this.rejectedAccessTokens.clear()
      this.supersededAccessTokens.clear()
      this.rejectedClientTokens.clear()
      this.supersededClientTokens.clear()
      this.controllerDeviceId = randomBytes(20).toString('hex')
    }
    this.clientToken = null
    this.clientTokenExpiresAtLocalMs = null
    this.clientTokenSource = null
    this.refreshInFlight = false
    this.refreshStartedAtMs = 0
    this.appVersion = null
    this.acceptLanguage = null
    this.spclientOrigin = DEFAULT_SPCLIENT_ORIGIN
    this.localDeviceId = null
    this.localDeviceIdPrefix = null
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
