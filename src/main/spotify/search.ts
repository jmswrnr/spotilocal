import type {
  ApplicationState,
  SpotilocalArtist,
  SpotilocalSearchResponse,
  SpotilocalSearchTrack
} from '@shared/types/state'
import { logger } from '../logger'
import { applicationStore } from '../state'
import {
  cancelResponseBody,
  monotonicNow,
  parseUpstreamRetryAfterMs,
  readBoundedResponseText,
  resolveSpotifyFetch,
  sanitizeAuthErrorBodySnippet,
  SpotifyApiError,
  type SpotifyFetchImpl
} from './api-error'
import { parseCoverArtSources, parseV2ContentRatingExplicit } from './api-handlers'
import { isSafeSpotifyKey } from './image-url'
import { spotifySession, type SpotifySessionStore } from './session'

export const PATHFINDER_QUERY_URL = 'https://api-partner.spotify.com/pathfinder/v2/query'
export const SEARCH_TRACKS_OPERATION = 'searchTracks'
export const SEARCH_TRACKS_HASH = 'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751'

export const MAX_SEARCH_QUERY_LENGTH = 200
export const DEFAULT_SEARCH_LIMIT = 10
export const MIN_SEARCH_LIMIT = 1
export const MAX_SEARCH_LIMIT = 50
export const MAX_SEARCH_OFFSET = 1_000

const SEARCH_TIMEOUT_MS = 10_000
const MAX_SEARCH_RESPONSE_BYTES = 2 * 1024 * 1024 // 2 MB
const MAX_AUTH_ERROR_BODY_BYTES = 4 * 1024
const COLD_CLIENT_TOKEN_WAIT_MS = 2_500
const AUTH_REFRESH_WAIT_MS = 8_000
const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 100
const MAX_IN_FLIGHT_SEARCHES = 16
const NON_NEGATIVE_INT_RE = /^\d+$/

export type ValidatedSearchQuery = {
  query: string
  limit: number
  offset: number
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

export const validateSearchQueryParams = (raw: {
  q?: unknown
  limit?: unknown
  offset?: unknown
}): ValidatedSearchQuery => {
  if (typeof raw.q !== 'string') {
    throw new SpotifyApiError(400, 'invalid_request', 'Missing or invalid query parameter: q')
  }
  const query = raw.q.trim()
  if (!query) {
    throw new SpotifyApiError(400, 'invalid_request', 'Query parameter q must not be empty')
  }
  if (query.length > MAX_SEARCH_QUERY_LENGTH) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      `Query parameter q must be at most ${MAX_SEARCH_QUERY_LENGTH} characters`
    )
  }

  let limit = DEFAULT_SEARCH_LIMIT
  if (raw.limit !== undefined && raw.limit !== '') {
    if (typeof raw.limit !== 'string' || !NON_NEGATIVE_INT_RE.test(raw.limit.trim())) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter limit must be an integer between ${MIN_SEARCH_LIMIT} and ${MAX_SEARCH_LIMIT}`
      )
    }
    const parsedLimit = Number.parseInt(raw.limit.trim(), 10)
    if (parsedLimit < MIN_SEARCH_LIMIT || parsedLimit > MAX_SEARCH_LIMIT) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter limit must be between ${MIN_SEARCH_LIMIT} and ${MAX_SEARCH_LIMIT}`
      )
    }
    limit = parsedLimit
  }

  let offset = 0
  if (raw.offset !== undefined && raw.offset !== '') {
    if (typeof raw.offset !== 'string' || !NON_NEGATIVE_INT_RE.test(raw.offset.trim())) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter offset must be an integer between 0 and ${MAX_SEARCH_OFFSET}`
      )
    }
    const parsedOffset = Number.parseInt(raw.offset.trim(), 10)
    if (parsedOffset < 0 || parsedOffset > MAX_SEARCH_OFFSET) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter offset must be between 0 and ${MAX_SEARCH_OFFSET}`
      )
    }
    offset = parsedOffset
  }

  return { query, limit, offset }
}

