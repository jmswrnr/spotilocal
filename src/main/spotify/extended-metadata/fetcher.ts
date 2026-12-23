import { net } from 'electron'
import { SpotilocalContextType, SpotilocalMetaField } from '@shared/types/state'
import { logger } from '../../logger'
import { applicationStore } from '../../state'
import { readBoundedResponseText, sanitizeAuthErrorBodySnippet } from '../api-error'
import { isSafeSpotifyKey } from '../image-url'
import { spotifySession, SpotifySessionStore } from '../session'
import { ExtendedMetadataCache, extendedMetadataCache } from './cache'
import {
  decodeAlbumV4,
  decodeAudioAttributesV2,
  decodeBatchedExtensionResponse,
  decodeBeats,
  decodeCanvasV1,
  decodeColorLyrics,
  decodeConsumptionExperience,
  decodeIdentityTrait,
  decodeListMetadataV2,
  decodeMixState,
  decodePublishingMetadata,
  decodeReputationTrait,
  decodeThreeBandWaveforms,
  decodeTrackDescriptors,
  decodeTrackV4,
  DecodedTrackV4,
  decodeVisualIdentity,
  decodeVocalActivity,
  EXT_ALBUM_V4,
  EXT_AUDIO_ATTRIBUTES_V2,
  EXT_BEATS,
  EXT_CANVAS_V1,
  EXT_CONSUMPTION_EXPERIENCE_TRAIT,
  EXT_IDENTITY_TRAIT,
  EXT_LIST_METADATA_V2,
  EXT_MIX_STATE,
  EXT_ON_PLATFORM_REPUTATION_TRAIT,
  EXT_PUBLISHING_METADATA_TRAIT,
  EXT_THREEBAND_WAVEFORMS,
  EXT_TRACK_DESCRIPTOR,
  EXT_TRACK_V4,
  EXT_VISUAL_IDENTITY_TRAIT,
  EXT_VOCAL_ACTIVITY,
  RawExtensionItem
} from './decoders'

export const EXTENDED_METADATA_ENDPOINT =
  'https://spclient.wg.spotify.com/extended-metadata/v0/extended-metadata'

const FETCH_TIMEOUT_MS = 15_000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024 // 8 MB
const MAX_AUTH_ERROR_BODY_BYTES = 4 * 1024
const EXTENDED_METADATA_PATH = '/extended-metadata/v0/extended-metadata'
const PRIORITY_COALESCE_MS = 15
const BACKGROUND_DEBOUNCE_MS = 150
const MAX_LIGHT_ENTITIES_PER_BATCH = 20
const MAX_HEAVY_ENTITIES_PER_BATCH = 5
const AUTH_BACKOFF_MS = 30_000
const DEFAULT_RATE_LIMIT_MS = 10_000
const MIN_RATE_LIMIT_MS = 2_000
const MAX_RATE_LIMIT_MS = 120_000
const BASE_ERROR_BACKOFF_MS = 2_000
const MAX_ERROR_BACKOFF_MS = 60_000

const monotonicNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()

const STANDARD_TRACK_URI_RE = /^spotify:track:[A-Za-z0-9]+$/
const STANDARD_EPISODE_OR_CHAPTER_URI_RE = /^spotify:(?:episode|chapter):[A-Za-z0-9]+$/
const STANDARD_ALBUM_URI_RE = /^spotify:album:[A-Za-z0-9]+$/
const STANDARD_ARTIST_URI_RE = /^spotify:artist:[A-Za-z0-9]+$/
const STANDARD_PLAYLIST_URI_RE = /^spotify:playlist:[A-Za-z0-9]+$/
const USER_PLAYLIST_URI_RE = /^spotify:user:[^:\s]+:playlist:([A-Za-z0-9]+)$/
const STANDARD_SHOW_OR_BOOK_URI_RE = /^spotify:(?:show|audiobook):[A-Za-z0-9]+$/
const STANDARD_GENRE_URI_RE = /^spotify:genre:[A-Za-z0-9_-]+$/
const STANDARD_STATION_URI_RE = /^spotify:station:[A-Za-z0-9_-]+(?::[A-Za-z0-9_.+~%-]+)*$/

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

const AUDIO_ROUTED_KINDS = new Set<number>([
  EXT_THREEBAND_WAVEFORMS,
  EXT_BEATS,
  EXT_VOCAL_ACTIVITY,
  EXT_AUDIO_ATTRIBUTES_V2
])

const HEAVY_KINDS = new Set<number>([EXT_THREEBAND_WAVEFORMS, EXT_BEATS, EXT_VOCAL_ACTIVITY])

export type TrackDemandTarget = {
  exposedUri: string
  /** Audio-primary playing URI when `exposedUri` is an older `requested_uri` (e.g. cold `queue[0]`). */
  playingUri?: string
  /** Secondary relink counterpart URI for 404 fallback when `exposedUri` IS already the playing URI. */
  fallbackUri?: string
  itemType: 'track' | 'episode' | 'chapter' | 'unknown'
  isLocal: boolean
  fields: ReadonlySet<SpotilocalMetaField>
  priority: 'high' | 'low'
}

export type MetadataDemand = {
  tracks: TrackDemandTarget[]
  albums: Array<{ uri: string; priority: 'high' | 'low' }>
  artists: Array<{ uri: string; priority: 'high' | 'low' }>
  context: { uri: string; type: SpotilocalContextType } | null
  pinnedUris: string[]
  /** Optional cold currently-playing track URIs to resolve via `EXT_TRACK_V4` at high priority. */
  priorityTrackV4Uris?: string[]
  /** Optional raw upcoming `queueNextTracks` track URIs to pre-resolve via `EXT_TRACK_V4` (low priority). */
  queuePreresolveUris?: string[]
}

