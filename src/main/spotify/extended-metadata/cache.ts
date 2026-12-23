import {
  SpotilocalAlbumMeta,
  SpotilocalArtistMeta,
  SpotilocalBeats,
  SpotilocalCanvasMeta,
  SpotilocalColorSet,
  SpotilocalContextMeta,
  SpotilocalLyrics,
  SpotilocalTrackAudioMeta,
  SpotilocalTrackCatalogMeta,
  SpotilocalTrackGenre,
  SpotilocalTrackStatsMeta,
  SpotilocalVisualAsset,
  SpotilocalVocals,
  SpotilocalWaveform
} from '@shared/types/state'
import {
  binVocalsWire,
  binWaveformWire,
  DecodedAlbumV4,
  DecodedIdentityTrait,
  DecodedListMetadataV2,
  DecodedPublishingMetadata,
  DecodedReputationTrait,
  DecodedTrackV4,
  DecodedVisualIdentity,
  encodeBeatsWire,
  encodeVocalsWire,
  encodeWaveformWire,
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
  hasTrackV4Catalog,
  SpotilocalBeatsWire,
  SpotilocalVocalsWire,
  SpotilocalWaveformWire
} from './decoders'

export type MetadataProvenance = 'passive' | 'active'

export type CachedKindRecord<T = unknown> = {
  value: T | null
  etag: string
  expiresAt: number
  source: MetadataProvenance
}

export type TrackMetaFieldValueMap = {
  colors: SpotilocalColorSet | null
  widescreen: SpotilocalVisualAsset | null
  canvas: SpotilocalCanvasMeta | null
  audio: SpotilocalTrackAudioMeta | null
  stats: SpotilocalTrackStatsMeta | null
  genres: SpotilocalTrackGenre[] | null
  catalog: SpotilocalTrackCatalogMeta | null
  waveform: SpotilocalWaveformWire | null
  beats: SpotilocalBeatsWire | null
  vocals: SpotilocalVocalsWire | null
  lyrics: SpotilocalLyrics | null
}

type HeavyKind = typeof EXT_THREEBAND_WAVEFORMS | typeof EXT_BEATS | typeof EXT_VOCAL_ACTIVITY

type CachedWaveformHeavy = {
  kind: typeof EXT_THREEBAND_WAVEFORMS
  uri: string
  decoded: SpotilocalWaveform | null
  wire: SpotilocalWaveformWire | null
  binnedWire: Map<number, SpotilocalWaveformWire>
  bytes: number
  etag: string
  expiresAt: number
  source: MetadataProvenance
}

type CachedBeatsHeavy = {
  kind: typeof EXT_BEATS
  uri: string
  decoded: SpotilocalBeats | null
  wire: SpotilocalBeatsWire | null
  bytes: number
  etag: string
  expiresAt: number
  source: MetadataProvenance
}

type CachedVocalsHeavy = {
  kind: typeof EXT_VOCAL_ACTIVITY
  uri: string
  decoded: SpotilocalVocals | null
  wire: SpotilocalVocalsWire | null
  binnedWire: Map<number, SpotilocalVocalsWire>
  bytes: number
  etag: string
  expiresAt: number
  source: MetadataProvenance
}

type HeavyEntry = CachedWaveformHeavy | CachedBeatsHeavy | CachedVocalsHeavy

type LightEntityBucket = {
  kinds: Map<number, CachedKindRecord>
  memoCatalog?: {
    k10?: CachedKindRecord
    k183?: CachedKindRecord
    value: SpotilocalTrackCatalogMeta | null | undefined
  }
  memoStats?: {
    k185?: CachedKindRecord
    value: SpotilocalTrackStatsMeta | null | undefined
  }
  memoAlbum?: {
    sig: string
    value: SpotilocalAlbumMeta | null | undefined
  }
  memoArtist?: {
    sig: string
    value: SpotilocalArtistMeta | null | undefined
  }
  memoContext?: {
    sig: string
    isPlaylist: boolean
    value: SpotilocalContextMeta | null | undefined
  }
  version: number
}

const DEFAULT_MAX_HEAVY_BYTES = 28 * 1024 * 1024 // 28 MiB
const DEFAULT_MAX_LIGHT_ENTRIES = 1_000
const MAX_BINNED_VARIANTS_PER_ENTRY = 4

const MIN_TTL_MS = 60_000
const DEFAULT_SUCCESS_TTL_MS = 30 * 60_000
const DEFAULT_NEGATIVE_TTL_MS = 10 * 60_000
const MAX_TTL_MS = 24 * 60 * 60_000