const normalizeSearchTrack = (rawEntry: unknown): SpotilocalSearchTrack | null => {
  if (!isRecord(rawEntry)) {
    return null
  }
  const wrapped = isRecord(rawEntry.item) ? rawEntry.item : rawEntry
  const data = isRecord(wrapped.data) ? wrapped.data : wrapped
  if (!isRecord(data)) {
    return null
  }
  if (typeof data.__typename === 'string' && data.__typename !== 'Track') {
    return null
  }
  const uri = data.uri
  if (!isSafeSpotifyKey(uri) || !uri.startsWith('spotify:track:')) {
    return null
  }

  const name = typeof data.name === 'string' ? data.name : ''
  const rawDuration = isRecord(data.duration) ? data.duration.totalMilliseconds : undefined
  const durationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
      ? Math.round(rawDuration)
      : null

  const rawExplicit = isRecord(data.contentRating)
    ? parseV2ContentRatingExplicit(data.contentRating.label)
    : undefined
  const isExplicit = rawExplicit === undefined ? null : rawExplicit

  const rawAlbum = isRecord(data.albumOfTrack) ? data.albumOfTrack : null
  const albumUri =
    rawAlbum && isSafeSpotifyKey(rawAlbum.uri) && rawAlbum.uri.startsWith('spotify:album:')
      ? rawAlbum.uri
      : null
  const albumName = rawAlbum && typeof rawAlbum.name === 'string' ? rawAlbum.name : ''
  const albumImages =
    rawAlbum && isRecord(rawAlbum.coverArt) ? parseCoverArtSources(rawAlbum.coverArt.sources) : null

  const artists: SpotilocalArtist[] = []
  const artistItems =
    isRecord(data.artists) && Array.isArray(data.artists.items) ? data.artists.items : []
  for (const rawArtist of artistItems) {
    if (!isRecord(rawArtist)) {
      continue
    }
    const artistName =
      isRecord(rawArtist.profile) && typeof rawArtist.profile.name === 'string'
        ? rawArtist.profile.name
        : typeof rawArtist.name === 'string'
          ? rawArtist.name
          : ''
    if (!artistName) {
      continue
    }
    const artistUri =
      isSafeSpotifyKey(rawArtist.uri) && rawArtist.uri.startsWith('spotify:artist:')
        ? rawArtist.uri
        : null
    artists.push({ name: artistName, uri: artistUri })
  }

  const isPlayable =
    isRecord(data.playability) && typeof data.playability.playable === 'boolean'
      ? data.playability.playable
      : null

  return {
    type: 'track',
    uri,
    name,
    durationMs,
    isLocal: false,
    isExplicit,
    canvas: null,
    images: null,
    album: {
      uri: albumUri,
      name: albumName,
      images: albumImages
    },
    artists,
    isPlayable
  }
}

const isPersistedQueryNotFoundError = (errors: unknown[]): boolean =>
  errors.some((entry) => {
    if (!isRecord(entry)) {
      return false
    }
    const message = typeof entry.message === 'string' ? entry.message : ''
    const extCode =
      isRecord(entry.extensions) && typeof entry.extensions.code === 'string'
        ? entry.extensions.code
        : ''
    return (
      extCode.toUpperCase().includes('PERSISTED_QUERY_NOT_FOUND') ||
      /persistedquerynotfound|persisted query not found/i.test(message)
    )
  })

type CacheEntry = {
  value: SpotilocalSearchResponse
  expiresAt: number
}

type InFlightSearch = {
  controller: AbortController
  promise: Promise<SpotilocalSearchResponse>
  waiters: number
}

const raceWithAbortSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    const err = new Error('Search request aborted')
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Search request aborted')
      err.name = 'AbortError'
      reject(err)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

type SearchStoreSnapshot = Pick<ApplicationState, 'isLoggedIn'> & {
  userSettings?: Pick<ApplicationState['userSettings'], 'allowSearch'>
}

export class SpotifySearchClient {
  private readonly cache = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, InFlightSearch>()
  private readonly trackResolvedListeners = new Set<
    (tracks: readonly SpotilocalSearchTrack[]) => void
  >()
  private retryAfterUntil = 0
  private generation = 0
  private waitedColdClientTokenForAccessToken: string | null = null