export type HydratedTrackV4Entry = {
  entityUri: string
  decoded: DecodedTrackV4
}

export type TrackV4HydrationHandler = (entries: readonly HydratedTrackV4Entry[]) => void

export type CanonicalContextFetchSpec = {
  fetchUri: string
  isPlaylist: boolean
  kinds: readonly number[]
}

export const canonicalizeContextUriForFetch = (
  uri: string,
  type: SpotilocalContextType
): CanonicalContextFetchSpec | null => {
  if (!isSafeSpotifyKey(uri)) {
    return null
  }
  const userPlaylistMatch = USER_PLAYLIST_URI_RE.exec(uri)
  if (userPlaylistMatch) {
    return {
      fetchUri: `spotify:playlist:${userPlaylistMatch[1]}`,
      isPlaylist: true,
      kinds: [
        EXT_IDENTITY_TRAIT,
        EXT_VISUAL_IDENTITY_TRAIT,
        EXT_ON_PLATFORM_REPUTATION_TRAIT,
        EXT_LIST_METADATA_V2,
        EXT_MIX_STATE
      ]
    }
  }
  if (type === 'playlist' && STANDARD_PLAYLIST_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: true,
      kinds: [
        EXT_IDENTITY_TRAIT,
        EXT_VISUAL_IDENTITY_TRAIT,
        EXT_ON_PLATFORM_REPUTATION_TRAIT,
        EXT_LIST_METADATA_V2,
        EXT_MIX_STATE
      ]
    }
  }
  if (type === 'dj' && STANDARD_PLAYLIST_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [
        EXT_IDENTITY_TRAIT,
        EXT_VISUAL_IDENTITY_TRAIT,
        EXT_ON_PLATFORM_REPUTATION_TRAIT,
        EXT_LIST_METADATA_V2
      ]
    }
  }
  if (type === 'album' && STANDARD_ALBUM_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT, EXT_LIST_METADATA_V2]
    }
  }
  if (type === 'artist' && STANDARD_ARTIST_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT, EXT_ON_PLATFORM_REPUTATION_TRAIT]
    }
  }
  if ((type === 'show' || type === 'audiobook') && STANDARD_SHOW_OR_BOOK_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT, EXT_LIST_METADATA_V2]
    }
  }
  if (
    type === 'station' &&
    (STANDARD_STATION_URI_RE.test(uri) || STANDARD_PLAYLIST_URI_RE.test(uri))
  ) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT]
    }
  }
  if (type === 'genre' && STANDARD_GENRE_URI_RE.test(uri)) {
    return {
      fetchUri: uri,
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT]
    }
  }
  return null
}

const trackFieldsToKinds = (
  fields: ReadonlySet<SpotilocalMetaField>,
  itemType: TrackDemandTarget['itemType']
): number[] => {
  const kinds = new Set<number>()
  if (fields.has('colors') || fields.has('widescreen')) {
    kinds.add(EXT_VISUAL_IDENTITY_TRAIT)
  }
  if (itemType !== 'track') {
    return Array.from(kinds)
  }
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
  // `lyrics` is intentionally passive-only and never added to active queries.
  return Array.from(kinds)
}

const readBoundedBody = async (response: Response, maxBytes: number): Promise<Uint8Array> => {
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const body = response.body as { cancel?: () => Promise<unknown> } | null | undefined
    await body?.cancel?.().catch(() => {})
    throw new Error(`Extended metadata response exceeds ${maxBytes} byte limit (${contentLength})`)
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `Extended metadata response exceeds ${maxBytes} byte limit (${bytes.byteLength})`
      )
    }
    return bytes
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
        throw new Error(`Extended metadata response exceeds ${maxBytes} byte limit (${totalBytes})`)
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

const cancelBody = async (response: Response | undefined): Promise<void> => {
  const body = response?.body as { cancel?: () => Promise<unknown> } | null | undefined
  if (body && typeof body.cancel === 'function') {
    await body.cancel().catch(() => {})
  }
}

const parseRetryAfterMs = (headerValue: string | null): number => {
  if (!headerValue) return DEFAULT_RATE_LIMIT_MS
  const trimmed = headerValue.trim()
  if (!trimmed) return DEFAULT_RATE_LIMIT_MS
  const secs = Number(trimmed)
  if (Number.isFinite(secs)) {
    if (secs > 0) {
      return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, Math.round(secs * 1000)))
    }
    return DEFAULT_RATE_LIMIT_MS
  }
  const retryAtMs = Date.parse(trimmed)
  if (Number.isFinite(retryAtMs)) {
    const deltaMs = retryAtMs - Date.now()
    return Math.min(MAX_RATE_LIMIT_MS, Math.max(MIN_RATE_LIMIT_MS, Math.round(deltaMs)))
  }
  return DEFAULT_RATE_LIMIT_MS
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>

type PendingQueryMap = Map<string, Map<number, string>> // entityUri -> Map<kind, etag>

export class ExtendedMetadataFetcher {
  private lastObservedAccessToken: string | null = null
  private lastObservedClientToken: string | null = null
  private demand: MetadataDemand = {
    tracks: [],
    albums: [],
    artists: [],
    context: null,
    pinnedUris: [],
    queuePreresolveUris: []
  }
  private trackV4HydrationHandler: TrackV4HydrationHandler | null = null
  private readonly inFlightKeys = new Set<string>()
  private readonly inFlightPromises = new Map<string, Promise<void>>()
  private readonly activeControllers = new Set<AbortController>()
  private priorityTimer: ReturnType<typeof setTimeout> | null = null
  private backgroundTimer: ReturnType<typeof setTimeout> | null = null
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private authBackoffUntil = 0
  private errorBackoffUntil = 0
  private consecutiveErrors = 0
  private errorBackoffGeneration = 0
  private sessionGeneration = 0