const computeExpiry = (cacheTtlInSeconds: number, isNegative: boolean, now: number): number => {
  if (Number.isFinite(cacheTtlInSeconds) && cacheTtlInSeconds > 0) {
    const ms = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, Math.round(cacheTtlInSeconds * 1000)))
    return now + ms
  }
  return now + (isNegative ? DEFAULT_NEGATIVE_TTL_MS : DEFAULT_SUCCESS_TTL_MS)
}

const estimateWaveformBytes = (
  decoded: SpotilocalWaveform | null,
  wire: SpotilocalWaveformWire | null
): number => {
  if (!decoded || !wire) return 128
  const rawBytes =
    decoded.peaks.byteLength +
    decoded.lows.byteLength +
    decoded.mids.byteLength +
    decoded.highs.byteLength
  const wireBytes =
    (wire.peaks.length + wire.lows.length + wire.mids.length + wire.highs.length) * 2
  return rawBytes + wireBytes + 256
}

const estimateBeatsBytes = (
  decoded: SpotilocalBeats | null,
  wire: SpotilocalBeatsWire | null
): number => {
  if (!decoded || !wire) return 128
  const rawBytes =
    decoded.timesMs.byteLength + decoded.beatInBar.byteLength + decoded.barIndices.byteLength
  const wireBytes = (wire.timesMs.length + wire.beatInBar.length + wire.barIndices.length) * 2
  return rawBytes + wireBytes + 256
}

const estimateVocalsBytes = (
  decoded: SpotilocalVocals | null,
  wire: SpotilocalVocalsWire | null
): number => {
  if (!decoded || !wire) return 128
  return decoded.activity.byteLength + wire.activity.length * 2 + 256
}

const isHeavyKind = (kind: number): kind is HeavyKind =>
  kind === EXT_THREEBAND_WAVEFORMS || kind === EXT_BEATS || kind === EXT_VOCAL_ACTIVITY

export class ExtendedMetadataCache {
  private readonly lightMap = new Map<string, LightEntityBucket>()
  private readonly heavyMap = new Map<string, HeavyEntry>()
  private readonly passiveLyricsMap = new Map<
    string,
    { value: SpotilocalLyrics | null; expiresAt: number }
  >()
  private readonly passiveCanvasMap = new Map<
    string,
    { value: SpotilocalCanvasMeta | null; expiresAt: number }
  >()
  private heavyBytes = 0
  private pinnedUris = new Set<string>()
  private listeners = new Set<() => void>()
  private batchDepth = 0
  private dirtyDuringBatch = false
  private mutationVersion = 0

  constructor(
    private readonly maxHeavyBytes = DEFAULT_MAX_HEAVY_BYTES,
    private readonly maxLightEntries = DEFAULT_MAX_LIGHT_ENTRIES
  ) {}

  getVersion(): number {
    return this.mutationVersion
  }

  getHeavyBytes(): number {
    return this.heavyBytes
  }

