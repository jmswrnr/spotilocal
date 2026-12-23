import type {
  ApplicationState,
  SpotilocalAlbumMeta,
  SpotilocalArtistMeta,
  SpotilocalCanvasMeta,
  SpotilocalColorSet,
  SpotilocalContextMeta,
  SpotilocalLookupMetaField,
  SpotilocalLyrics,
  SpotilocalSearchTrack,
  SpotilocalTrackAudioMeta,
  SpotilocalTrackCatalogMeta,
  SpotilocalTrackGenre,
  SpotilocalTrackStatsMeta,
  SpotilocalVisualAsset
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
import { parseCoverArtSources } from './api-handlers'
import { isSafeSpotifyKey, isSyntheticTrack } from './image-url'
import { ExtendedMetadataCache, extendedMetadataCache } from './extended-metadata/cache'
import {
  decodeAlbumV4,
  decodeAudioAttributesV2,
  decodeBatchedExtensionResponse,
  decodeBeats,
  decodeCanvasV1,
  decodeConsumptionExperience,
  decodeIdentityTrait,
  decodeListMetadataV2,
  decodePublishingMetadata,
  decodeReputationTrait,
  decodeThreeBandWaveforms,
  decodeTrackDescriptors,
  decodeTrackV4,
  decodeVisualIdentity,
  decodeVocalActivity,
  EXT_ALBUM_V4,
  EXT_AUDIO_ATTRIBUTES_V2,
  EXT_BEATS,
  EXT_CANVAS_V1,
  EXT_CONSUMPTION_EXPERIENCE_TRAIT,
  EXT_IDENTITY_TRAIT,
  EXT_LIST_METADATA_V2,
  EXT_ON_PLATFORM_REPUTATION_TRAIT,
  EXT_PUBLISHING_METADATA_TRAIT,
  EXT_THREEBAND_WAVEFORMS,
  EXT_TRACK_DESCRIPTOR,
  EXT_TRACK_V4,
  EXT_VISUAL_IDENTITY_TRAIT,
  EXT_VOCAL_ACTIVITY,
  type DecodedTrackV4,
  type RawExtensionItem,
  type SpotilocalBeatsWire,
  type SpotilocalVocalsWire,
  type SpotilocalWaveformWire
} from './extended-metadata/decoders'
import { spotifySearchClient } from './search'
import { spotifySession, type SpotifySessionStore } from './session'

const EXTENDED_METADATA_PATH = '/extended-metadata/v0/extended-metadata'
const STANDARD_TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]+$/
const STANDARD_ALBUM_URI_RE = /^spotify:album:[A-Za-z0-9]+$/
const STANDARD_ARTIST_URI_RE = /^spotify:artist:[A-Za-z0-9]+$/
const POSITIVE_INT_RE = /^\d+$/
const LOOKUP_TIMEOUT_MS = 10_000
const AUTH_REFRESH_WAIT_MS = 8_000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024 // 8 MB
const MAX_AUTH_ERROR_BODY_BYTES = 4 * 1024
const MAX_IN_FLIGHT_LOOKUPS = 16
const CACHE_TTL_MS = 60_000
const MAX_CACHE_ENTRIES = 100
const MIN_WAVEFORM_BINS = 1
const MAX_WAVEFORM_BINS = 4_096

const ALL_LOOKUP_META_FIELDS: readonly SpotilocalLookupMetaField[] = [
  'colors',
  'widescreen',
  'canvas',
  'audio',
  'stats',
  'genres',
  'catalog',
  'waveform',
  'beats',
  'vocals',
  'lyrics',
  'album',
  'artist'
] as const

const VALID_LOOKUP_META_FIELD_SET = new Set<string>(ALL_LOOKUP_META_FIELDS)

const ALBUM_EXTENSION_KINDS = [
  EXT_ALBUM_V4,
  EXT_IDENTITY_TRAIT,
  EXT_CONSUMPTION_EXPERIENCE_TRAIT,
  EXT_PUBLISHING_METADATA_TRAIT,
  EXT_LIST_METADATA_V2
] as const

const ARTIST_EXTENSION_KINDS = [
  EXT_IDENTITY_TRAIT,
  EXT_VISUAL_IDENTITY_TRAIT,
  EXT_ON_PLATFORM_REPUTATION_TRAIT
] as const

export type ValidatedLookupQuery = {
  uri: string
  metaFields: ReadonlySet<SpotilocalLookupMetaField> | null
  waveformBins: number | null
}

export type WireLookupTrackMeta = {
  colors?: SpotilocalColorSet | null
  widescreen?: SpotilocalVisualAsset | null
  canvas?: SpotilocalCanvasMeta | null
  audio?: SpotilocalTrackAudioMeta | null
  stats?: SpotilocalTrackStatsMeta | null
  genres?: SpotilocalTrackGenre[] | null
  catalog?: SpotilocalTrackCatalogMeta | null
  waveform?: SpotilocalWaveformWire | null
  beats?: SpotilocalBeatsWire | null
  vocals?: SpotilocalVocalsWire | null
  lyrics?: SpotilocalLyrics | null
}

export type WireLookupMeta = {
  tracks: Record<string, WireLookupTrackMeta>
  albums: Record<string, SpotilocalAlbumMeta | null>
  artists: Record<string, SpotilocalArtistMeta | null>
  contexts: Record<string, SpotilocalContextMeta | null>
}

export type WireLookupResponse = {
  item: SpotilocalSearchTrack
  meta?: WireLookupMeta
}