  constructor(
    private readonly cache: ExtendedMetadataCache = extendedMetadataCache,
    private readonly fetchImpl?: FetchImpl,
    private readonly getRuntimeState: () => {
      isLoggedIn: boolean | null
      enableWebWidget: boolean
      allowExtraMetadata: boolean
    } = () => {
      const s = applicationStore.getState()
      return {
        isLoggedIn: s.isLoggedIn,
        enableWebWidget: s.userSettings.enableWebWidget,
        allowExtraMetadata: s.userSettings.allowExtraMetadata
      }
    },
    private readonly session: SpotifySessionStore = new SpotifySessionStore()
  ) {
    const initialSnap = this.session.getSnapshot()
    this.lastObservedAccessToken = initialSnap.accessToken
    this.lastObservedClientToken = initialSnap.clientToken
    this.session.subscribeCredentials(() => {
      const snap = this.session.getSnapshot()
      const accessRotated = Boolean(
        snap.accessToken && snap.accessToken !== this.lastObservedAccessToken
      )
      const clientRotated = Boolean(
        snap.clientToken && snap.clientToken !== this.lastObservedClientToken
      )
      this.lastObservedAccessToken = snap.accessToken
      this.lastObservedClientToken = snap.clientToken
      if (accessRotated || (clientRotated && this.authBackoffUntil > 0)) {
        // Clear 401/403 auth backoff immediately when a new distinct token is observed.
        // Always clear any armed backoffTimer so a longer 30s auth backoff timer cannot mask
        // a shorter active errorBackoffUntil window; scheduleLanes() will re-arm if needed.
        this.authBackoffUntil = 0
        if (this.backoffTimer !== null) {
          clearTimeout(this.backoffTimer)
          this.backoffTimer = null
        }
        this.scheduleLanes()
      }
    })
  }

  setUserAgent(ua: string | null): void {
    this.session.setUserAgent(ua)
  }

  setAccessToken(token: string | null): void {
    const normalized = typeof token === 'string' && token.length > 0 ? token : null
    if (!normalized) {
      this.session.setAccessToken(null)
      this.lastObservedAccessToken = null
      return
    }
    this.session.setAccessToken(normalized, { source: 'header' })
  }

  onAuthReady(): void {
    this.scheduleLanes()
  }

  hasAccessToken(): boolean {
    return this.session.getSnapshot().accessToken !== null
  }

  setDemand(nextDemand: MetadataDemand): void {
    this.demand = nextDemand
    this.cache.setPinnedUris(nextDemand.pinnedUris)
    this.scheduleLanes()
  }

  setTrackV4HydrationHandler(handler: TrackV4HydrationHandler | null): void {
    this.trackV4HydrationHandler = handler
  }

  onAllowExtraMetadataChanged(enabled: boolean): void {
    if (!enabled) {
      this.sessionGeneration += 1
      this.abortAllActiveFetches()
      this.clearTimers()
      this.inFlightKeys.clear()
      this.inFlightPromises.clear()
      this.cache.clearActiveEntries()
      return
    }
    this.scheduleLanes()
  }

  resetSession(options?: { wipeToken?: boolean }): void {
    this.sessionGeneration += 1
    this.abortAllActiveFetches()
    this.clearTimers()
    this.inFlightKeys.clear()
    this.inFlightPromises.clear()
    this.authBackoffUntil = 0
    this.errorBackoffUntil = 0
    this.consecutiveErrors = 0
    this.errorBackoffGeneration += 1
    if (options?.wipeToken !== false) {
      this.session.setAccessToken(null)
      this.lastObservedAccessToken = null
    }
    this.lastObservedClientToken = this.session.getSnapshot().clientToken
    this.demand = {
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [],
      queuePreresolveUris: []
    }
    this.cache.clearAll()
  }

  handlePassiveExtendedMetadata(bytes: Uint8Array): void {
    if (!bytes || bytes.byteLength === 0 || bytes.byteLength > MAX_RESPONSE_BYTES) {
      return
    }
    let items: RawExtensionItem[]
    try {
      items = decodeBatchedExtensionResponse(bytes)
    } catch {
      return
    }
    const visualItems = items.filter((item) => item.extensionKind === EXT_VISUAL_IDENTITY_TRAIT)
    if (visualItems.length === 0) {
      return
    }
    const now = Date.now()
    this.cache.runBatch(() => {
      for (const item of visualItems) {
        if (!isSafeSpotifyKey(item.entityUri)) continue
        if (item.statusCode === 304) {
          this.cache.refreshNotModified(
            item.entityUri,
            EXT_VISUAL_IDENTITY_TRAIT,
            item.etag,
            item.cacheTtlInSeconds,
            now
          )
        } else if (item.statusCode === 200 && item.value) {
          try {
            const decoded = decodeVisualIdentity(item.value)
            this.cache.setLightKind(item.entityUri, EXT_VISUAL_IDENTITY_TRAIT, decoded, {
              etag: item.etag,
              cacheTtlInSeconds: item.cacheTtlInSeconds,
              source: 'passive',
              now
            })
          } catch {
            // Ignore malformed passive item.
          }
        } else if (item.statusCode === 404) {
          this.cache.setLightKind(item.entityUri, EXT_VISUAL_IDENTITY_TRAIT, null, {
            etag: item.etag,
            cacheTtlInSeconds: item.cacheTtlInSeconds,
            source: 'passive',
            now
          })
        }
      }
    })
  }

  handlePassiveLyricsData(data: { trackUri?: unknown; status?: unknown; payload?: unknown }): void {
    if (!data || !isSafeSpotifyKey(data.trackUri) || !data.trackUri.startsWith('spotify:track:')) {
      return
    }
    if (data.status === 404) {
      this.cache.setPassiveLyrics(data.trackUri, null)
      return
    }
    if (data.status === 200) {
      const parsed = decodeColorLyrics(data.payload)
      this.cache.setPassiveLyrics(data.trackUri, parsed)
    }
  }