  getLightEntryCount(): number {
    return this.lightMap.size
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private markDirty(): void {
    this.mutationVersion += 1
    if (this.batchDepth > 0) {
      this.dirtyDuringBatch = true
      return
    }
    this.emitChange()
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  runBatch(fn: () => void): void {
    this.batchDepth += 1
    try {
      fn()
    } finally {
      this.batchDepth -= 1
      if (this.batchDepth === 0 && this.dirtyDuringBatch) {
        this.dirtyDuringBatch = false
        this.emitChange()
      }
    }
  }

  setPinnedUris(uris: Iterable<string>): void {
    this.pinnedUris = new Set(uris)
  }

  private touchLight(uri: string): LightEntityBucket {
    let bucket = this.lightMap.get(uri)
    if (bucket) {
      this.lightMap.delete(uri)
      this.lightMap.set(uri, bucket)
      return bucket
    }
    bucket = { kinds: new Map(), version: 0 }
    this.lightMap.set(uri, bucket)
    this.evictLightIfNeeded()
    return bucket
  }

  private evictLightIfNeeded(): void {
    if (this.lightMap.size <= this.maxLightEntries) {
      return
    }
    for (const uri of this.lightMap.keys()) {
      if (this.lightMap.size <= this.maxLightEntries) {
        break
      }
      if (this.pinnedUris.has(uri)) {
        continue
      }
      this.lightMap.delete(uri)
    }
  }

  private evictPassiveMapIfNeeded<T>(map: Map<string, T>): void {
    if (map.size <= this.maxLightEntries) {
      return
    }
    for (const uri of map.keys()) {
      if (map.size <= this.maxLightEntries) {
        break
      }
      if (this.pinnedUris.has(uri)) {
        continue
      }
      map.delete(uri)
    }
  }

  private evictHeavyIfNeeded(): void {
    if (this.heavyBytes <= this.maxHeavyBytes) {
      return
    }
    for (const [key, entry] of this.heavyMap) {
      if (this.heavyBytes <= this.maxHeavyBytes) {
        break
      }
      if (this.pinnedUris.has(entry.uri)) {
        continue
      }
      this.heavyMap.delete(key)
      this.heavyBytes = Math.max(0, this.heavyBytes - entry.bytes)
      this.markDirty()
    }
  }

  private heavyKey(uri: string, kind: HeavyKind): string {
    return `${uri}|${kind}`
  }

  getKindFreshness(
    uri: string,
    kind: number,
    now = Date.now()
  ): { isFresh: boolean; etag: string; hasEntry: boolean } {
    if (isHeavyKind(kind)) {
      const entry = this.heavyMap.get(this.heavyKey(uri, kind))
      if (!entry) {
        return { isFresh: false, etag: '', hasEntry: false }
      }
      return {
        isFresh: now < entry.expiresAt,
        etag: entry.etag,
        hasEntry: true
      }
    }
    const bucket = this.lightMap.get(uri)
    const rec = bucket?.kinds.get(kind)
    if (!rec) {
      if (kind === EXT_CANVAS_V1) {
        const passive = this.passiveCanvasMap.get(uri)
        if (passive && passive.value === null && now < passive.expiresAt) {
          return { isFresh: true, etag: '', hasEntry: true }
        }
      }
      return { isFresh: false, etag: '', hasEntry: false }
    }
    return {
      isFresh: now < rec.expiresAt,
      etag: rec.etag,
      hasEntry: true
    }
  }

  isKindNull(uri: string, kind: number): boolean {
    if (isHeavyKind(kind)) {
      const entry = this.heavyMap.get(this.heavyKey(uri, kind))
      return Boolean(entry && entry.decoded === null)
    }
    const rec = this.lightMap.get(uri)?.kinds.get(kind)
    if (rec) {
      return rec.value === null
    }
    if (kind === EXT_CANVAS_V1) {
      const passive = this.passiveCanvasMap.get(uri)
      return Boolean(passive && passive.value === null)
    }
    return false
  }

  refreshNotModified(
    uri: string,
    kind: number,
    etag: string,
    cacheTtlInSeconds: number,
    now = Date.now()
  ): boolean {
    if (isHeavyKind(kind)) {
      const key = this.heavyKey(uri, kind)
      const entry = this.heavyMap.get(key)
      if (!entry) {
        return false
      }
      entry.etag = etag || entry.etag
      entry.expiresAt = computeExpiry(cacheTtlInSeconds, entry.decoded === null, now)
      this.heavyMap.delete(key)
      this.heavyMap.set(key, entry)
      return true
    }
    const bucket = this.lightMap.get(uri)
    const rec = bucket?.kinds.get(kind)
    if (!rec) {
      return false
    }
    rec.etag = etag || rec.etag
    rec.expiresAt = computeExpiry(cacheTtlInSeconds, rec.value === null, now)
    this.lightMap.delete(uri)
    this.lightMap.set(uri, bucket!)
    return true
  }

  setLightKind<T>(
    uri: string,
    kind: number,
    value: T | null,
    options: { etag?: string; cacheTtlInSeconds?: number; source: MetadataProvenance; now?: number }
  ): void {
    const now = options.now ?? Date.now()
    const bucket = this.touchLight(uri)
    const prev = bucket.kinds.get(kind)
    const next: CachedKindRecord<T> = {
      value,
      etag: options.etag ?? '',
      expiresAt: computeExpiry(options.cacheTtlInSeconds ?? 0, value === null, now),
      source: options.source
    }
    // Preserve passive provenance if passive data was already written and incoming is also passive.
    if (prev && prev.source === 'passive' && options.source === 'active' && value === null) {
      // Do not overwrite good passive data with an active 404, but refresh expiry/etag
      // so the preserved passive entry backs off from repeated active refetches.
      if (prev.value !== null) {
        prev.expiresAt = computeExpiry(options.cacheTtlInSeconds ?? 0, true, now)
        if (options.etag) {
          prev.etag = options.etag
        }
        return
      }
    }
    bucket.kinds.set(kind, next)
    bucket.version += 1
    this.markDirty()
  }

  setWaveform(
    uri: string,
    decoded: SpotilocalWaveform | null,
    options: { etag?: string; cacheTtlInSeconds?: number; source: MetadataProvenance; now?: number }
  ): void {
    const now = options.now ?? Date.now()
    const key = this.heavyKey(uri, EXT_THREEBAND_WAVEFORMS)
    const existing = this.heavyMap.get(key)
    if (existing) {
      this.heavyBytes = Math.max(0, this.heavyBytes - existing.bytes)
      this.heavyMap.delete(key)
    }
    const wire = decoded ? encodeWaveformWire(decoded) : null
    const bytes = estimateWaveformBytes(decoded, wire)
    const entry: CachedWaveformHeavy = {
      kind: EXT_THREEBAND_WAVEFORMS,
      uri,
      decoded,
      wire,
      binnedWire: new Map(),
      bytes,
      etag: options.etag ?? '',
      expiresAt: computeExpiry(options.cacheTtlInSeconds ?? 0, decoded === null, now),
      source: options.source
    }
    this.heavyMap.set(key, entry)
    this.heavyBytes += bytes
    this.evictHeavyIfNeeded()
    this.markDirty()
  }

  setBeats(
    uri: string,
    decoded: SpotilocalBeats | null,
    options: { etag?: string; cacheTtlInSeconds?: number; source: MetadataProvenance; now?: number }
  ): void {
    const now = options.now ?? Date.now()
    const key = this.heavyKey(uri, EXT_BEATS)
    const existing = this.heavyMap.get(key)
    if (existing) {
      this.heavyBytes = Math.max(0, this.heavyBytes - existing.bytes)
      this.heavyMap.delete(key)
    }
    const wire = decoded ? encodeBeatsWire(decoded) : null
    const bytes = estimateBeatsBytes(decoded, wire)
    const entry: CachedBeatsHeavy = {
      kind: EXT_BEATS,
      uri,
      decoded,
      wire,
      bytes,
      etag: options.etag ?? '',
      expiresAt: computeExpiry(options.cacheTtlInSeconds ?? 0, decoded === null, now),
      source: options.source
    }
    this.heavyMap.set(key, entry)
    this.heavyBytes += bytes
    this.evictHeavyIfNeeded()
    this.markDirty()
  }

  setVocals(
    uri: string,
    decoded: SpotilocalVocals | null,
    options: { etag?: string; cacheTtlInSeconds?: number; source: MetadataProvenance; now?: number }
  ): void {
    const now = options.now ?? Date.now()
    const key = this.heavyKey(uri, EXT_VOCAL_ACTIVITY)
    const existing = this.heavyMap.get(key)
    if (existing) {
      this.heavyBytes = Math.max(0, this.heavyBytes - existing.bytes)
      this.heavyMap.delete(key)
    }
    const wire = decoded ? encodeVocalsWire(decoded) : null
    const bytes = estimateVocalsBytes(decoded, wire)
    const entry: CachedVocalsHeavy = {
      kind: EXT_VOCAL_ACTIVITY,
      uri,
      decoded,
      wire,
      binnedWire: new Map(),
      bytes,
      etag: options.etag ?? '',
      expiresAt: computeExpiry(options.cacheTtlInSeconds ?? 0, decoded === null, now),
      source: options.source
    }
    this.heavyMap.set(key, entry)
    this.heavyBytes += bytes
    this.evictHeavyIfNeeded()
    this.markDirty()
  }

  setPassiveLyrics(uri: string, lyrics: SpotilocalLyrics | null, now = Date.now()): void {
    const existing = this.passiveLyricsMap.get(uri)
    if (existing && existing.value === null && lyrics === null) {
      existing.expiresAt = now + DEFAULT_NEGATIVE_TTL_MS
      return
    }
    this.passiveLyricsMap.delete(uri)
    this.passiveLyricsMap.set(uri, {
      value: lyrics,
      expiresAt: now + (lyrics === null ? DEFAULT_NEGATIVE_TTL_MS : DEFAULT_SUCCESS_TTL_MS)
    })
    this.evictPassiveMapIfNeeded(this.passiveLyricsMap)
    this.markDirty()
  }

  setPassiveCanvas(uri: string, canvas: SpotilocalCanvasMeta | null, now = Date.now()): void {
    const existing = this.passiveCanvasMap.get(uri)
    if (
      existing &&
      existing.value?.url === canvas?.url &&
      existing.value?.type === canvas?.type &&
      existing.value?.poster === canvas?.poster
    ) {
      existing.expiresAt =
        now + (canvas === null ? DEFAULT_NEGATIVE_TTL_MS : DEFAULT_SUCCESS_TTL_MS)
      return
    }
    this.passiveCanvasMap.delete(uri)
    this.passiveCanvasMap.set(uri, {
      value: canvas,
      expiresAt: now + (canvas === null ? DEFAULT_NEGATIVE_TTL_MS : DEFAULT_SUCCESS_TTL_MS)
    })
    this.evictPassiveMapIfNeeded(this.passiveCanvasMap)
    this.markDirty()
  }

  // --- Read / Projection getters (return `undefined` when uncached, `null` when confirmed 404) ---

  getTrackColors(uri: string): SpotilocalColorSet | null | undefined {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_VISUAL_IDENTITY_TRAIT)
    if (!rec) return undefined
    const visual = rec.value as DecodedVisualIdentity | null
    return visual ? visual.colors : null
  }

  getTrackWidescreen(uri: string): SpotilocalVisualAsset | null | undefined {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_VISUAL_IDENTITY_TRAIT)
    if (!rec) return undefined
    const visual = rec.value as DecodedVisualIdentity | null
    return visual ? visual.widescreen : null
  }