export const validateLookupQueryParams = (raw: {
  uri?: unknown
  meta?: unknown
  waveformBins?: unknown
}): ValidatedLookupQuery => {
  if (typeof raw.uri !== 'string') {
    throw new SpotifyApiError(400, 'invalid_request', 'Missing or invalid query parameter: uri')
  }
  const uri = raw.uri.trim()
  if (!STANDARD_TRACK_URI_RE.test(uri)) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      'Query parameter uri must be a valid Spotify track URI (spotify:track:<id>)'
    )
  }

  let metaFields: Set<SpotilocalLookupMetaField> | null = null
  if (raw.meta !== undefined && raw.meta !== '') {
    if (typeof raw.meta !== 'string') {
      throw new SpotifyApiError(400, 'invalid_request', 'Query parameter meta must be a string')
    }
    const trimmed = raw.meta.trim().toLowerCase()
    if (trimmed === '' || trimmed === 'false' || trimmed === '0') {
      metaFields = null
    } else if (trimmed === 'all' || trimmed === 'true' || trimmed === '1') {
      metaFields = new Set<SpotilocalLookupMetaField>(ALL_LOOKUP_META_FIELDS)
    } else {
      const parsed = new Set<SpotilocalLookupMetaField>()
      for (const token of trimmed.split(',')) {
        const field = token.trim()
        if (!field || field.includes(':') || !VALID_LOOKUP_META_FIELD_SET.has(field)) {
          throw new SpotifyApiError(
            400,
            'invalid_request',
            `Invalid or unsupported lookup meta field: ${field || '(empty)'}`
          )
        }
        parsed.add(field as SpotilocalLookupMetaField)
      }
      if (parsed.size === 0) {
        throw new SpotifyApiError(400, 'invalid_request', 'Query parameter meta must not be empty')
      }
      metaFields = parsed
    }
  }

  let waveformBins: number | null = null
  if (raw.waveformBins !== undefined && raw.waveformBins !== '') {
    if (typeof raw.waveformBins !== 'string' || !POSITIVE_INT_RE.test(raw.waveformBins.trim())) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter waveformBins must be an integer between ${MIN_WAVEFORM_BINS} and ${MAX_WAVEFORM_BINS}`
      )
    }
    const parsedBins = Number.parseInt(raw.waveformBins.trim(), 10)
    if (parsedBins < MIN_WAVEFORM_BINS || parsedBins > MAX_WAVEFORM_BINS) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        `Query parameter waveformBins must be between ${MIN_WAVEFORM_BINS} and ${MAX_WAVEFORM_BINS}`
      )
    }
    waveformBins = parsedBins
  }

  return { uri, metaFields, waveformBins }
}

const raceWithAbortSignal = <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) {
    return promise
  }
  if (signal.aborted) {
    const err = new Error('Lookup request aborted')
    err.name = 'AbortError'
    return Promise.reject(err)
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const err = new Error('Lookup request aborted')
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

const readBoundedBytes = async (
  response: Response,
  maxBytes: number
): Promise<Uint8Array | null> => {
  const rawLength = response.headers?.get?.('content-length')
  if (rawLength !== null && rawLength !== undefined) {
    const parsedLength = Number(rawLength)
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      cancelResponseBody(response)
      return null
    }
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength <= maxBytes ? bytes : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    for (let result = await reader.read(); !result.done; result = await reader.read()) {
      const value = result.value
      if (!value || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

type EntityRequestEntry = {
  entityUri: string
  query: Array<{ extensionKind: number; etag: string }>
}

type InFlightLookup = {
  controller: AbortController
  promise: Promise<WireLookupResponse>
  waiters: number
}

type PlayabilityCacheEntry = {
  isPlayable: boolean
  expiresAt: number
}

type BaseLookupCacheEntry = {
  item: SpotilocalSearchTrack
  expiresAt: number
}

type LookupStoreSnapshot = Pick<ApplicationState, 'isLoggedIn' | 'trackMap'> & {
  userSettings?: Pick<ApplicationState['userSettings'], 'allowSearch' | 'allowExtraMetadata'>
}

export type TrackV4HydrateCallback = (entityUri: string, decoded: DecodedTrackV4) => void

export class SpotifyLookupService {
  private readonly playabilityCache = new Map<string, PlayabilityCacheEntry>()
  private readonly baseLookupCache = new Map<string, BaseLookupCacheEntry>()
  private readonly inFlight = new Map<string, InFlightLookup>()
  private onTrackV4Hydrated: TrackV4HydrateCallback | null = null
  private retryAfterUntil = 0
  private generation = 0

  constructor(
    private readonly session: SpotifySessionStore = spotifySession,
    private readonly cache: ExtendedMetadataCache = extendedMetadataCache,
    private readonly fetchImpl?: SpotifyFetchImpl,
    private readonly getState: () => LookupStoreSnapshot = () => applicationStore.getState(),
    private readonly nowMs: () => number = () => monotonicNow(),
    private readonly wallNowMs: () => number = () => Date.now(),
    private readonly authWaitTimeoutMs: number = AUTH_REFRESH_WAIT_MS
  ) {}

  setTrackV4HydrationCallback(handler: TrackV4HydrateCallback | null): void {
    this.onTrackV4Hydrated = handler
  }

  seedPlayability(tracks: readonly SpotilocalSearchTrack[]): void {
    const expiresAt = this.nowMs() + CACHE_TTL_MS
    for (const track of tracks) {
      if (
        track &&
        typeof track.uri === 'string' &&
        STANDARD_TRACK_URI_RE.test(track.uri) &&
        typeof track.isPlayable === 'boolean'
      ) {
        if (this.playabilityCache.has(track.uri)) {
          this.playabilityCache.delete(track.uri)
        } else if (this.playabilityCache.size >= MAX_CACHE_ENTRIES) {
          const oldest = this.playabilityCache.keys().next().value
          if (oldest !== undefined) {
            this.playabilityCache.delete(oldest)
          }
        }
        this.playabilityCache.set(track.uri, { isPlayable: track.isPlayable, expiresAt })
      }
    }
  }

  private getSeededPlayability(uri: string): boolean | null {
    const entry = this.playabilityCache.get(uri)
    if (!entry) {
      return null
    }
    const now = this.nowMs()
    if (entry.expiresAt <= now) {
      this.playabilityCache.delete(uri)
      return null
    }
    this.playabilityCache.delete(uri)
    this.playabilityCache.set(uri, entry)
    return entry.isPlayable
  }

  private getCachedBaseLookup(uri: string): SpotilocalSearchTrack | null {
    const entry = this.baseLookupCache.get(uri)
    if (!entry) {
      return null
    }
    if (entry.expiresAt <= this.nowMs()) {
      this.baseLookupCache.delete(uri)
      return null
    }
    this.baseLookupCache.delete(uri)
    this.baseLookupCache.set(uri, entry)
    return entry.item
  }

  private setCachedBaseLookup(uri: string, item: SpotilocalSearchTrack): void {
    if (this.baseLookupCache.has(uri)) {
      this.baseLookupCache.delete(uri)
    } else if (this.baseLookupCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = this.baseLookupCache.keys().next().value
      if (oldest !== undefined) {
        this.baseLookupCache.delete(oldest)
      }
    }
    this.baseLookupCache.set(uri, { item, expiresAt: this.nowMs() + CACHE_TTL_MS })
  }

  reset(): void {
    this.generation += 1
    this.retryAfterUntil = 0
    this.playabilityCache.clear()
    this.baseLookupCache.clear()
    for (const entry of [...this.inFlight.values()]) {
      try {
        entry.controller.abort()
      } catch {
        // Ignore abort errors.
      }
    }
    this.inFlight.clear()
  }

  private throwResetError(metaRequested: boolean): never {
    const state = this.getState()
    const allowExtraMetadata = state.userSettings?.allowExtraMetadata === true
    const allowSearch = state.userSettings?.allowSearch === true
    if (metaRequested && !allowExtraMetadata) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Track lookup metadata (?meta=) requires Allow fetching extra metadata in Spotilocal Preferences'
      )
    }
    if (!allowSearch && !allowExtraMetadata) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Track lookup requires Allow catalog search or Allow fetching extra metadata in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }
    throw new SpotifyApiError(503, 'session_not_ready', 'Spotify lookup session was reset')
  }

  async lookup(
    rawParams: { uri?: unknown; meta?: unknown; waveformBins?: unknown },
    options?: { signal?: AbortSignal }
  ): Promise<WireLookupResponse> {
    const validated = validateLookupQueryParams(rawParams)
    const state = this.getState()
    const allowSearch = state.userSettings?.allowSearch === true
    const allowExtraMetadata = state.userSettings?.allowExtraMetadata === true
    const metaRequested = validated.metaFields !== null

    if (metaRequested && !allowExtraMetadata) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Track lookup metadata (?meta=) requires Allow fetching extra metadata in Spotilocal Preferences'
      )
    }
    if (!allowSearch && !allowExtraMetadata) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Track lookup requires Allow catalog search or Allow fetching extra metadata in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }

    const snap = this.session.getSnapshot()
    const canProceedWithAuth =
      state.isLoggedIn === true &&
      (Boolean(snap.accessToken) ||
        this.session.isRefreshingCredentials() ||
        this.session.hasEverHadAccessToken())
    if (!canProceedWithAuth) {
      throw new SpotifyApiError(
        503,
        'session_not_ready',
        'Spotify session credentials are not ready yet'
      )
    }

    if (options?.signal?.aborted) {
      const err = new Error('Lookup request aborted')
      err.name = 'AbortError'
      throw err
    }

    if (!allowExtraMetadata && !metaRequested) {
      const cachedItem = this.getCachedBaseLookup(validated.uri)
      if (cachedItem) {
        const seededPlayable = this.getSeededPlayability(validated.uri)
        return {
          item: seededPlayable !== null ? { ...cachedItem, isPlayable: seededPlayable } : cachedItem
        }
      }
    }

    const metaKey = validated.metaFields ? Array.from(validated.metaFields).sort().join(',') : ''
    const dedupeKey = `${validated.uri}\0${metaKey}\0${validated.waveformBins ?? ''}\0${allowExtraMetadata ? 1 : 0}`

    let active = this.inFlight.get(dedupeKey)
    if (!active || active.controller.signal.aborted) {
      if (active && this.inFlight.get(dedupeKey) === active) {
        this.inFlight.delete(dedupeKey)
      }
      if (this.inFlight.size >= MAX_IN_FLIGHT_LOOKUPS) {
        throw new SpotifyApiError(429, 'rate_limited', 'Too many concurrent track lookups', {
          retryAfterMs: 1_000
        })
      }
      const controller = new AbortController()
      const gen = this.generation
      const promise = this.executeLookup(validated, allowExtraMetadata, controller, gen).finally(
        () => {
          if (this.inFlight.get(dedupeKey)?.promise === promise) {
            this.inFlight.delete(dedupeKey)
          }
        }
      )
      active = { controller, promise, waiters: 0 }
      this.inFlight.set(dedupeKey, active)
    }

    active.waiters += 1
    let released = false
    const releaseWaiter = (abortedByCaller: boolean) => {
      if (released) return
      released = true
      active!.waiters = Math.max(0, active!.waiters - 1)
      if (abortedByCaller && active!.waiters === 0) {
        if (this.inFlight.get(dedupeKey) === active) {
          this.inFlight.delete(dedupeKey)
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
      const err = new Error('Lookup request aborted')
      err.name = 'AbortError'
      throw err
    }
    try {
      return await raceWithAbortSignal(active.promise, options?.signal)
    } finally {
      options?.signal?.removeEventListener('abort', onCallerAbort)
      releaseWaiter(Boolean(options?.signal?.aborted))
    }
  }

  private buildTrackFromDecoded(
    uri: string,
    decoded: DecodedTrackV4
  ): SpotilocalSearchTrack | null {
    const info = decoded.lookupTrackInfo
    if (!info) {
      return null
    }
    const albumImages = parseCoverArtSources(info.album.images)
    const seededPlayable = this.getSeededPlayability(uri)
    const isPlayable = seededPlayable !== null ? seededPlayable : decoded.isPlayable
    return {
      type: 'track',
      uri,
      name: info.name,
      durationMs: info.durationMs,
      isLocal: false,
      isExplicit: info.explicit,
      canvas: null,
      images: null,
      album: {
        uri: info.album.uri,
        name: info.album.name,
        images: albumImages
      },
      artists: info.artists.map((a) => ({ uri: a.uri, name: a.name })),
      isPlayable
    }
  }

  private collectTrackKinds(fields: ReadonlySet<SpotilocalLookupMetaField>): number[] {
    const kinds = new Set<number>()
    if (fields.has('colors') || fields.has('widescreen')) kinds.add(EXT_VISUAL_IDENTITY_TRAIT)
    if (fields.has('canvas')) kinds.add(EXT_CANVAS_V1)
    if (fields.has('audio')) kinds.add(EXT_AUDIO_ATTRIBUTES_V2)
    if (fields.has('stats')) kinds.add(EXT_ON_PLATFORM_REPUTATION_TRAIT)
    if (fields.has('genres')) kinds.add(EXT_TRACK_DESCRIPTOR)
    if (fields.has('catalog')) {
      kinds.add(EXT_TRACK_V4)
      kinds.add(EXT_PUBLISHING_METADATA_TRAIT)
    }
    if (fields.has('waveform')) kinds.add(EXT_THREEBAND_WAVEFORMS)
    if (fields.has('beats')) kinds.add(EXT_BEATS)
    if (fields.has('vocals')) kinds.add(EXT_VOCAL_ACTIVITY)
    return Array.from(kinds)
  }

  private addNonFreshEntityKinds(
    targetMap: Map<string, Map<number, string>>,
    entityUri: string,
    kinds: readonly number[],
    now: number,
    options?: { forceEmptyEtag?: boolean }
  ): void {
    for (const kind of kinds) {
      const freshness = this.cache.getKindFreshness(entityUri, kind, now)
      if (freshness.isFresh && !options?.forceEmptyEtag) {
        continue
      }
      let kindMap = targetMap.get(entityUri)
      if (!kindMap) {
        kindMap = new Map()
        targetMap.set(entityUri, kindMap)
      }
      if (!kindMap.has(kind)) {
        kindMap.set(kind, options?.forceEmptyEtag ? '' : freshness.etag)
      }
    }
  }

  private toEntityRequestList(map: Map<string, Map<number, string>>): EntityRequestEntry[] {
    const out: EntityRequestEntry[] = []
    for (const [entityUri, kindMap] of map) {
      if (kindMap.size === 0) continue
      out.push({
        entityUri,
        query: Array.from(kindMap.entries()).map(([extensionKind, etag]) => ({
          extensionKind,
          etag
        }))
      })
    }
    return out
  }

  private async ensureCredentialsBeforeFetch(
    controller: AbortController,
    expectedGen: number,
    metaRequested: boolean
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
          this.throwResetError(metaRequested)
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
  }

  private async postExtendedMetadata(
    entityRequest: EntityRequestEntry[],
    controller: AbortController,
    expectedGen: number,
    metaRequested: boolean
  ): Promise<RawExtensionItem[]> {
    const now = this.nowMs()
    if (this.retryAfterUntil > now) {
      const remainingMs = Math.max(1_000, Math.ceil(this.retryAfterUntil - now))
      throw new SpotifyApiError(429, 'rate_limited', 'Spotify lookup rate limit is active', {
        retryAfterMs: remainingMs
      })
    }
    const fetchFn = resolveSpotifyFetch(this.fetchImpl)

    for (let attempt = 0; attempt < 2; attempt++) {
      if (
        attempt === 0 &&
        (!this.session.isAccessTokenUsable() || this.session.isRefreshingCredentials())
      ) {
        await this.ensureCredentialsBeforeFetch(controller, expectedGen, metaRequested)
      }
      if (this.generation !== expectedGen) {
        this.throwResetError(metaRequested)
      }
      const snap = this.session.getSnapshot()
      if (!snap.accessToken) {
        throw new SpotifyApiError(
          503,
          'session_not_ready',
          'Spotify session credentials are not ready yet'
        )
      }
      const usedToken = snap.accessToken
      const headers = this.session.buildSpotifyHeaders({
        contentType: 'application/json',
        accept: 'application/protobuf'
      })
      const usedClientToken = headers['client-token'] ?? null
      const endpointUrl = `${snap.spclientOrigin}${EXTENDED_METADATA_PATH}`
      const response = await fetchFn(endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ entityRequest }),
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal
      })

      if (this.generation !== expectedGen) {
        cancelResponseBody(response)
        this.throwResetError(metaRequested)
      }

      if (response.status >= 300 && response.status < 400) {
        cancelResponseBody(response)
        throw new SpotifyApiError(
          502,
          'upstream_error',
          `Spotify track lookup returned unexpected redirect (${response.status})`,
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
        throw new SpotifyApiError(429, 'rate_limited', 'Spotify rate limited track lookup', {
          retryAfterMs,
          upstreamStatus: 429
        })
      }

      if (response.status === 401 || response.status === 403) {
        const rawErrBody = await readBoundedResponseText(response, MAX_AUTH_ERROR_BODY_BYTES).catch(
          () => null
        )
        if (this.generation !== expectedGen) {
          this.throwResetError(metaRequested)
        }
        const snippet = sanitizeAuthErrorBodySnippet(rawErrBody)
        logger.warn(
          'spotify-lookup',
          `Extended metadata lookup returned HTTP ${response.status} (attempt ${attempt + 1})`,
          snippet ? { body: snippet } : undefined
        )

        if (response.status === 401) {
          this.session.markAccessTokenRejected(usedToken)
          if (attempt === 0) {
            const alreadyRotated =
              this.session.isAccessTokenUsable() &&
              this.session.getSnapshot().accessToken !== usedToken
            if (alreadyRotated) {
              continue
            }
            const triggered = this.session.requestAuthRecovery()
            if (triggered || this.session.isRefreshingCredentials()) {
              const refreshed = await this.session.waitForFreshCredentials({
                staleAccessToken: usedToken,
                timeoutMs: this.authWaitTimeoutMs,
                signal: controller.signal
              })
              if (this.generation !== expectedGen) {
                this.throwResetError(metaRequested)
              }
              if (refreshed) {
                continue
              }
            }
          }
        } else if (
          usedClientToken &&
          (!this.session.isClientTokenUsable() ||
            /client[-_\s]?token|invalid.*client/i.test(rawErrBody ?? ''))
        ) {
          this.session.markClientTokenRejected(usedClientToken)
          if (attempt === 0) {
            const alreadyRotated =
              this.session.isClientTokenUsable() &&
              this.session.getSnapshot().clientToken !== usedClientToken
            if (alreadyRotated) {
              continue
            }
            const triggered = this.session.requestAuthRecovery()
            if (triggered || this.session.isRefreshingCredentials()) {
              await this.session.waitForFreshCredentials({
                staleClientToken: usedClientToken,
                requireClientToken: true,
                timeoutMs: this.authWaitTimeoutMs,
                signal: controller.signal
              })
              if (this.generation !== expectedGen) {
                this.throwResetError(metaRequested)
              }
            }
            // Retry once with refreshed client-token (or without the rejected client-token header).
            if (this.session.isAccessTokenUsable(0)) {
              continue
            }
          }
        }

        throw new SpotifyApiError(
          502,
          'upstream_auth_error',
          `Spotify rejected track lookup authorization (HTTP ${response.status})`,
          { upstreamStatus: response.status }
        )
      }

      if (!response.ok) {
        cancelResponseBody(response)
        throw new SpotifyApiError(
          502,
          'upstream_error',
          `Spotify track lookup returned HTTP ${response.status}`,
          { upstreamStatus: response.status }
        )
      }

      const bytes = await readBoundedBytes(response, MAX_RESPONSE_BYTES)
      if (this.generation !== expectedGen) {
        this.throwResetError(metaRequested)
      }
      if (!bytes) {
        throw new SpotifyApiError(
          502,
          'upstream_error',
          'Spotify track lookup response exceeded size limit'
        )
      }
      try {
        return decodeBatchedExtensionResponse(bytes)
      } catch {
        throw new SpotifyApiError(
          502,
          'upstream_error',
          'Spotify track lookup returned invalid protobuf payload'
        )
      }
    }

    throw new SpotifyApiError(
      502,
      'upstream_auth_error',
      'Spotify rejected track lookup authorization (HTTP 401)',
      { upstreamStatus: 401 }
    )
  }

  private storeItemsInCache(
    items: readonly RawExtensionItem[],
    requested: readonly EntityRequestEntry[],
    now: number
  ): void {
    const invalidTrackUris = new Set<string>()
    for (const item of items) {
      if (
        (item.extensionKind === EXT_VISUAL_IDENTITY_TRAIT || item.extensionKind === EXT_TRACK_V4) &&
        (item.statusCode === 404 || item.statusCode === 400)
      ) {
        invalidTrackUris.add(item.entityUri)
      }
    }

    const receivedPairs = new Set<string>()
    const storeNegative = (
      entityUri: string,
      kind: number,
      etag: string,
      cacheTtlInSeconds: number
    ) => {
      const opts = { etag, cacheTtlInSeconds, source: 'active' as const, now }
      if (kind === EXT_THREEBAND_WAVEFORMS) {
        this.cache.setWaveform(entityUri, null, opts)
      } else if (kind === EXT_BEATS) {
        this.cache.setBeats(entityUri, null, opts)
      } else if (kind === EXT_VOCAL_ACTIVITY) {
        this.cache.setVocals(entityUri, null, opts)
      } else {
        this.cache.setLightKind(entityUri, kind, null, opts)
      }
    }

    this.cache.runBatch(() => {
      for (const item of items) {
        if (!isSafeSpotifyKey(item.entityUri)) continue
        receivedPairs.add(`${item.entityUri}|${item.extensionKind}`)

        if (item.statusCode === 304) {
          this.cache.refreshNotModified(
            item.entityUri,
            item.extensionKind,
            item.etag,
            item.cacheTtlInSeconds,
            now
          )
          continue
        }

        if (item.statusCode !== 200) {
          if (item.statusCode === 404 || item.statusCode === 400) {
            storeNegative(item.entityUri, item.extensionKind, item.etag, item.cacheTtlInSeconds)
          }
          continue
        }

        const payload = item.value ?? new Uint8Array(0)
        const opts = {
          etag: item.etag,
          cacheTtlInSeconds: item.cacheTtlInSeconds,
          source: 'active' as const,
          now
        }

        try {
          switch (item.extensionKind) {
            case EXT_VISUAL_IDENTITY_TRAIT:
              this.cache.setLightKind(
                item.entityUri,
                EXT_VISUAL_IDENTITY_TRAIT,
                decodeVisualIdentity(payload),
                opts
              )
              break
            case EXT_CANVAS_V1:
              this.cache.setLightKind(item.entityUri, EXT_CANVAS_V1, decodeCanvasV1(payload), opts)
              break
            case EXT_AUDIO_ATTRIBUTES_V2:
              this.cache.setLightKind(
                item.entityUri,
                EXT_AUDIO_ATTRIBUTES_V2,
                decodeAudioAttributesV2(payload),
                opts
              )
              break
            case EXT_ON_PLATFORM_REPUTATION_TRAIT: {
              const rep = decodeReputationTrait(payload)
              const isInvalid =
                item.entityUri.startsWith('spotify:track:') &&
                (invalidTrackUris.has(item.entityUri) ||
                  this.cache.isKindNull(item.entityUri, EXT_VISUAL_IDENTITY_TRAIT) ||
                  this.cache.isKindNull(item.entityUri, EXT_TRACK_V4))
              if (isInvalid && (rep.playCount === null || rep.playCount === 0)) {
                this.cache.setLightKind(
                  item.entityUri,
                  EXT_ON_PLATFORM_REPUTATION_TRAIT,
                  null,
                  opts
                )
              } else {
                this.cache.setLightKind(item.entityUri, EXT_ON_PLATFORM_REPUTATION_TRAIT, rep, opts)
              }
              break
            }
            case EXT_TRACK_DESCRIPTOR:
              this.cache.setLightKind(
                item.entityUri,
                EXT_TRACK_DESCRIPTOR,
                decodeTrackDescriptors(payload),
                opts
              )
              break
            case EXT_TRACK_V4:
              this.cache.setLightKind(item.entityUri, EXT_TRACK_V4, decodeTrackV4(payload), opts)
              break
            case EXT_ALBUM_V4:
              this.cache.setLightKind(item.entityUri, EXT_ALBUM_V4, decodeAlbumV4(payload), opts)
              break
            case EXT_PUBLISHING_METADATA_TRAIT:
              this.cache.setLightKind(
                item.entityUri,
                EXT_PUBLISHING_METADATA_TRAIT,
                decodePublishingMetadata(payload),
                opts
              )
              break
            case EXT_CONSUMPTION_EXPERIENCE_TRAIT:
              this.cache.setLightKind(
                item.entityUri,
                EXT_CONSUMPTION_EXPERIENCE_TRAIT,
                decodeConsumptionExperience(payload),
                opts
              )
              break
            case EXT_IDENTITY_TRAIT:
              this.cache.setLightKind(
                item.entityUri,
                EXT_IDENTITY_TRAIT,
                decodeIdentityTrait(payload),
                opts
              )
              break
            case EXT_LIST_METADATA_V2:
              this.cache.setLightKind(
                item.entityUri,
                EXT_LIST_METADATA_V2,
                decodeListMetadataV2(payload),
                opts
              )
              break
            case EXT_THREEBAND_WAVEFORMS:
              this.cache.setWaveform(item.entityUri, decodeThreeBandWaveforms(payload), opts)
              break
            case EXT_BEATS:
              this.cache.setBeats(item.entityUri, decodeBeats(payload), opts)
              break
            case EXT_VOCAL_ACTIVITY:
              this.cache.setVocals(item.entityUri, decodeVocalActivity(payload), opts)
              break
            default:
              break
          }
        } catch {
          // Isolate malformed individual extension payload.
        }
      }

      for (const req of requested) {
        for (const q of req.query) {
          const pair = `${req.entityUri}|${q.extensionKind}`
          if (!receivedPairs.has(pair)) {
            storeNegative(req.entityUri, q.extensionKind, '', 300)
          }
        }
      }
    })
  }

  private buildMetaSnapshot(
    item: SpotilocalSearchTrack,
    canonicalUri: string | null,
    metaFields: ReadonlySet<SpotilocalLookupMetaField>,
    waveformBins: number | null
  ): WireLookupMeta {
    const uri = item.uri
    const fallbackUris =
      canonicalUri && canonicalUri !== uri && STANDARD_TRACK_URI_RE.test(canonicalUri)
        ? [canonicalUri]
        : []

    const resolveFallback = <T>(
      getter: (u: string) => T | null | undefined
    ): T | null | undefined => {
      const direct = getter(uri)
      if (direct !== null && direct !== undefined) {
        return direct
      }
      for (const fb of fallbackUris) {
        const alt = getter(fb)
        if (alt !== null && alt !== undefined) {
          return alt
        }
      }
      return direct
    }

    const trackMeta: WireLookupTrackMeta = {}
    let hasTrackMeta = false

    for (const field of metaFields) {
      let val: unknown = undefined
      switch (field) {
        case 'colors':
          val = this.cache.getTrackColors(uri)
          break
        case 'widescreen':
          val = this.cache.getTrackWidescreen(uri)
          break
        case 'canvas':
          val = resolveFallback((u) => this.cache.getTrackCanvas(u))
          break
        case 'audio':
          val = resolveFallback((u) => this.cache.getTrackAudio(u))
          break
        case 'stats':
          val = resolveFallback((u) => this.cache.getTrackStats(u))
          break
        case 'genres':
          val = resolveFallback((u) => this.cache.getTrackGenres(u))
          break
        case 'catalog':
          val = this.cache.getTrackCatalogWithFallback(uri, fallbackUris)
          break
        case 'waveform':
          val = resolveFallback((u) => this.cache.getTrackWaveformWire(u, waveformBins))
          break
        case 'beats':
          val = resolveFallback((u) => this.cache.getTrackBeatsWire(u))
          break
        case 'vocals':
          val = resolveFallback((u) => this.cache.getTrackVocalsWire(u, waveformBins))
          break
        case 'lyrics':
          val = resolveFallback((u) => this.cache.getTrackLyrics(u))
          break
        default:
          break
      }
      if (val !== undefined) {
        ;(trackMeta as Record<string, unknown>)[field] = val
        hasTrackMeta = true
      }
    }

    const albums: Record<string, SpotilocalAlbumMeta | null> = {}
    if (metaFields.has('album') && item.album.uri && isSafeSpotifyKey(item.album.uri)) {
      const albumMeta = this.cache.getAlbumMeta(item.album.uri)
      if (albumMeta !== undefined) {
        albums[item.album.uri] = albumMeta
      }
    }

    const artists: Record<string, SpotilocalArtistMeta | null> = {}
    if (metaFields.has('artist')) {
      for (const artist of item.artists) {
        if (artist.uri && isSafeSpotifyKey(artist.uri) && !Object.hasOwn(artists, artist.uri)) {
          const artistMeta = this.cache.getArtistMeta(artist.uri)
          if (artistMeta !== undefined) {
            artists[artist.uri] = artistMeta
          }
        }
      }
    }

    return {
      tracks: hasTrackMeta ? { [uri]: trackMeta } : {},
      albums,
      artists,
      contexts: {}
    }
  }

  private async executeLookup(
    params: ValidatedLookupQuery,
    allowExtraMetadata: boolean,
    controller: AbortController,
    expectedGen: number
  ): Promise<WireLookupResponse> {
    const metaRequested = params.metaFields !== null
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, LOOKUP_TIMEOUT_MS)
    timer.unref?.()

    try {
      const wallNow = this.wallNowMs()
      const uri = params.uri

      // Base lookup when allowExtraMetadata is OFF: do NOT write to extendedMetadataCache.
      if (!allowExtraMetadata) {
        const entityRequest: EntityRequestEntry[] = [
          { entityUri: uri, query: [{ extensionKind: EXT_TRACK_V4, etag: '' }] }
        ]
        const rawItems = await this.postExtendedMetadata(
          entityRequest,
          controller,
          expectedGen,
          false
        )
        const trackV4Item = rawItems.find(
          (it) => it.entityUri === uri && it.extensionKind === EXT_TRACK_V4
        )
        if (!trackV4Item || trackV4Item.statusCode === 404 || trackV4Item.statusCode === 400) {
          throw new SpotifyApiError(404, 'not_found', `Track not found: ${uri}`)
        }
        if (trackV4Item.statusCode !== 200 || !trackV4Item.value) {
          throw new SpotifyApiError(
            502,
            'upstream_error',
            `Spotify track lookup returned status ${trackV4Item.statusCode}`,
            { upstreamStatus: trackV4Item.statusCode }
          )
        }
        let decoded: DecodedTrackV4 | null = null
        try {
          decoded = decodeTrackV4(trackV4Item.value)
        } catch {
          decoded = null
        }
        const item = decoded ? this.buildTrackFromDecoded(uri, decoded) : null
        if (!item) {
          throw new SpotifyApiError(404, 'not_found', `Track not found: ${uri}`)
        }
        const currentSettings = this.getState().userSettings
        if (
          this.generation !== expectedGen ||
          (currentSettings?.allowSearch !== true && currentSettings?.allowExtraMetadata !== true)
        ) {
          this.throwResetError(false)
        }
        this.setCachedBaseLookup(uri, item)
        return { item }
      }

      // allowExtraMetadata is ON: leverage extendedMetadataCache and collapse album/artist into Round 1 when warm.
      const round1Map = new Map<string, Map<number, string>>()
      const cachedTrackV4 = this.cache.getTrackV4(uri)
      const trackV4Freshness = this.cache.getKindFreshness(uri, EXT_TRACK_V4, wallNow)

      // If cached entry is a confirmed fresh 404 negative cache, fail fast without a Spotify round-trip.
      if (trackV4Freshness.isFresh && cachedTrackV4 === null) {
        throw new SpotifyApiError(404, 'not_found', `Track not found: ${uri}`)
      }

      const needsTrackV4 = !trackV4Freshness.isFresh || !cachedTrackV4?.lookupTrackInfo
      if (needsTrackV4) {
        // Force empty ETag if cached entry lacked lookupTrackInfo so Spotify sends full 200 payload.
        this.addNonFreshEntityKinds(round1Map, uri, [EXT_TRACK_V4], wallNow, {
          forceEmptyEtag: Boolean(cachedTrackV4 && !cachedTrackV4.lookupTrackInfo)
        })
      }

      if (params.metaFields) {
        const trackKinds = this.collectTrackKinds(params.metaFields)
        this.addNonFreshEntityKinds(round1Map, uri, trackKinds, wallNow)

        // Opportunistically batch warm album/artist URIs right into Round 1.
        let warmAlbumUri: string | null = cachedTrackV4?.lookupTrackInfo?.album.uri ?? null
        let warmArtistUris: string[] =
          cachedTrackV4?.lookupTrackInfo?.artists.map((a) => a.uri) ?? []

        if (!warmAlbumUri || warmArtistUris.length === 0) {
          const trackMap = this.getState().trackMap
          const existing = trackMap && Object.hasOwn(trackMap, uri) ? trackMap[uri] : undefined
          if (existing && existing.uri === uri && !isSyntheticTrack(existing)) {
            if (
              !warmAlbumUri &&
              existing.albumUri &&
              STANDARD_ALBUM_URI_RE.test(existing.albumUri)
            ) {
              warmAlbumUri = existing.albumUri
            }
            if (warmArtistUris.length === 0 && Array.isArray(existing.artistUris)) {
              warmArtistUris = existing.artistUris.filter((a) => STANDARD_ARTIST_URI_RE.test(a))
            }
          }
        }

        if (params.metaFields.has('album') && warmAlbumUri) {
          this.addNonFreshEntityKinds(round1Map, warmAlbumUri, ALBUM_EXTENSION_KINDS, wallNow)
        }
        if (params.metaFields.has('artist')) {
          for (const artistUri of warmArtistUris) {
            this.addNonFreshEntityKinds(round1Map, artistUri, ARTIST_EXTENSION_KINDS, wallNow)
          }
        }
      }

      const round1Req = this.toEntityRequestList(round1Map)
      if (round1Req.length > 0) {
        const round1Items = await this.postExtendedMetadata(
          round1Req,
          controller,
          expectedGen,
          metaRequested
        )
        const trackV4Resp = round1Items.find(
          (it) => it.entityUri === uri && it.extensionKind === EXT_TRACK_V4
        )
        const canWriteExtendedCache = () =>
          this.generation === expectedGen &&
          this.getState().userSettings?.allowExtraMetadata === true

        if (needsTrackV4) {
          if (trackV4Resp && (trackV4Resp.statusCode === 404 || trackV4Resp.statusCode === 400)) {
            if (canWriteExtendedCache()) {
              this.storeItemsInCache(round1Items, round1Req, this.wallNowMs())
            }
            throw new SpotifyApiError(404, 'not_found', `Track not found: ${uri}`)
          }
          if (trackV4Resp && trackV4Resp.statusCode !== 200 && trackV4Resp.statusCode !== 304) {
            throw new SpotifyApiError(
              502,
              'upstream_error',
              `Spotify track lookup returned status ${trackV4Resp.statusCode}`,
              { upstreamStatus: trackV4Resp.statusCode }
            )
          }
        }
        if (!canWriteExtendedCache()) {
          this.throwResetError(metaRequested)
        }
        this.storeItemsInCache(round1Items, round1Req, this.wallNowMs())
      }

      const settledTrackV4 = this.cache.getTrackV4(uri)
      const item = settledTrackV4 ? this.buildTrackFromDecoded(uri, settledTrackV4) : null
      if (!settledTrackV4 || !item) {
        throw new SpotifyApiError(404, 'not_found', `Track not found: ${uri}`)
      }

      if (
        settledTrackV4.trackInfo &&
        (!settledTrackV4.trackInfo.uri || settledTrackV4.trackInfo.uri === uri) &&
        this.onTrackV4Hydrated
      ) {
        try {
          this.onTrackV4Hydrated(uri, settledTrackV4)
        } catch {
          // Isolate hydration callback failures.
        }
      }

      // Round 2: only fetch cold album/artists or relink canonicalUri fallback for non-visual track kinds.
      if (params.metaFields) {
        const round2Now = this.wallNowMs()
        const round2Map = new Map<string, Map<number, string>>()

        if (params.metaFields.has('album') && item.album.uri) {
          this.addNonFreshEntityKinds(round2Map, item.album.uri, ALBUM_EXTENSION_KINDS, round2Now)
        }
        if (params.metaFields.has('artist')) {
          for (const artist of item.artists) {
            if (artist.uri) {
              this.addNonFreshEntityKinds(round2Map, artist.uri, ARTIST_EXTENSION_KINDS, round2Now)
            }
          }
        }

        const canonicalUri = settledTrackV4.canonicalUri
        if (canonicalUri && canonicalUri !== uri && STANDARD_TRACK_URI_RE.test(canonicalUri)) {
          const fallbackKinds: number[] = []
          if (params.metaFields.has('canvas') && this.cache.isKindNull(uri, EXT_CANVAS_V1)) {
            fallbackKinds.push(EXT_CANVAS_V1)
          }
          if (
            params.metaFields.has('audio') &&
            this.cache.isKindNull(uri, EXT_AUDIO_ATTRIBUTES_V2)
          ) {
            fallbackKinds.push(EXT_AUDIO_ATTRIBUTES_V2)
          }
          if (
            params.metaFields.has('stats') &&
            this.cache.isKindNull(uri, EXT_ON_PLATFORM_REPUTATION_TRAIT)
          ) {
            fallbackKinds.push(EXT_ON_PLATFORM_REPUTATION_TRAIT)
          }
          if (params.metaFields.has('genres') && this.cache.isKindNull(uri, EXT_TRACK_DESCRIPTOR)) {
            fallbackKinds.push(EXT_TRACK_DESCRIPTOR)
          }
          if (params.metaFields.has('catalog')) {
            if (this.cache.isTrackV4CatalogEmpty(uri)) {
              fallbackKinds.push(EXT_TRACK_V4)
            }
            if (this.cache.isKindNull(uri, EXT_PUBLISHING_METADATA_TRAIT)) {
              fallbackKinds.push(EXT_PUBLISHING_METADATA_TRAIT)
            }
          }
          if (
            params.metaFields.has('waveform') &&
            this.cache.isKindNull(uri, EXT_THREEBAND_WAVEFORMS)
          ) {
            fallbackKinds.push(EXT_THREEBAND_WAVEFORMS)
          }
          if (params.metaFields.has('beats') && this.cache.isKindNull(uri, EXT_BEATS)) {
            fallbackKinds.push(EXT_BEATS)
          }
          if (params.metaFields.has('vocals') && this.cache.isKindNull(uri, EXT_VOCAL_ACTIVITY)) {
            fallbackKinds.push(EXT_VOCAL_ACTIVITY)
          }
          if (fallbackKinds.length > 0) {
            this.addNonFreshEntityKinds(round2Map, canonicalUri, fallbackKinds, round2Now)
          }
        }

        const round2Req = this.toEntityRequestList(round2Map)
        if (round2Req.length > 0) {
          const round2Items = await this.postExtendedMetadata(
            round2Req,
            controller,
            expectedGen,
            metaRequested
          )
          if (
            this.generation !== expectedGen ||
            this.getState().userSettings?.allowExtraMetadata !== true
          ) {
            this.throwResetError(metaRequested)
          }
          this.storeItemsInCache(round2Items, round2Req, this.wallNowMs())
        }

        const meta = this.buildMetaSnapshot(
          item,
          settledTrackV4.canonicalUri,
          params.metaFields,
          params.waveformBins
        )
        return { item, meta }
      }

      return { item }
    } catch (error) {
      if (error instanceof SpotifyApiError) {
        throw error
      }
      if (timedOut) {
        throw new SpotifyApiError(504, 'upstream_timeout', 'Spotify track lookup timed out')
      }
      if (this.generation !== expectedGen) {
        this.throwResetError(metaRequested)
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        const abortErr = new Error('Lookup request aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      logger.warn('spotify-lookup', 'Extended metadata lookup network error', error)
      throw new SpotifyApiError(502, 'upstream_error', 'Failed to reach Spotify track lookup')
    } finally {
      clearTimeout(timer)
    }
  }
}

export const spotifyLookupService = new SpotifyLookupService()
spotifySession.subscribeReset(() => {
  spotifyLookupService.reset()
})
spotifySearchClient.onTracksResolved((tracks) => {
  spotifyLookupService.seedPlayability(tracks)
})