  private canActivelyFetch(): boolean {
    if (!this.session.getSnapshot().accessToken) return false
    const runtime = this.getRuntimeState()
    return runtime.isLoggedIn === true && runtime.enableWebWidget && runtime.allowExtraMetadata
  }

  canActivelyFetchNow(now?: number): boolean {
    if (!this.canActivelyFetch()) {
      return false
    }
    const blockedUntil = Math.max(this.authBackoffUntil, this.errorBackoffUntil)
    if (blockedUntil <= 0) {
      return true
    }
    const monoNow = monotonicNow()
    const checkMono = now === undefined ? monoNow : monoNow + (now - Date.now())
    return blockedUntil <= checkMono
  }

  private hasPermanentDemand(): boolean {
    return (
      this.demand.tracks.length > 0 ||
      this.demand.albums.length > 0 ||
      this.demand.artists.length > 0 ||
      this.demand.context !== null ||
      (this.demand.priorityTrackV4Uris?.length ?? 0) > 0 ||
      (this.demand.queuePreresolveUris?.length ?? 0) > 0
    )
  }

  hasUnsatisfiedDemand(demand: MetadataDemand, now = Date.now()): boolean {
    return this.collectQueriesFromDemand(demand, 'all', now, { includeInFlight: true }).size > 0
  }

  async fetchOneShotDemand(demand: MetadataDemand): Promise<void> {
    if (!this.canActivelyFetchNow()) {
      return
    }
    const generation = this.sessionGeneration
    const attemptedKeys = new Set<string>()

    // Up to 2 rounds: initial fetch + at most 1 relink fallback round (e.g. playingUri 404 -> exposedUri).
    for (let round = 0; round < 2; round++) {
      if (generation !== this.sessionGeneration || !this.canActivelyFetchNow()) {
        return
      }
      const now = Date.now()
      const allMissing = this.collectQueriesFromDemand(demand, 'all', now, {
        includeInFlight: true
      })
      if (allMissing.size === 0) {
        return
      }

      const toFetch: PendingQueryMap = new Map()
      const existingPromises = new Set<Promise<void>>()

      for (const [entityUri, kindMap] of allMissing) {
        for (const [kind, etag] of kindMap) {
          const flightKey = `${entityUri}|${kind}`
          if (attemptedKeys.has(flightKey)) {
            continue
          }
          if (this.inFlightKeys.has(flightKey)) {
            attemptedKeys.add(flightKey)
            const existing = this.inFlightPromises.get(flightKey)
            if (existing) {
              existingPromises.add(existing)
            }
          } else {
            attemptedKeys.add(flightKey)
            let targetKinds = toFetch.get(entityUri)
            if (!targetKinds) {
              targetKinds = new Map()
              toFetch.set(entityUri, targetKinds)
            }
            targetKinds.set(kind, etag)
          }
        }
      }

      const waitList: Array<Promise<void>> = [...existingPromises]
      if (toFetch.size > 0) {
        const batches = this.partitionIntoBatches(toFetch, 'high')
        for (const batch of batches) {
          waitList.push(this.executeBatch(batch))
        }
      }

      if (waitList.length === 0) {
        return
      }

      await Promise.allSettled(waitList)
    }
  }

  private clearTimers(): void {
    if (this.priorityTimer !== null) {
      clearTimeout(this.priorityTimer)
      this.priorityTimer = null
    }
    if (this.backgroundTimer !== null) {
      clearTimeout(this.backgroundTimer)
      this.backgroundTimer = null
    }
    if (this.backoffTimer !== null) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
  }

  private abortAllActiveFetches(): void {
    for (const controller of [...this.activeControllers]) {
      try {
        controller.abort()
      } catch {
        // Ignore already-aborted controllers.
      }
    }
    this.activeControllers.clear()
  }

  private scheduleLanes(): void {
    if (!this.canActivelyFetch() || !this.hasPermanentDemand()) {
      return
    }
    const now = monotonicNow()
    const blockedUntil = Math.max(this.authBackoffUntil, this.errorBackoffUntil)
    if (blockedUntil > now) {
      if (this.backoffTimer === null) {
        const delay = Math.max(50, blockedUntil - now)
        this.backoffTimer = setTimeout(() => {
          this.backoffTimer = null
          this.scheduleLanes()
        }, delay)
        this.backoffTimer.unref?.()
      }
      return
    }

    if (this.priorityTimer === null) {
      this.priorityTimer = setTimeout(() => {
        this.priorityTimer = null
        this.flushLane('high')
      }, PRIORITY_COALESCE_MS)
      this.priorityTimer.unref?.()
    }
    if (this.backgroundTimer === null) {
      this.backgroundTimer = setTimeout(() => {
        this.backgroundTimer = null
        this.flushLane('low')
      }, BACKGROUND_DEBOUNCE_MS)
      this.backgroundTimer.unref?.()
    }
  }