  constructor(
    private readonly session: SpotifySessionStore = spotifySession,
    private readonly fetchImpl?: SpotifyFetchImpl,
    private readonly getState: () => SearchStoreSnapshot = () => applicationStore.getState(),
    private readonly nowMs: () => number = () => monotonicNow(),
    private readonly authWaitTimeoutMs: number = AUTH_REFRESH_WAIT_MS,
    private readonly coldClientTokenWaitMs: number = COLD_CLIENT_TOKEN_WAIT_MS
  ) {}

  onTracksResolved(listener: (tracks: readonly SpotilocalSearchTrack[]) => void): () => void {
    this.trackResolvedListeners.add(listener)
    return () => {
      this.trackResolvedListeners.delete(listener)
    }
  }

  private throwResetError(): never {
    const state = this.getState()
    if (state.userSettings?.allowSearch === false) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Catalog search is disabled in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }
    throw new SpotifyApiError(503, 'session_not_ready', 'Spotify search session was reset')
  }

  reset(): void {
    this.generation += 1
    this.retryAfterUntil = 0
    this.waitedColdClientTokenForAccessToken = null
    this.cache.clear()
    for (const entry of [...this.inFlight.values()]) {
      try {
        entry.controller.abort()
      } catch {
        // Ignore abort errors.
      }
    }
    this.inFlight.clear()
  }

  async search(
    rawParams: { q?: unknown; limit?: unknown; offset?: unknown },
    options?: { signal?: AbortSignal }
  ): Promise<SpotilocalSearchResponse> {
    const validated = validateSearchQueryParams(rawParams)
    const state = this.getState()
    if (state.userSettings?.allowSearch === false) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Catalog search is disabled in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }
    const snap = this.session.getSnapshot()
    const canWaitForCredentials =
      state.isLoggedIn === true &&
      (Boolean(snap.accessToken) ||
        this.session.isRefreshingCredentials() ||
        this.session.hasEverHadAccessToken())
    if (!canWaitForCredentials) {
      throw new SpotifyApiError(
        503,
        'session_not_ready',
        'Spotify session credentials are not ready yet'
      )
    }

    if (options?.signal?.aborted) {
      const err = new Error('Search request aborted')
      err.name = 'AbortError'
      throw err
    }

    const cacheKey = `${validated.query.toLowerCase()}\0${validated.limit}\0${validated.offset}`
    const now = this.nowMs()
    const cached = this.cache.get(cacheKey)
    if (cached) {
      if (cached.expiresAt > now) {
        // Refresh LRU order and echo the current caller's exact trimmed query casing.
        this.cache.delete(cacheKey)
        this.cache.set(cacheKey, cached)
        return { ...cached.value, query: validated.query }
      }
      this.cache.delete(cacheKey)
    }

    if (this.retryAfterUntil > now) {
      const remainingMs = Math.max(1_000, Math.ceil(this.retryAfterUntil - now))
      throw new SpotifyApiError(429, 'rate_limited', 'Spotify search rate limit is active', {
        retryAfterMs: remainingMs
      })
    }

    let active = this.inFlight.get(cacheKey)
    if (!active || active.controller.signal.aborted) {
      if (active && this.inFlight.get(cacheKey) === active) {
        this.inFlight.delete(cacheKey)
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT_SEARCHES) {
        throw new SpotifyApiError(429, 'rate_limited', 'Too many concurrent catalog searches', {
          retryAfterMs: 1_000
        })
      }
      const controller = new AbortController()
      const gen = this.generation
      const promise = this.fetchTracksFromPathfinder(validated, controller, gen).finally(() => {
        if (this.inFlight.get(cacheKey)?.promise === promise) {
          this.inFlight.delete(cacheKey)
        }
      })
      active = { controller, promise, waiters: 0 }
      this.inFlight.set(cacheKey, active)
    }

    active.waiters += 1
    let released = false
    const releaseWaiter = (abortedByCaller: boolean) => {
      if (released) return
      released = true
      active!.waiters = Math.max(0, active!.waiters - 1)
      if (abortedByCaller && active!.waiters === 0) {
        if (this.inFlight.get(cacheKey) === active) {
          this.inFlight.delete(cacheKey)
        }
        try {
          active!.controller.abort()
        } catch {
          // Ignore abort errors.
        }
      }
    }

    const onCallerAbort = () => releaseWaiter(true)
    options?.signal?.addEventListener('abort', onCallerAbort, { once: true })
    if (options?.signal?.aborted) {
      active.promise.catch(() => {})
      releaseWaiter(true)
      options.signal.removeEventListener('abort', onCallerAbort)
      const err = new Error('Search request aborted')
      err.name = 'AbortError'
      throw err
    }
    try {
      const result = await raceWithAbortSignal(active.promise, options?.signal)
      return { ...result, query: validated.query }
    } finally {
      options?.signal?.removeEventListener('abort', onCallerAbort)
      releaseWaiter(Boolean(options?.signal?.aborted))
    }
  }

  private setCache(key: string, value: SpotilocalSearchResponse): void {
    if (this.cache.has(key)) {
      this.cache.delete(key)
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey)
      }
    }
    this.cache.set(key, { value, expiresAt: this.nowMs() + CACHE_TTL_MS })
  }

  private shouldWaitForCredentials(): boolean {
    if (!this.session.isAccessTokenUsable() || this.session.isRefreshingCredentials()) {
      return true
    }
    if (!this.session.isClientTokenUsable()) {
      const snap = this.session.getSnapshot()
      if (snap.clientToken !== null) {
        return true
      }
      if (
        this.coldClientTokenWaitMs > 0 &&
        snap.accessToken !== null &&
        this.waitedColdClientTokenForAccessToken !== snap.accessToken &&
        this.session.hasAuthRecoveryHandler()
      ) {
        return true
      }
    }
    return false
  }

  private async ensureCredentialsBeforeSearch(
    controller: AbortController,
    expectedGen: number
  ): Promise<void> {
    if (!this.session.isAccessTokenUsable() || this.session.isRefreshingCredentials()) {
      const recoveryActive =
        this.session.isRefreshingCredentials() || this.session.requestAuthRecovery()
      if (recoveryActive) {
        const ready = await this.session.waitForFreshCredentials({
          timeoutMs: this.authWaitTimeoutMs,
          signal: controller.signal
        })
        if (this.generation !== expectedGen) {
          this.throwResetError()
        }
        if (!ready && !this.session.isAccessTokenUsable(0)) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Spotify session credentials are not ready yet'
          )
        }
      } else if (!this.session.isAccessTokenUsable(0)) {
        throw new SpotifyApiError(
          503,
          'session_not_ready',
          'Spotify session credentials are not ready yet'
        )
      }
    }

    const snap = this.session.getSnapshot()
    if (!this.session.isClientTokenUsable()) {
      const hasExpiredClientToken = snap.clientToken !== null
      if (hasExpiredClientToken) {
        this.session.markClientTokenRejected(snap.clientToken)
        const recoveryActive =
          this.session.isRefreshingCredentials() || this.session.requestAuthRecovery()
        if (recoveryActive) {
          await this.session.waitForFreshCredentials({
            staleClientToken: snap.clientToken,
            requireClientToken: true,
            timeoutMs: this.authWaitTimeoutMs,
            signal: controller.signal
          })
        }
      } else if (
        this.coldClientTokenWaitMs > 0 &&
        snap.accessToken !== null &&
        this.waitedColdClientTokenForAccessToken !== snap.accessToken &&
        (this.session.isRefreshingCredentials() || this.session.hasAuthRecoveryHandler())
      ) {
        this.waitedColdClientTokenForAccessToken = snap.accessToken
        await this.session.waitForFreshCredentials({
          waitForClientTokenMs: this.coldClientTokenWaitMs,
          signal: controller.signal
        })
      }
      if (this.generation !== expectedGen) {
        this.throwResetError()
      }
    }
  }

  private async fetchTracksFromPathfinder(
    params: ValidatedSearchQuery,
    controller: AbortController,
    expectedGen: number
  ): Promise<SpotilocalSearchResponse> {
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, SEARCH_TIMEOUT_MS)
    timer.unref?.()

    const payload = {
      operationName: SEARCH_TRACKS_OPERATION,
      variables: {
        searchTerm: params.query,
        offset: params.offset,
        limit: params.limit
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: SEARCH_TRACKS_HASH
        }
      }
    }

    let bodyText: string | null = null
    try {
      const fetchFn = resolveSpotifyFetch(this.fetchImpl)

      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt === 0 && this.shouldWaitForCredentials()) {
          await this.ensureCredentialsBeforeSearch(controller, expectedGen)
        }
        if (this.generation !== expectedGen) {
          this.throwResetError()
        }
        const usedSnap = this.session.getSnapshot()
        if (!usedSnap.accessToken) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Spotify session credentials are not ready yet'
          )
        }

        const response = await fetchFn(PATHFINDER_QUERY_URL, {
          method: 'POST',
          headers: this.session.buildSpotifyHeaders({ contentType: 'application/json' }),
          body: JSON.stringify(payload),
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal
        })

        if (this.generation !== expectedGen) {
          cancelResponseBody(response)
          this.throwResetError()
        }

        if (response.status >= 300 && response.status < 400) {
          cancelResponseBody(response)
          throw new SpotifyApiError(
            502,
            'upstream_error',
            `Spotify catalog search returned unexpected redirect (${response.status})`,
            { upstreamStatus: response.status }
          )
        }

        if (response.status === 429) {
          const retryAfterMs = parseUpstreamRetryAfterMs(
            response.headers?.get?.('retry-after') ?? null
          )
          cancelResponseBody(response)
          if (this.generation === expectedGen) {
            this.retryAfterUntil = this.nowMs() + retryAfterMs
          }
          throw new SpotifyApiError(429, 'rate_limited', 'Spotify rate limited catalog search', {
            retryAfterMs,
            upstreamStatus: 429
          })
        }

        if (response.status === 401 || response.status === 403) {
          const rawErrBody = await readBoundedResponseText(
            response,
            MAX_AUTH_ERROR_BODY_BYTES
          ).catch(() => null)
          if (this.generation !== expectedGen) {
            this.throwResetError()
          }
          const snippet = sanitizeAuthErrorBodySnippet(rawErrBody)
          logger.warn(
            'spotify-search',
            `Pathfinder search returned HTTP ${response.status} (attempt ${attempt + 1})`,
            {
              hasClientToken: Boolean(usedSnap.clientToken),
              accessTokenUsable: this.session.isAccessTokenUsable(0),
              ...(snippet ? { body: snippet } : {})
            }
          )

          const clientTokenRejectedInBody =
            response.status === 403 && /client[-_\s]?token|invalid.*client/i.test(rawErrBody ?? '')

          const shouldRetryAuth =
            attempt === 0 &&
            (response.status === 401 ||
              !usedSnap.clientToken ||
              !this.session.isClientTokenUsable() ||
              clientTokenRejectedInBody)

          if (shouldRetryAuth) {
            const isClientOnly403 = response.status === 403
            if (!isClientOnly403) {
              this.session.markAccessTokenRejected(usedSnap.accessToken)
            } else if (usedSnap.clientToken) {
              this.session.markClientTokenRejected(usedSnap.clientToken)
            }

            const alreadyRotated = isClientOnly403
              ? this.session.isClientTokenUsable() &&
                this.session.getSnapshot().clientToken !== usedSnap.clientToken
              : this.session.isAccessTokenUsable() &&
                this.session.getSnapshot().accessToken !== usedSnap.accessToken

            if (alreadyRotated) {
              continue
            }

            const triggered = this.session.requestAuthRecovery()
            if (triggered || this.session.isRefreshingCredentials()) {
              const refreshed = await this.session.waitForFreshCredentials({
                staleAccessToken: isClientOnly403 ? null : usedSnap.accessToken,
                staleClientToken: isClientOnly403 ? usedSnap.clientToken : null,
                requireClientToken: isClientOnly403,
                timeoutMs: this.authWaitTimeoutMs,
                signal: controller.signal
              })
              if (this.generation !== expectedGen) {
                this.throwResetError()
              }
              if (refreshed) {
                continue
              }
            }
          } else if (response.status === 401) {
            this.session.markAccessTokenRejected(usedSnap.accessToken)
          } else if (response.status === 403 && usedSnap.clientToken && clientTokenRejectedInBody) {
            this.session.markClientTokenRejected(usedSnap.clientToken)
          }

          throw new SpotifyApiError(
            502,
            'upstream_auth_error',
            `Spotify rejected catalog search authorization (HTTP ${response.status})`,
            { upstreamStatus: response.status }
          )
        }

        if (!response.ok) {
          cancelResponseBody(response)
          throw new SpotifyApiError(
            502,
            'upstream_error',
            `Spotify catalog search returned HTTP ${response.status}`,
            { upstreamStatus: response.status }
          )
        }

        bodyText = await readBoundedResponseText(response, MAX_SEARCH_RESPONSE_BYTES)
        break
      }
    } catch (error) {
      if (error instanceof SpotifyApiError) {
        throw error
      }
      if (timedOut) {
        throw new SpotifyApiError(504, 'upstream_timeout', 'Spotify catalog search timed out')
      }
      if (this.generation !== expectedGen) {
        this.throwResetError()
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        const abortErr = new Error('Search request aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      logger.warn('spotify-search', 'Pathfinder search network error', error)
      throw new SpotifyApiError(502, 'upstream_error', 'Failed to reach Spotify catalog search')
    } finally {
      clearTimeout(timer)
    }

    if (this.generation !== expectedGen) {
      this.throwResetError()
    }

    if (bodyText === null) {
      throw new SpotifyApiError(
        502,
        'upstream_error',
        'Spotify catalog search response exceeded size limit'
      )
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(bodyText)
    } catch {
      throw new SpotifyApiError(
        502,
        'upstream_error',
        'Spotify catalog search returned invalid JSON'
      )
    }

    if (!isRecord(parsed)) {
      throw new SpotifyApiError(
        502,
        'upstream_error',
        'Spotify catalog search returned unexpected response shape'
      )
    }

    const errors = Array.isArray(parsed.errors) ? parsed.errors : []
    if (errors.length > 0 && isPersistedQueryNotFoundError(errors)) {
      logger.warn(
        'spotify-search',
        `Spotify rejected persisted searchTracks hash (${SEARCH_TRACKS_HASH.slice(0, 12)}...); update SEARCH_TRACKS_HASH`
      )
      throw new SpotifyApiError(
        502,
        'search_unavailable',
        'Spotify catalog search query hash is no longer accepted by Spotify'
      )
    }

    const data = isRecord(parsed.data) ? parsed.data : null
    const searchV2 = data && isRecord(data.searchV2) ? data.searchV2 : null
    const tracksV2 = searchV2 && isRecord(searchV2.tracksV2) ? searchV2.tracksV2 : null
    if (!tracksV2) {
      throw new SpotifyApiError(
        502,
        'upstream_error',
        'Spotify catalog search response did not include tracksV2'
      )
    }

    const rawItems = Array.isArray(tracksV2.items) ? tracksV2.items : []
    const items: SpotilocalSearchTrack[] = []
    for (const entry of rawItems) {
      const track = normalizeSearchTrack(entry)
      if (track) {
        items.push(track)
      }
    }

    const total =
      typeof tracksV2.totalCount === 'number' &&
      Number.isFinite(tracksV2.totalCount) &&
      tracksV2.totalCount >= 0
        ? Math.round(tracksV2.totalCount)
        : items.length

    const pagingInfo = isRecord(tracksV2.pagingInfo) ? tracksV2.pagingInfo : null
    let hasMore: boolean
    if (pagingInfo && Object.hasOwn(pagingInfo, 'nextOffset')) {
      hasMore =
        typeof pagingInfo.nextOffset === 'number' &&
        Number.isFinite(pagingInfo.nextOffset) &&
        pagingInfo.nextOffset > params.offset &&
        pagingInfo.nextOffset <= MAX_SEARCH_OFFSET
    } else {
      hasMore =
        rawItems.length > 0 &&
        params.offset + rawItems.length < total &&
        params.offset + rawItems.length <= MAX_SEARCH_OFFSET
    }

    const result: SpotilocalSearchResponse = {
      query: params.query,
      offset: params.offset,
      limit: params.limit,
      total,
      hasMore,
      items
    }

    if (this.generation === expectedGen && errors.length === 0) {
      const cacheKey = `${params.query.toLowerCase()}\0${params.limit}\0${params.offset}`
      this.setCache(cacheKey, result)
      for (const listener of [...this.trackResolvedListeners]) {
        try {
          listener(items)
        } catch {
          // Isolate subscriber errors.
        }
      }
    }

    return result
  }
}

export const spotifySearchClient = new SpotifySearchClient()
spotifySession.subscribeReset(() => {
  spotifySearchClient.reset()
})