  getTrackCanvas(uri: string): SpotilocalCanvasMeta | null | undefined {
    const activeRec = this.lightMap.get(uri)?.kinds.get(EXT_CANVAS_V1)
    if (activeRec && activeRec.value !== null) {
      return activeRec.value as SpotilocalCanvasMeta
    }
    const passive = this.passiveCanvasMap.get(uri)
    if (passive && passive.value !== null) {
      return passive.value
    }
    if (activeRec || passive) {
      return null
    }
    return undefined
  }

  getTrackAudio(uri: string): SpotilocalTrackAudioMeta | null | undefined {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_AUDIO_ATTRIBUTES_V2)
    if (!rec) return undefined
    return rec.value as SpotilocalTrackAudioMeta | null
  }

  getTrackStats(uri: string): SpotilocalTrackStatsMeta | null | undefined {
    const bucket = this.lightMap.get(uri)
    if (!bucket) return undefined
    const k185 = bucket.kinds.get(EXT_ON_PLATFORM_REPUTATION_TRAIT)
    if (!k185) return undefined
    if (bucket.memoStats && bucket.memoStats.k185 === k185) {
      return bucket.memoStats.value
    }
    const rep = k185.value as DecodedReputationTrait | null
    const value: SpotilocalTrackStatsMeta | null =
      rep && rep.playCount !== null ? { playCount: rep.playCount } : null
    bucket.memoStats = { k185, value }
    return value
  }

  getTrackGenres(uri: string): SpotilocalTrackGenre[] | null | undefined {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_TRACK_DESCRIPTOR)
    if (!rec) return undefined
    return rec.value as SpotilocalTrackGenre[] | null
  }

  getTrackV4(uri: string): DecodedTrackV4 | null | undefined {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_TRACK_V4)
    if (!rec) return undefined
    return rec.value as DecodedTrackV4 | null
  }

  /**
   * True when `EXT_TRACK_V4` has settled for `uri` without any catalog fields (either 404 `null`
   * or a `trackInfo`-only payload). Separate from `isKindNull` so valid `trackInfo`-only tracks
   * are never treated as invalid tracks during `playCount === 0` suppression.
   */
  isTrackV4CatalogEmpty(uri: string): boolean {
    const rec = this.lightMap.get(uri)?.kinds.get(EXT_TRACK_V4)
    if (!rec) return false
    return !hasTrackV4Catalog(rec.value as DecodedTrackV4 | null)
  }

  getTrackCatalog(uri: string): SpotilocalTrackCatalogMeta | null | undefined {
    const bucket = this.lightMap.get(uri)
    if (!bucket) return undefined
    const k10 = bucket.kinds.get(EXT_TRACK_V4)
    const k183 = bucket.kinds.get(EXT_PUBLISHING_METADATA_TRAIT)
    if (!k10 && !k183) return undefined
    const rawT4 = (k10?.value as DecodedTrackV4 | null) ?? null
    const t4 = hasTrackV4Catalog(rawT4) ? rawT4 : null
    const pub = (k183?.value as DecodedPublishingMetadata | null) ?? null
    if (!t4 && !pub) {
      // Do not emit premature `catalog: null` while either kind is still pending (e.g. when queue
      // pre-resolution fetched `EXT_TRACK_V4` alone before `EXT_PUBLISHING_METADATA_TRAIT`).
      return k10 !== undefined && k183 !== undefined ? null : undefined
    }
    if (bucket.memoCatalog && bucket.memoCatalog.k10 === k10 && bucket.memoCatalog.k183 === k183) {
      return bucket.memoCatalog.value
    }
    const release = pub?.releaseDate ?? t4?.releaseDate ?? null
    const value: SpotilocalTrackCatalogMeta = {
      isrc: t4?.isrc ?? null,
      label: t4?.label ?? null,
      releaseDate: release?.date ?? null,
      releaseDatePrecision: release?.precision ?? null,
      popularity: t4?.popularity ?? null,
      discNumber: t4?.discNumber ?? null,
      trackNumber: t4?.trackNumber ?? null,
      durationMs: t4?.durationMs ?? null,
      languages: t4?.languages ?? [],
      canonicalUri: t4?.canonicalUri ?? null,
      originalTitle: t4?.originalTitle ?? null,
      versionTitle: t4?.versionTitle ?? null
    }
    bucket.memoCatalog = { k10, k183, value }
    return value
  }

  getTrackCatalogWithFallback(
    exposedUri: string,
    fallbackUris: readonly string[]
  ): SpotilocalTrackCatalogMeta | null | undefined {
    if (fallbackUris.length === 0) {
      return this.getTrackCatalog(exposedUri)
    }
    const hasKindCatalogData = (kind: number, rec: CachedKindRecord): boolean =>
      kind === EXT_TRACK_V4
        ? hasTrackV4Catalog(rec.value as DecodedTrackV4 | null)
        : rec.value !== null
    const resolveKind = (kind: number): CachedKindRecord | undefined => {
      const direct = this.lightMap.get(exposedUri)?.kinds.get(kind)
      if (direct === undefined) {
        return undefined
      }
      if (hasKindCatalogData(kind, direct)) {
        return direct
      }
      let sawFallbackNull = false
      for (const fallbackUri of fallbackUris) {
        const alt = this.lightMap.get(fallbackUri)?.kinds.get(kind)
        if (alt && hasKindCatalogData(kind, alt)) {
          return alt
        }
        if (alt && !hasKindCatalogData(kind, alt)) {
          sawFallbackNull = true
        }
      }
      return sawFallbackNull ? direct : undefined
    }

    const k10 = resolveKind(EXT_TRACK_V4)
    const k183 = resolveKind(EXT_PUBLISHING_METADATA_TRAIT)
    if (!k10 && !k183) {
      return undefined
    }
    const rawT4 = (k10?.value as DecodedTrackV4 | null) ?? null
    const t4 = hasTrackV4Catalog(rawT4) ? rawT4 : null
    const pub = (k183?.value as DecodedPublishingMetadata | null) ?? null
    if (!t4 && !pub) {
      return k10 !== undefined && k183 !== undefined ? null : undefined
    }
    const primaryBucket = this.lightMap.get(exposedUri)
    if (
      primaryBucket?.memoCatalog &&
      primaryBucket.memoCatalog.k10 === k10 &&
      primaryBucket.memoCatalog.k183 === k183
    ) {
      return primaryBucket.memoCatalog.value
    }
    const release = pub?.releaseDate ?? t4?.releaseDate ?? null
    const value: SpotilocalTrackCatalogMeta = {
      isrc: t4?.isrc ?? null,
      label: t4?.label ?? null,
      releaseDate: release?.date ?? null,
      releaseDatePrecision: release?.precision ?? null,
      popularity: t4?.popularity ?? null,
      discNumber: t4?.discNumber ?? null,
      trackNumber: t4?.trackNumber ?? null,
      durationMs: t4?.durationMs ?? null,
      languages: t4?.languages ?? [],
      canonicalUri: t4?.canonicalUri ?? null,
      originalTitle: t4?.originalTitle ?? null,
      versionTitle: t4?.versionTitle ?? null
    }
    if (primaryBucket) {
      primaryBucket.memoCatalog = { k10, k183, value }
    }
    return value
  }

  getTrackWaveformWire(
    uri: string,
    bins: number | null
  ): SpotilocalWaveformWire | null | undefined {
    const key = this.heavyKey(uri, EXT_THREEBAND_WAVEFORMS)
    const entry = this.heavyMap.get(key) as CachedWaveformHeavy | undefined
    if (!entry) return undefined
    if (!entry.decoded || !entry.wire) return null
    if (bins === null || bins >= entry.decoded.sampleCount) {
      return entry.wire
    }
    const cachedBinned = entry.binnedWire.get(bins)
    if (cachedBinned) {
      return cachedBinned
    }
    const binned = binWaveformWire(entry.decoded, bins)
    if (entry.binnedWire.size >= MAX_BINNED_VARIANTS_PER_ENTRY) {
      const oldestKey = entry.binnedWire.keys().next().value
      if (oldestKey !== undefined) {
        entry.binnedWire.delete(oldestKey)
      }
    }
    entry.binnedWire.set(bins, binned)
    return binned
  }

  getTrackBeatsWire(uri: string): SpotilocalBeatsWire | null | undefined {
    const key = this.heavyKey(uri, EXT_BEATS)
    const entry = this.heavyMap.get(key) as CachedBeatsHeavy | undefined
    if (!entry) return undefined
    return entry.wire
  }

  getTrackVocalsWire(uri: string, bins: number | null): SpotilocalVocalsWire | null | undefined {
    const key = this.heavyKey(uri, EXT_VOCAL_ACTIVITY)
    const entry = this.heavyMap.get(key) as CachedVocalsHeavy | undefined
    if (!entry) return undefined
    if (!entry.decoded || !entry.wire) return null
    if (bins === null || bins >= entry.decoded.sampleCount) {
      return entry.wire
    }
    const cachedBinned = entry.binnedWire.get(bins)
    if (cachedBinned) {
      return cachedBinned
    }
    const binned = binVocalsWire(entry.decoded, bins)
    if (entry.binnedWire.size >= MAX_BINNED_VARIANTS_PER_ENTRY) {
      const oldestKey = entry.binnedWire.keys().next().value
      if (oldestKey !== undefined) {
        entry.binnedWire.delete(oldestKey)
      }
    }
    entry.binnedWire.set(bins, binned)
    return binned
  }

  getTrackLyrics(uri: string): SpotilocalLyrics | null | undefined {
    const entry = this.passiveLyricsMap.get(uri)
    if (!entry) return undefined
    return entry.value
  }

  getAlbumMeta(uri: string): SpotilocalAlbumMeta | null | undefined {
    const bucket = this.lightMap.get(uri)
    if (!bucket) return undefined
    const k9 = bucket.kinds.get(EXT_ALBUM_V4)
    const k178 = bucket.kinds.get(EXT_IDENTITY_TRAIT)
    const k182 = bucket.kinds.get(EXT_CONSUMPTION_EXPERIENCE_TRAIT)
    const k183 = bucket.kinds.get(EXT_PUBLISHING_METADATA_TRAIT)
    const k205 = bucket.kinds.get(EXT_LIST_METADATA_V2)
    if (!k9 && !k178 && !k182 && !k183 && !k205) return undefined

    const sig = String(bucket.version)
    if (bucket.memoAlbum && bucket.memoAlbum.sig === sig) {
      return bucket.memoAlbum.value
    }

    const a4 = (k9?.value as DecodedAlbumV4 | null) ?? null
    const id = (k178?.value as DecodedIdentityTrait | null) ?? null
    const dur = (k182?.value as number | null) ?? null
    const pub = (k183?.value as DecodedPublishingMetadata | null) ?? null
    const list = (k205?.value as DecodedListMetadataV2 | null) ?? null

    let value: SpotilocalAlbumMeta | null = null
    if (a4 || id || dur !== null || pub || list) {
      value = {
        releaseType: id?.type ?? null,
        releaseDate: pub?.releaseDate?.date ?? null,
        releaseDatePrecision: pub?.releaseDate?.precision ?? null,
        label: a4?.label ?? null,
        upc: a4?.upc ?? null,
        copyrights: pub?.copyrights ?? [],
        trackCount: list?.trackCount ?? null,
        totalDurationMs: dur,
        discCount: a4?.discCount ?? null,
        originalTitle: a4?.originalTitle ?? null,
        versionTitle: a4?.versionTitle ?? null
      }
    }
    bucket.memoAlbum = { sig, value }
    return value
  }

  getArtistMeta(uri: string): SpotilocalArtistMeta | null | undefined {
    const bucket = this.lightMap.get(uri)
    if (!bucket) return undefined
    const k178 = bucket.kinds.get(EXT_IDENTITY_TRAIT)
    const k179 = bucket.kinds.get(EXT_VISUAL_IDENTITY_TRAIT)
    const k185 = bucket.kinds.get(EXT_ON_PLATFORM_REPUTATION_TRAIT)
    if (!k178 && !k179 && !k185) return undefined

    const sig = String(bucket.version)
    if (bucket.memoArtist && bucket.memoArtist.sig === sig) {
      return bucket.memoArtist.value
    }

    const id = (k178?.value as DecodedIdentityTrait | null) ?? null
    const vis = (k179?.value as DecodedVisualIdentity | null) ?? null
    const rep = (k185?.value as DecodedReputationTrait | null) ?? null

    let value: SpotilocalArtistMeta | null = null
    if (id || vis || rep) {
      value = {
        name: id?.name ?? null,
        description: id?.description ?? null,
        images: vis?.images ?? null,
        banner: vis?.wideBanner ?? null,
        colors: vis?.colors ?? null,
        followers: rep?.followers ?? null,
        monthlyListeners: rep?.monthlyListeners ?? null,
        isVerified: rep?.isVerified ?? false,
        aiPersona: rep?.aiPersona ?? null
      }
    }
    bucket.memoArtist = { sig, value }
    return value
  }

  getContextMeta(uri: string, isPlaylist: boolean): SpotilocalContextMeta | null | undefined {
    const bucket = this.lightMap.get(uri)
    if (!bucket) return undefined
    const k178 = bucket.kinds.get(EXT_IDENTITY_TRAIT)
    const k179 = bucket.kinds.get(EXT_VISUAL_IDENTITY_TRAIT)
    const k185 = bucket.kinds.get(EXT_ON_PLATFORM_REPUTATION_TRAIT)
    const k205 = bucket.kinds.get(EXT_LIST_METADATA_V2)
    const k225 = isPlaylist ? bucket.kinds.get(EXT_MIX_STATE) : undefined
    if (!k178 && !k179 && !k185 && !k205 && !k225) return undefined

    const sig = String(bucket.version)
    if (
      bucket.memoContext &&
      bucket.memoContext.sig === sig &&
      bucket.memoContext.isPlaylist === isPlaylist
    ) {
      return bucket.memoContext.value
    }

    const id = (k178?.value as DecodedIdentityTrait | null) ?? null
    const vis = (k179?.value as DecodedVisualIdentity | null) ?? null
    const rep = (k185?.value as DecodedReputationTrait | null) ?? null
    const list = (k205?.value as DecodedListMetadataV2 | null) ?? null
    const mix = k225 !== undefined ? (k225.value as boolean | null) : null

    let value: SpotilocalContextMeta | null = null
    if (id || vis || rep || list || mix !== null) {
      value = {
        type: id?.type ?? null,
        name: id?.name ?? list?.name ?? null,
        description: id?.description ?? null,
        owner: id?.owner ?? null,
        contributors: id?.contributors ?? [],
        images: vis?.images ?? null,
        banner: vis?.wideBanner ?? null,
        colors: vis?.colors ?? null,
        followers: rep?.followers ?? null,
        trackCount: list?.trackCount ?? null,
        format: list?.format ?? null,
        isMixed: isPlaylist ? mix : null
      }
    }
    bucket.memoContext = { sig, isPlaylist, value }
    return value
  }

  clearActiveEntries(): void {
    let changed = false
    for (const [uri, bucket] of this.lightMap) {
      let bucketChanged = false
      for (const [kind, rec] of bucket.kinds) {
        if (rec.source === 'active') {
          bucket.kinds.delete(kind)
          bucketChanged = true
        }
      }
      if (bucketChanged) {
        bucket.version += 1
        bucket.memoCatalog = undefined
        bucket.memoStats = undefined
        bucket.memoAlbum = undefined
        bucket.memoArtist = undefined
        bucket.memoContext = undefined
        changed = true
        if (bucket.kinds.size === 0) {
          this.lightMap.delete(uri)
        }
      }
    }

    for (const [key, entry] of this.heavyMap) {
      if (entry.source === 'active') {
        this.heavyMap.delete(key)
        this.heavyBytes = Math.max(0, this.heavyBytes - entry.bytes)
        changed = true
      }
    }

    if (changed) {
      this.markDirty()
    }
  }

  clearAll(): void {
    const hadAny =
      this.lightMap.size > 0 ||
      this.heavyMap.size > 0 ||
      this.passiveLyricsMap.size > 0 ||
      this.passiveCanvasMap.size > 0
    this.lightMap.clear()
    this.heavyMap.clear()
    this.passiveLyricsMap.clear()
    this.passiveCanvasMap.clear()
    this.heavyBytes = 0
    this.pinnedUris.clear()
    if (hadAny) {
      this.markDirty()
    }
  }
}

export const extendedMetadataCache = new ExtendedMetadataCache()