  private collectQueriesFromDemand(
    demand: MetadataDemand,
    priority: 'high' | 'low' | 'all',
    now: number,
    options?: { includeInFlight?: boolean }
  ): PendingQueryMap {
    const includeInFlight = Boolean(options?.includeInFlight)
    const queries: PendingQueryMap = new Map()

    const enqueue = (entityUri: string, kind: number) => {
      const flightKey = `${entityUri}|${kind}`
      if (!includeInFlight && this.inFlightKeys.has(flightKey)) {
        return
      }
      const freshness = this.cache.getKindFreshness(entityUri, kind, now)
      if (freshness.isFresh) {
        return
      }
      let kindMap = queries.get(entityUri)
      if (!kindMap) {
        kindMap = new Map()
        queries.set(entityUri, kindMap)
      }
      if (!kindMap.has(kind)) {
        kindMap.set(kind, freshness.etag)
      }
    }

    for (const track of demand.tracks) {
      if ((priority !== 'all' && track.priority !== priority) || track.isLocal) {
        continue
      }
      const isStandardTrack =
        track.itemType === 'track' && STANDARD_TRACK_URI_RE.test(track.exposedUri)
      const isStandardEpisodeOrChapter =
        (track.itemType === 'episode' || track.itemType === 'chapter') &&
        STANDARD_EPISODE_OR_CHAPTER_URI_RE.test(track.exposedUri)
      if (!isStandardTrack && !isStandardEpisodeOrChapter) {
        continue
      }

      const validPlayingUri =
        track.playingUri &&
        track.playingUri !== track.exposedUri &&
        STANDARD_TRACK_URI_RE.test(track.playingUri)
          ? track.playingUri
          : undefined
      const validFallbackUri =
        !validPlayingUri &&
        track.fallbackUri &&
        track.fallbackUri !== track.exposedUri &&
        STANDARD_TRACK_URI_RE.test(track.fallbackUri)
          ? track.fallbackUri
          : undefined

      const kinds = trackFieldsToKinds(track.fields, track.itemType)
      for (const kind of kinds) {
        if (AUDIO_ROUTED_KINDS.has(kind)) {
          if (validPlayingUri) {
            // Cold requested_uri exposed (e.g. queue[0]): route audio/timeline kinds on playingUri first,
            // falling back to exposedUri if playingUri returned null/404.
            if (this.cache.isKindNull(validPlayingUri, kind)) {
              enqueue(track.exposedUri, kind)
            } else {
              enqueue(validPlayingUri, kind)
            }
          } else if (validFallbackUri) {
            // exposedUri IS the playing URI: route audio/timeline kinds on exposedUri first,
            // falling back to requested_uri if exposedUri returned null/404.
            if (this.cache.isKindNull(track.exposedUri, kind)) {
              enqueue(validFallbackUri, kind)
            } else {
              enqueue(track.exposedUri, kind)
            }
          } else {
            enqueue(track.exposedUri, kind)
          }
        } else if (kind === EXT_VISUAL_IDENTITY_TRAIT) {
          // Colors & widescreen are coupled to the displayed release artwork — never cross-fetch a different release.
          enqueue(track.exposedUri, kind)
        } else {
          // Route descriptive/catalog kinds on exposedUri first; fall back to relink counterpart on 404/null
          // (or `trackInfo`-only `EXT_TRACK_V4` without catalog fields).
          const counterpartUri = validPlayingUri ?? validFallbackUri
          const primaryMissing =
            kind === EXT_TRACK_V4
              ? this.cache.isTrackV4CatalogEmpty(track.exposedUri)
              : this.cache.isKindNull(track.exposedUri, kind)
          if (counterpartUri && primaryMissing) {
            enqueue(counterpartUri, kind)
          } else {
            enqueue(track.exposedUri, kind)
          }
        }
      }
    }

    if (
      (priority === 'high' || priority === 'all') &&
      demand.priorityTrackV4Uris &&
      demand.priorityTrackV4Uris.length > 0
    ) {
      for (const trackUri of demand.priorityTrackV4Uris) {
        if (STANDARD_TRACK_URI_RE.test(trackUri)) {
          enqueue(trackUri, EXT_TRACK_V4)
        }
      }
    }

    if (priority === 'low' && demand.queuePreresolveUris && demand.queuePreresolveUris.length > 0) {
      for (const queueUri of demand.queuePreresolveUris) {
        if (!STANDARD_TRACK_URI_RE.test(queueUri)) {
          continue
        }
        enqueue(queueUri, EXT_TRACK_V4)
        const cachedV4 = this.cache.getTrackV4(queueUri)
        if (
          cachedV4?.canonicalUri &&
          cachedV4.canonicalUri !== queueUri &&
          STANDARD_TRACK_URI_RE.test(cachedV4.canonicalUri)
        ) {
          enqueue(cachedV4.canonicalUri, EXT_TRACK_V4)
        }
      }
    }

    for (const album of demand.albums) {
      if (
        (priority !== 'all' && album.priority !== priority) ||
        !STANDARD_ALBUM_URI_RE.test(album.uri)
      ) {
        continue
      }
      for (const kind of ALBUM_EXTENSION_KINDS) {
        enqueue(album.uri, kind)
      }
    }

    for (const artist of demand.artists) {
      if (
        (priority !== 'all' && artist.priority !== priority) ||
        !STANDARD_ARTIST_URI_RE.test(artist.uri)
      ) {
        continue
      }
      for (const kind of ARTIST_EXTENSION_KINDS) {
        enqueue(artist.uri, kind)
      }
    }

    if ((priority === 'high' || priority === 'all') && demand.context) {
      const spec = canonicalizeContextUriForFetch(demand.context.uri, demand.context.type)
      if (spec) {
        for (const kind of spec.kinds) {
          enqueue(spec.fetchUri, kind)
        }
      }
    }

    return queries
  }

  private collectQueriesForLane(priority: 'high' | 'low', now: number): PendingQueryMap {
    return this.collectQueriesFromDemand(this.demand, priority, now)
  }

  private flushLane(priority: 'high' | 'low'): void {
    if (!this.canActivelyFetch()) {
      return
    }
    const monoNow = monotonicNow()
    if (Math.max(this.authBackoffUntil, this.errorBackoffUntil) > monoNow) {
      return
    }
    const queries = this.collectQueriesForLane(priority, Date.now())
    if (queries.size === 0) {
      return
    }

    const batches = this.partitionIntoBatches(queries, priority)
    for (const batch of batches) {
      void this.executeBatch(batch)
    }
  }

  private partitionIntoBatches(
    queries: PendingQueryMap,
    priority: 'high' | 'low'
  ): Array<Array<{ entityUri: string; query: Array<{ extensionKind: number; etag: string }> }>> {
    const entries = Array.from(queries.entries()).map(([entityUri, kindMap]) => ({
      entityUri,
      query: Array.from(kindMap.entries()).map(([extensionKind, etag]) => ({
        extensionKind,
        etag
      }))
    }))

    // For priority lane with a small number of entities (e.g. current + next + album + artist + context),
    // keep heterogeneous requests in ONE single HTTP POST.
    const heavyCount = entries.filter((e) =>
      e.query.some((q) => HEAVY_KINDS.has(q.extensionKind))
    ).length
    if (
      priority === 'high' &&
      entries.length <= MAX_LIGHT_ENTITIES_PER_BATCH &&
      heavyCount <= MAX_HEAVY_ENTITIES_PER_BATCH
    ) {
      return [entries]
    }

    // Separate heavy timeline queries into small chunks (<= 5 entities) and light queries into <= 20 entities.
    const lightEntries: typeof entries = []
    const heavyEntries: typeof entries = []
    for (const entry of entries) {
      const heavyQ = entry.query.filter((q) => HEAVY_KINDS.has(q.extensionKind))
      const lightQ = entry.query.filter((q) => !HEAVY_KINDS.has(q.extensionKind))
      if (lightQ.length > 0) {
        lightEntries.push({ entityUri: entry.entityUri, query: lightQ })
      }
      if (heavyQ.length > 0) {
        heavyEntries.push({ entityUri: entry.entityUri, query: heavyQ })
      }
    }

    const batches: Array<typeof entries> = []
    for (let i = 0; i < lightEntries.length; i += MAX_LIGHT_ENTITIES_PER_BATCH) {
      batches.push(lightEntries.slice(i, i + MAX_LIGHT_ENTITIES_PER_BATCH))
    }
    for (let i = 0; i < heavyEntries.length; i += MAX_HEAVY_ENTITIES_PER_BATCH) {
      batches.push(heavyEntries.slice(i, i + MAX_HEAVY_ENTITIES_PER_BATCH))
    }
    return batches
  }

  private executeBatch(
    entityRequest: Array<{
      entityUri: string
      query: Array<{ extensionKind: number; etag: string }>
    }>
  ): Promise<void> {
    const snap = this.session.getSnapshot()
    const token = snap.accessToken
    if (!token || !this.canActivelyFetch()) {
      return Promise.resolve()
    }
    if (
      !this.session.isAccessTokenUsable(0) ||
      (!this.session.isAccessTokenUsable() && this.session.isRefreshingCredentials())
    ) {
      if (
        !this.session.isAccessTokenUsable(0) &&
        !this.session.isRefreshingCredentials() &&
        this.getRuntimeState().isLoggedIn === true
      ) {
        this.session.requestAuthRecovery()
      }
      return Promise.resolve()
    }
    const generation = this.sessionGeneration
    const keys: string[] = []
    for (const req of entityRequest) {
      for (const q of req.query) {
        const key = `${req.entityUri}|${q.extensionKind}`
        keys.push(key)
        this.inFlightKeys.add(key)
      }
    }

    let keysReleased = false
    const promiseRef: { current?: Promise<void> } = {}
    const releaseInFlightKeys = () => {
      if (keysReleased) {
        return
      }
      keysReleased = true
      if (generation !== this.sessionGeneration) {
        return
      }
      for (const key of keys) {
        if (
          promiseRef.current === undefined ||
          this.inFlightPromises.get(key) === promiseRef.current
        ) {
          this.inFlightKeys.delete(key)
          this.inFlightPromises.delete(key)
        }
      }
    }

    const run = async (): Promise<void> => {
      const controller = new AbortController()
      this.activeControllers.add(controller)
      const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
      timeout.unref?.()

      try {
        const doFetch: FetchImpl = this.fetchImpl ?? ((url, init) => net.fetch(url, init))
        const headers = this.session.buildSpotifyHeaders({
          contentType: 'application/json',
          accept: 'application/protobuf'
        })
        const usedClientToken = headers['client-token'] ?? null
        const endpointUrl = `${snap.spclientOrigin}${EXTENDED_METADATA_PATH}`

        const backoffGenAtStart = this.errorBackoffGeneration
        const response = await doFetch(endpointUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ entityRequest }),
          credentials: 'omit',
          redirect: 'manual',
          signal: controller.signal
        })

        if (generation !== this.sessionGeneration) {
          await cancelBody(response)
          return
        }

        if (response.status >= 300 && response.status < 400) {
          await cancelBody(response)
          this.recordTransientError()
          logger.warn('extended-metadata', `Rejected unexpected redirect HTTP ${response.status}`)
          return
        }

        if (response.status === 401 || response.status === 403) {
          const rawErrBody = await readBoundedResponseText(
            response,
            MAX_AUTH_ERROR_BODY_BYTES
          ).catch(() => null)
          if (generation !== this.sessionGeneration) {
            return
          }
          const snippet = sanitizeAuthErrorBodySnippet(rawErrBody)
          let clientTokenRejected = false
          if (response.status === 401) {
            this.session.markAccessTokenRejected(token)
            const alreadyRotated =
              this.session.isAccessTokenUsable() && this.session.getSnapshot().accessToken !== token
            if (alreadyRotated) {
              releaseInFlightKeys()
              this.scheduleLanes()
              return
            }
          } else if (
            usedClientToken &&
            (!this.session.isClientTokenUsable() ||
              /client[-_\s]?token|invalid.*client/i.test(rawErrBody ?? ''))
          ) {
            clientTokenRejected = true
            this.session.markClientTokenRejected(usedClientToken)
            const alreadyRotated =
              this.session.isClientTokenUsable() &&
              this.session.getSnapshot().clientToken !== usedClientToken
            if (alreadyRotated) {
              releaseInFlightKeys()
              this.scheduleLanes()
              return
            }
          }
          this.authBackoffUntil = monotonicNow() + AUTH_BACKOFF_MS
          logger.warn(
            'extended-metadata',
            `Auth rejected with HTTP ${response.status}; backing off`,
            snippet ? { body: snippet } : undefined
          )
          if (
            (response.status === 401 || clientTokenRejected) &&
            this.getRuntimeState().isLoggedIn === true
          ) {
            this.session.requestAuthRecovery()
          }
          releaseInFlightKeys()
          this.scheduleLanes()
          return
        }

        if (response.status === 429) {
          const retryMs = parseRetryAfterMs(response.headers.get('retry-after'))
          await cancelBody(response)
          this.errorBackoffUntil = Math.max(this.errorBackoffUntil, monotonicNow() + retryMs)
          this.errorBackoffGeneration += 1
          logger.warn('extended-metadata', `Rate limited (HTTP 429); backing off ${retryMs}ms`)
          this.scheduleLanes()
          return
        }

        if (!response.ok) {
          await cancelBody(response)
          this.recordTransientError()
          logger.warn('extended-metadata', `Request failed with HTTP ${response.status}`)
          return
        }

        const bytes = await readBoundedBody(response, MAX_RESPONSE_BYTES)
        if (generation !== this.sessionGeneration || !this.canActivelyFetch()) {
          return
        }

        if (this.errorBackoffGeneration === backoffGenAtStart) {
          this.consecutiveErrors = 0
          this.errorBackoffUntil = 0
        }

        const decodedItems = decodeBatchedExtensionResponse(bytes)
        const { needsReschedule, hydratedTrackV4s } = this.applyResponseItems(
          decodedItems,
          entityRequest
        )
        // Release in-flight keys BEFORE running hydration callbacks or rescheduling lanes so
        // store updates triggered by hydration never see stale in-flight entries.
        releaseInFlightKeys()
        if (hydratedTrackV4s.length > 0 && this.trackV4HydrationHandler) {
          try {
            this.trackV4HydrationHandler(hydratedTrackV4s)
          } catch {
            // Isolate hydration callback failures from batch processing.
          }
        }
        if (needsReschedule) {
          this.scheduleLanes()
        }
      } catch (error) {
        if (generation !== this.sessionGeneration) {
          return
        }
        const isAbort =
          error instanceof Error &&
          (error.name === 'AbortError' || error.message.toLowerCase().includes('abort'))
        this.recordTransientError()
        if (!isAbort) {
          logger.warn('extended-metadata', 'Extended metadata request failed', error)
        }
      } finally {
        clearTimeout(timeout)
        this.activeControllers.delete(controller)
        releaseInFlightKeys()
      }
    }

    const batchPromise = run()
    promiseRef.current = batchPromise
    if (!keysReleased) {
      for (const key of keys) {
        this.inFlightPromises.set(key, batchPromise)
      }
    }
    return batchPromise
  }

  private recordTransientError(): void {
    this.consecutiveErrors = Math.min(6, this.consecutiveErrors + 1)
    const delay = Math.min(
      MAX_ERROR_BACKOFF_MS,
      BASE_ERROR_BACKOFF_MS * Math.pow(2, this.consecutiveErrors - 1)
    )
    this.errorBackoffUntil = Math.max(this.errorBackoffUntil, monotonicNow() + delay)
    this.errorBackoffGeneration += 1
    this.scheduleLanes()
  }

  private applyResponseItems(
    items: RawExtensionItem[],
    requested: Array<{
      entityUri: string
      query: Array<{ extensionKind: number; etag: string }>
    }>
  ): { needsReschedule: boolean; hydratedTrackV4s: HydratedTrackV4Entry[] } {
    const now = Date.now()
    // Identify invalid tracks where 179 or 10 returned 404 so bogus 185 total_plays=0 is suppressed.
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
    const hydratedTrackV4s: HydratedTrackV4Entry[] = []
    const queuePreresolveSet = new Set(this.demand.queuePreresolveUris ?? [])
    let needsReschedule = false

    this.cache.runBatch(() => {
      for (const item of items) {
        if (!isSafeSpotifyKey(item.entityUri)) continue
        receivedPairs.add(`${item.entityUri}|${item.extensionKind}`)

        if (item.statusCode === 304) {
          const refreshed = this.cache.refreshNotModified(
            item.entityUri,
            item.extensionKind,
            item.etag,
            item.cacheTtlInSeconds,
            now
          )
          if (!refreshed) {
            needsReschedule = true
          } else if (item.extensionKind === EXT_TRACK_V4) {
            const cachedV4 = this.cache.getTrackV4(item.entityUri)
            if (cachedV4?.trackInfo) {
              hydratedTrackV4s.push({ entityUri: item.entityUri, decoded: cachedV4 })
            }
          }
          continue
        }

        const isErrorStatus = item.statusCode !== 200
        if (isErrorStatus) {
          if (item.statusCode === 404 || item.statusCode === 400) {
            this.storeNegative(
              item.entityUri,
              item.extensionKind,
              item.etag,
              item.cacheTtlInSeconds,
              now
            )
            needsReschedule = true
          }
          continue
        }

        const payload = item.value ?? new Uint8Array(0)
        try {
          const decodedTrackV4 = this.decodeAndStoreItem(item, payload, invalidTrackUris, now)
          if (decodedTrackV4) {
            if (decodedTrackV4.trackInfo) {
              hydratedTrackV4s.push({ entityUri: item.entityUri, decoded: decodedTrackV4 })
            }
            if (
              queuePreresolveSet.has(item.entityUri) &&
              decodedTrackV4.canonicalUri &&
              decodedTrackV4.canonicalUri !== item.entityUri &&
              STANDARD_TRACK_URI_RE.test(decodedTrackV4.canonicalUri) &&
              !this.cache.getKindFreshness(decodedTrackV4.canonicalUri, EXT_TRACK_V4, now).isFresh
            ) {
              needsReschedule = true
            }
          }
          if (
            this.cache.isKindNull(item.entityUri, item.extensionKind) ||
            (item.extensionKind === EXT_TRACK_V4 &&
              this.cache.isTrackV4CatalogEmpty(item.entityUri))
          ) {
            needsReschedule = true
          }
        } catch {
          // Isolate malformed individual payload; do not fail batch.
        }
      }

      // If Spotify omitted a requested (entityUri, kind) from a 200 response completely, negative-cache it
      // briefly so we don't spin in an infinite retry loop.
      for (const req of requested) {
        for (const q of req.query) {
          const pair = `${req.entityUri}|${q.extensionKind}`
          if (!receivedPairs.has(pair)) {
            this.storeNegative(req.entityUri, q.extensionKind, '', 300, now)
            needsReschedule = true
          }
        }
      }
    })

    return { needsReschedule, hydratedTrackV4s }
  }

  private storeNegative(
    entityUri: string,
    kind: number,
    etag: string,
    cacheTtlInSeconds: number,
    now: number
  ): void {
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

  private decodeAndStoreItem(
    item: RawExtensionItem,
    payload: Uint8Array,
    invalidTrackUris: Set<string>,
    now: number
  ): DecodedTrackV4 | null {
    const opts = {
      etag: item.etag,
      cacheTtlInSeconds: item.cacheTtlInSeconds,
      source: 'active' as const,
      now
    }

    switch (item.extensionKind) {
      case EXT_VISUAL_IDENTITY_TRAIT:
        this.cache.setLightKind(
          item.entityUri,
          EXT_VISUAL_IDENTITY_TRAIT,
          decodeVisualIdentity(payload),
          opts
        )
        return null
      case EXT_CANVAS_V1:
        this.cache.setLightKind(item.entityUri, EXT_CANVAS_V1, decodeCanvasV1(payload), opts)
        return null
      case EXT_AUDIO_ATTRIBUTES_V2:
        this.cache.setLightKind(
          item.entityUri,
          EXT_AUDIO_ATTRIBUTES_V2,
          decodeAudioAttributesV2(payload),
          opts
        )
        return null
      case EXT_ON_PLATFORM_REPUTATION_TRAIT: {
        const rep = decodeReputationTrait(payload)
        const isInvalidTrack =
          item.entityUri.startsWith('spotify:track:') &&
          (invalidTrackUris.has(item.entityUri) ||
            this.cache.isKindNull(item.entityUri, EXT_VISUAL_IDENTITY_TRAIT) ||
            this.cache.isKindNull(item.entityUri, EXT_TRACK_V4))
        if (isInvalidTrack && (rep.playCount === null || rep.playCount === 0)) {
          this.cache.setLightKind(item.entityUri, EXT_ON_PLATFORM_REPUTATION_TRAIT, null, opts)
        } else {
          this.cache.setLightKind(item.entityUri, EXT_ON_PLATFORM_REPUTATION_TRAIT, rep, opts)
        }
        return null
      }
      case EXT_TRACK_DESCRIPTOR:
        this.cache.setLightKind(
          item.entityUri,
          EXT_TRACK_DESCRIPTOR,
          decodeTrackDescriptors(payload),
          opts
        )
        return null
      case EXT_TRACK_V4: {
        const decoded = decodeTrackV4(payload)
        this.cache.setLightKind(item.entityUri, EXT_TRACK_V4, decoded, opts)
        return decoded
      }
      case EXT_ALBUM_V4:
        this.cache.setLightKind(item.entityUri, EXT_ALBUM_V4, decodeAlbumV4(payload), opts)
        return null
      case EXT_PUBLISHING_METADATA_TRAIT:
        this.cache.setLightKind(
          item.entityUri,
          EXT_PUBLISHING_METADATA_TRAIT,
          decodePublishingMetadata(payload),
          opts
        )
        return null
      case EXT_CONSUMPTION_EXPERIENCE_TRAIT:
        this.cache.setLightKind(
          item.entityUri,
          EXT_CONSUMPTION_EXPERIENCE_TRAIT,
          decodeConsumptionExperience(payload),
          opts
        )
        return null
      case EXT_IDENTITY_TRAIT:
        this.cache.setLightKind(
          item.entityUri,
          EXT_IDENTITY_TRAIT,
          decodeIdentityTrait(payload),
          opts
        )
        return null
      case EXT_LIST_METADATA_V2:
        this.cache.setLightKind(
          item.entityUri,
          EXT_LIST_METADATA_V2,
          decodeListMetadataV2(payload),
          opts
        )
        return null
      case EXT_MIX_STATE:
        this.cache.setLightKind(item.entityUri, EXT_MIX_STATE, decodeMixState(payload), opts)
        return null
      case EXT_THREEBAND_WAVEFORMS:
        this.cache.setWaveform(item.entityUri, decodeThreeBandWaveforms(payload), opts)
        return null
      case EXT_BEATS:
        this.cache.setBeats(item.entityUri, decodeBeats(payload), opts)
        return null
      case EXT_VOCAL_ACTIVITY:
        this.cache.setVocals(item.entityUri, decodeVocalActivity(payload), opts)
        return null
      default:
        return null
    }
  }
}

export const extendedMetadataFetcher = new ExtendedMetadataFetcher(
  extendedMetadataCache,
  undefined,
  undefined,
  spotifySession
)
