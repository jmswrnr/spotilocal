import {
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalAlbum,
  type SpotilocalAlbumMeta,
  type SpotilocalArtist,
  type SpotilocalArtistMeta,
  type SpotilocalAudiobook,
  type SpotilocalAuthor,
  type SpotilocalBeats,
  type SpotilocalCanvasMeta,
  type SpotilocalContext,
  type SpotilocalContextMeta,
  type SpotilocalCurrent,
  type SpotilocalCurrentPlayable,
  type SpotilocalCurvePoint,
  type SpotilocalImages,
  type SpotilocalImageSize,
  type SpotilocalLookupResponse,
  type SpotilocalLyricLine,
  type SpotilocalLyrics,
  type SpotilocalMeta,
  type SpotilocalMetaPatch,
  type SpotilocalPlayableItem,
  type SpotilocalServerMessage,
  type SpotilocalShow,
  type SpotilocalState,
  type SpotilocalStatePatch,
  type SpotilocalTrackMeta,
  type SpotilocalTransitionCurves,
  type SpotilocalTransitionEffects,
  type SpotilocalTransitionKind,
  type SpotilocalVisualAsset,
  type SpotilocalVocals,
  type SpotilocalWaveform
} from './types.js'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

const isSafeKey = (key: string): boolean => key.length > 0 && !FORBIDDEN_KEYS.has(key)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const SIZE_FALLBACK_ORDER: Record<SpotilocalImageSize, readonly SpotilocalImageSize[]> = {
  large: ['large', 'medium', 'small'],
  medium: ['medium', 'large', 'small'],
  small: ['small', 'medium', 'large']
}

const pickImageSize = (
  images: SpotilocalImages | null | undefined,
  preferredSize: SpotilocalImageSize
): string | null => {
  if (!images) {
    return null
  }
  const order = SIZE_FALLBACK_ORDER[preferredSize] ?? SIZE_FALLBACK_ORDER.large
  for (const size of order) {
    const url = images[size]
    if (url) {
      return url
    }
  }
  return null
}

const isSpotilocalImages = (value: unknown): value is SpotilocalImages => {
  if (!value || typeof value !== 'object') {
    return false
  }
  return 'small' in value || 'medium' in value || 'large' in value
}

const formatArtists = (
  artists:
    | readonly (Pick<SpotilocalArtist | SpotilocalAuthor, 'name'> | string | null | undefined)[]
    | null
    | undefined
): string => {
  if (!Array.isArray(artists)) {
    return ''
  }
  return artists
    .map((artist) =>
      typeof artist === 'string'
        ? artist
        : isRecord(artist) && typeof artist.name === 'string'
          ? artist.name
          : ''
    )
    .filter((name): name is string => Boolean(name))
    .join(', ')
}

// --- Base64 TypedArray decoding (zero-dependency, endianness-safe, non-mutating) ---

const decodeBase64ToUint8Array = (raw: string): Uint8Array | null => {
  try {
    const fromBase64 = (Uint8Array as unknown as { fromBase64?: (input: string) => Uint8Array })
      .fromBase64
    if (typeof fromBase64 === 'function') {
      return fromBase64(raw)
    }
    if (typeof globalThis.atob !== 'function') {
      return null
    }
    const binary = globalThis.atob(raw)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return bytes
  } catch {
    return null
  }
}

const decodeBase64ToFloat32ArrayLE = (raw: string): Float32Array | null => {
  const bytes = decodeBase64ToUint8Array(raw)
  if (!bytes || bytes.byteLength % 4 !== 0) {
    return null
  }
  const count = bytes.byteLength / 4
  if (IS_LITTLE_ENDIAN && bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, count)
  }
  const out = new Float32Array(count)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i++) {
    out[i] = view.getFloat32(i * 4, true)
  }
  return out
}

const decodeBase64ToUint16ArrayLE = (raw: string): Uint16Array | null => {
  const bytes = decodeBase64ToUint8Array(raw)
  if (!bytes || bytes.byteLength % 2 !== 0) {
    return null
  }
  const count = bytes.byteLength / 2
  if (IS_LITTLE_ENDIAN && bytes.byteOffset % 2 === 0) {
    return new Uint16Array(bytes.buffer, bytes.byteOffset, count)
  }
  const out = new Uint16Array(count)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < count; i++) {
    out[i] = view.getUint16(i * 2, true)
  }
  return out
}

// Internal WeakMap caches so repeated `decodeSpotilocalMeta()` / `decodeSpotilocalMetaPatch()`
// calls preserve `===` references for untouched wire (and already-decoded) timelines and
// `SpotilocalTrackMeta` wrappers instead of allocating fresh TypedArrays mid-song.
const decodedWaveformCache = new WeakMap<object, SpotilocalWaveform | null>()
const decodedBeatsCache = new WeakMap<object, SpotilocalBeats | null>()
const decodedVocalsCache = new WeakMap<object, SpotilocalVocals | null>()
const decodedTrackMetaCache = new WeakMap<object, Partial<SpotilocalTrackMeta>>()

const decodeWaveformValue = (raw: unknown): SpotilocalWaveform | null => {
  if (raw === null) return null
  if (!isRecord(raw)) return null
  if (decodedWaveformCache.has(raw)) {
    return decodedWaveformCache.get(raw) ?? null
  }
  const peaks =
    raw.peaks instanceof Uint8Array
      ? raw.peaks
      : typeof raw.peaks === 'string'
        ? decodeBase64ToUint8Array(raw.peaks)
        : null
  const lows =
    raw.lows instanceof Uint8Array
      ? raw.lows
      : typeof raw.lows === 'string'
        ? decodeBase64ToUint8Array(raw.lows)
        : null
  const mids =
    raw.mids instanceof Uint8Array
      ? raw.mids
      : typeof raw.mids === 'string'
        ? decodeBase64ToUint8Array(raw.mids)
        : null
  const highs =
    raw.highs instanceof Uint8Array
      ? raw.highs
      : typeof raw.highs === 'string'
        ? decodeBase64ToUint8Array(raw.highs)
        : null
  if (!peaks || !lows || !mids || !highs) {
    decodedWaveformCache.set(raw, null)
    return null
  }
  const sampleCount =
    typeof raw.sampleCount === 'number' && Number.isFinite(raw.sampleCount)
      ? Math.min(Math.floor(raw.sampleCount), peaks.length, lows.length, mids.length, highs.length)
      : Math.min(peaks.length, lows.length, mids.length, highs.length)
  if (sampleCount <= 0) {
    decodedWaveformCache.set(raw, null)
    return null
  }
  const decoded: SpotilocalWaveform = {
    sampleRate:
      typeof raw.sampleRate === 'number' && Number.isFinite(raw.sampleRate) && raw.sampleRate > 0
        ? raw.sampleRate
        : 44100,
    sampleWindowSizeMs:
      typeof raw.sampleWindowSizeMs === 'number' &&
      Number.isFinite(raw.sampleWindowSizeMs) &&
      raw.sampleWindowSizeMs > 0
        ? raw.sampleWindowSizeMs
        : 20,
    sampleCount,
    durationMs:
      typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0
        ? raw.durationMs
        : 0,
    peaks,
    lows,
    mids,
    highs
  }
  decodedWaveformCache.set(raw, decoded)
  decodedWaveformCache.set(decoded, decoded)
  return decoded
}

const decodeBeatsValue = (raw: unknown): SpotilocalBeats | null => {
  if (raw === null) return null
  if (!isRecord(raw)) return null
  if (decodedBeatsCache.has(raw)) {
    return decodedBeatsCache.get(raw) ?? null
  }
  const timesMs =
    raw.timesMs instanceof Float32Array
      ? raw.timesMs
      : typeof raw.timesMs === 'string'
        ? decodeBase64ToFloat32ArrayLE(raw.timesMs)
        : null
  const beatInBar =
    raw.beatInBar instanceof Uint8Array
      ? raw.beatInBar
      : typeof raw.beatInBar === 'string'
        ? decodeBase64ToUint8Array(raw.beatInBar)
        : null
  const barIndices =
    raw.barIndices instanceof Uint16Array
      ? raw.barIndices
      : typeof raw.barIndices === 'string'
        ? decodeBase64ToUint16ArrayLE(raw.barIndices)
        : null
  if (!timesMs || !beatInBar || !barIndices) {
    decodedBeatsCache.set(raw, null)
    return null
  }
  const count =
    typeof raw.count === 'number' && Number.isFinite(raw.count)
      ? Math.min(Math.floor(raw.count), timesMs.length, beatInBar.length, barIndices.length)
      : Math.min(timesMs.length, beatInBar.length, barIndices.length)
  if (count <= 0) {
    decodedBeatsCache.set(raw, null)
    return null
  }
  const decoded: SpotilocalBeats = {
    beatsPerBar:
      typeof raw.beatsPerBar === 'number' && Number.isFinite(raw.beatsPerBar) && raw.beatsPerBar > 0
        ? raw.beatsPerBar
        : 4,
    count,
    timesMs,
    beatInBar,
    barIndices
  }
  decodedBeatsCache.set(raw, decoded)
  decodedBeatsCache.set(decoded, decoded)
  return decoded
}

const decodeVocalsValue = (raw: unknown): SpotilocalVocals | null => {
  if (raw === null) return null
  if (!isRecord(raw)) return null
  if (decodedVocalsCache.has(raw)) {
    return decodedVocalsCache.get(raw) ?? null
  }
  const activity =
    raw.activity instanceof Uint8Array
      ? raw.activity
      : typeof raw.activity === 'string'
        ? decodeBase64ToUint8Array(raw.activity)
        : null
  if (!activity || activity.length === 0) {
    decodedVocalsCache.set(raw, null)
    return null
  }
  const sampleCount =
    typeof raw.sampleCount === 'number' && Number.isFinite(raw.sampleCount)
      ? Math.min(Math.floor(raw.sampleCount), activity.length)
      : activity.length
  if (sampleCount <= 0) {
    decodedVocalsCache.set(raw, null)
    return null
  }
  const decoded: SpotilocalVocals = {
    sampleRate:
      typeof raw.sampleRate === 'number' && Number.isFinite(raw.sampleRate) && raw.sampleRate > 0
        ? raw.sampleRate
        : 22050,
    sampleWindowSizeMs:
      typeof raw.sampleWindowSizeMs === 'number' &&
      Number.isFinite(raw.sampleWindowSizeMs) &&
      raw.sampleWindowSizeMs > 0
        ? raw.sampleWindowSizeMs
        : 14.2857142857,
    sampleCount,
    durationMs:
      typeof raw.durationMs === 'number' && Number.isFinite(raw.durationMs) && raw.durationMs > 0
        ? raw.durationMs
        : 0,
    peak: typeof raw.peak === 'number' && Number.isFinite(raw.peak) && raw.peak > 0 ? raw.peak : 0,
    activity
  }
  decodedVocalsCache.set(raw, decoded)
  decodedVocalsCache.set(decoded, decoded)
  return decoded
}

const decodeTrackMetaEntry = (raw: unknown): Partial<SpotilocalTrackMeta> => {
  if (!isRecord(raw)) {
    return {}
  }
  const cached = decodedTrackMetaCache.get(raw)
  if (cached !== undefined) {
    return cached
  }
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeKey(key) || value === undefined) continue
    if (key === 'waveform') {
      out.waveform = decodeWaveformValue(value)
    } else if (key === 'beats') {
      out.beats = decodeBeatsValue(value)
    } else if (key === 'vocals') {
      out.vocals = decodeVocalsValue(value)
    } else {
      out[key] = value
    }
  }
  const decoded = out as Partial<SpotilocalTrackMeta>
  decodedTrackMetaCache.set(raw, decoded)
  decodedTrackMetaCache.set(decoded, decoded)
  return decoded
}

const sanitizeFlatRecord = <T>(raw: unknown): Record<string, T> => {
  const out: Record<string, T> = {}
  if (!isRecord(raw)) return out
  for (const [key, value] of Object.entries(raw)) {
    if (isSafeKey(key)) {
      out[key] = value as T
    }
  }
  return out
}

/**
 * Decode wire-encoded Base64 timelines (`waveform`, `beats`, `vocals`) inside a `SpotilocalMeta`
 * object into native TypedArrays without mutating the caller's object.
 */
export const decodeSpotilocalMeta = (raw: unknown): SpotilocalMeta => {
  if (!isRecord(raw)) {
    return { tracks: {}, albums: {}, artists: {}, contexts: {} }
  }
  const tracks: Record<string, SpotilocalTrackMeta> = {}
  if (isRecord(raw.tracks)) {
    for (const [uri, entry] of Object.entries(raw.tracks)) {
      if (!isSafeKey(uri)) continue
      const decoded = decodeTrackMetaEntry(entry)
      if (Object.keys(decoded).length > 0) {
        tracks[uri] = decoded
      }
    }
  }
  return {
    tracks,
    albums: sanitizeFlatRecord<SpotilocalAlbumMeta | null>(raw.albums),
    artists: sanitizeFlatRecord<SpotilocalArtistMeta | null>(raw.artists),
    contexts: sanitizeFlatRecord<SpotilocalContextMeta | null>(raw.contexts)
  }
}

const decodeSpotilocalMetaPatch = (raw: unknown): SpotilocalMetaPatch | undefined => {
  if (!isRecord(raw)) {
    return undefined
  }
  const out: SpotilocalMetaPatch = {}
  if (isRecord(raw.tracks)) {
    const tracks: Record<string, Partial<SpotilocalTrackMeta>> = {}
    for (const [uri, entry] of Object.entries(raw.tracks)) {
      if (!isSafeKey(uri)) continue
      tracks[uri] = decodeTrackMetaEntry(entry)
    }
    out.tracks = tracks
  }
  if (isRecord(raw.albums)) {
    out.albums = sanitizeFlatRecord<SpotilocalAlbumMeta | null>(raw.albums)
  }
  if (isRecord(raw.artists)) {
    out.artists = sanitizeFlatRecord<SpotilocalArtistMeta | null>(raw.artists)
  }
  if (isRecord(raw.contexts)) {
    out.contexts = sanitizeFlatRecord<SpotilocalContextMeta | null>(raw.contexts)
  }
  if (isRecord(raw.remove)) {
    const remove: NonNullable<SpotilocalMetaPatch['remove']> = {}
    if (isRecord(raw.remove.tracks)) {
      const removeTracks: Record<string, true | ReadonlyArray<keyof SpotilocalTrackMeta>> = {}
      for (const [uri, spec] of Object.entries(raw.remove.tracks)) {
        if (!isSafeKey(uri)) continue
        if (spec === true) {
          removeTracks[uri] = true
        } else if (Array.isArray(spec)) {
          removeTracks[uri] = spec.filter(
            (k): k is keyof SpotilocalTrackMeta => typeof k === 'string' && isSafeKey(k)
          )
        }
      }
      remove.tracks = removeTracks
    }
    if (Array.isArray(raw.remove.albums)) {
      remove.albums = raw.remove.albums.filter(
        (u): u is string => typeof u === 'string' && isSafeKey(u)
      )
    }
    if (Array.isArray(raw.remove.artists)) {
      remove.artists = raw.remove.artists.filter(
        (u): u is string => typeof u === 'string' && isSafeKey(u)
      )
    }
    if (Array.isArray(raw.remove.contexts)) {
      remove.contexts = raw.remove.contexts.filter(
        (u): u is string => typeof u === 'string' && isSafeKey(u)
      )
    }
    out.remove = remove
  }
  return out
}

// --- Playback timing & transition frames ---

export type SpotilocalPositionState = Pick<
  SpotilocalState,
  'isPlaying' | 'positionMs' | 'durationMs' | 'playbackSpeed' | 'lastUpdatedAt'
> &
  Partial<Pick<SpotilocalState, 'current' | 'transition'>>

const resolvePositionUpperBound = (state: SpotilocalPositionState): number => {
  const baseDuration =
    Number.isFinite(state.durationMs) && state.durationMs > 0 ? state.durationMs : 0
  if (!state.isPlaying) {
    return baseDuration
  }
  const upcoming = state.transition
  if (!upcoming || upcoming.status !== 'upcoming') {
    return baseDuration
  }
  const startsAtMs =
    typeof upcoming.startsAtMs === 'number' &&
    Number.isFinite(upcoming.startsAtMs) &&
    upcoming.startsAtMs >= 0
      ? upcoming.startsAtMs
      : baseDuration
  const fadeDurationMs =
    typeof upcoming.fromFadeDurationMs === 'number' && Number.isFinite(upcoming.fromFadeDurationMs)
      ? Math.max(0, upcoming.fromFadeDurationMs)
      : typeof upcoming.durationMs === 'number' &&
          Number.isFinite(upcoming.durationMs) &&
          upcoming.durationMs > 0
        ? upcoming.durationMs
        : 0
  if (fadeDurationMs <= 0) {
    return baseDuration
  }
  const tailEnd = startsAtMs + fadeDurationMs
  const currentDuration =
    state.current &&
    'durationMs' in state.current &&
    typeof state.current.durationMs === 'number' &&
    Number.isFinite(state.current.durationMs) &&
    state.current.durationMs > 0
      ? state.current.durationMs
      : null
  const fromDuration =
    upcoming.from &&
    typeof upcoming.from.durationMs === 'number' &&
    Number.isFinite(upcoming.from.durationMs) &&
    upcoming.from.durationMs > 0
      ? upcoming.from.durationMs
      : null
  // Cap by uncropped `current.durationMs` / `transition.from.durationMs` when it exceeds the
  // cropped `state.durationMs`, or by `state.durationMs` itself when `startsAtMs < state.durationMs`
  // (indicating `state.durationMs` was not cropped to `startsAtMs`).
  const uncroppedDuration =
    currentDuration !== null && currentDuration > baseDuration
      ? currentDuration
      : fromDuration !== null && fromDuration > baseDuration
        ? fromDuration
        : baseDuration > startsAtMs
          ? baseDuration
          : null
  const boundedTailEnd = uncroppedDuration !== null ? Math.min(uncroppedDuration, tailEnd) : tailEnd
  return Math.max(baseDuration, boundedTailEnd)
}

/**
 * Compute live playback position in milliseconds.
 * Freezes at `state.positionMs` when paused or when `lastUpdatedAt` is null,
 * scales elapsed time by `state.playbackSpeed`, and clamps to `[0, durationMs]`
 * (extrapolating smoothly past `transition.startsAtMs` during `upcoming -> active`
 * transport gaps while playing).
 *
 * `now` is clamped to `>= state.lastUpdatedAt` to guard against clock skew, so do not
 * pass `Date.now() - delay` to shift visuals. Remote consumers on another host can measure
 * host clock skew via `fetchSpotilocalHealth().serverTime` and pass the aligned timestamp.
 */
export const getPositionMs = (state: SpotilocalPositionState, now: number = Date.now()): number => {
  const base = Number.isFinite(state.positionMs) ? Math.max(0, state.positionMs) : 0
  let position = base

  if (
    state.isPlaying &&
    typeof state.lastUpdatedAt === 'number' &&
    Number.isFinite(state.lastUpdatedAt)
  ) {
    const speed =
      typeof state.playbackSpeed === 'number' &&
      Number.isFinite(state.playbackSpeed) &&
      state.playbackSpeed >= 0
        ? state.playbackSpeed
        : 1
    const safeNow = Number.isFinite(now) ? now : state.lastUpdatedAt
    const elapsed = Math.max(0, safeNow - state.lastUpdatedAt) * speed
    position = base + elapsed
  }

  const maxDuration = resolvePositionUpperBound(state)
  if (maxDuration > 0) {
    return Math.min(maxDuration, Math.max(0, position))
  }
  return Math.max(0, position)
}

/**
 * Compute normalized playback progress in `[0, 1]` for `state.current`.
 * Returns `0` when `durationMs <= 0`.
 */
export const getProgress = (state: SpotilocalPositionState, now: number = Date.now()): number => {
  if (!Number.isFinite(state.durationMs) || state.durationMs <= 0) {
    return 0
  }
  const pos = getPositionMs(state, now)
  return Math.min(1, Math.max(0, pos / state.durationMs))
}

/**
 * Evaluate a Spotify Mix polyline curve (`x` in `[0, 1]`) at `progress`.
 * Evaluates exact step discontinuities right-to-left (real Spotify Mix curves frequently
 * contain near-vertical step jumps such as `0 -> 1` at `x = 0.0001` or bass-swaps near `x ≈ 0.498`).
 * Note: `volume` unity is `1.0`, whereas `eqLow`, `eqMid`, `eqHigh`, `filter`,
 * `filterResonance`, and `noise` flat 0 dB / neutral unity is `0.5`.
 * Returns `null` when `points` is null or empty.
 */
export const evaluateCurve = (
  points: readonly SpotilocalCurvePoint[] | null | undefined,
  progress: number
): number | null => {
  if (!points || points.length === 0) {
    return null
  }
  const t = Number.isNaN(progress) ? 0 : Math.min(1, Math.max(0, progress))
  if (points.length === 1) {
    return points[0].y
  }
  let ordered: readonly SpotilocalCurvePoint[] = points
  for (let i = 1; i < points.length; i++) {
    if (points[i].x < points[i - 1].x) {
      ordered = [...points].sort((a, b) => a.x - b.x)
      break
    }
  }
  if (t < ordered[0].x) {
    return ordered[0].y
  }
  const last = ordered[ordered.length - 1]
  if (t >= last.x) {
    return last.y
  }
  for (let i = ordered.length - 2; i >= 0; i--) {
    const a = ordered[i]
    const b = ordered[i + 1]
    if (t >= a.x && t <= b.x) {
      const dx = b.x - a.x
      if (dx <= 0) {
        if (t === b.x) {
          return b.y
        }
        continue
      }
      return a.y + ((t - a.x) / dx) * (b.y - a.y)
    }
  }
  return last.y
}

export type SpotilocalActiveTransitionFrame = {
  /** `'mix'` (Spotify DJ Mix) or `'crossfade'`. */
  kind: SpotilocalTransitionKind
  /** Outgoing item (Track A) fading out. */
  from: SpotilocalCurrentPlayable
  /** Incoming item (Track B) fading in. */
  to: SpotilocalCurrentPlayable
  /** Linear normalized transition progress in `[0, 1]` (`elapsedMs / durationMs`). */
  progress: number
  /** Elapsed overlap time in ms since the transition started. */
  elapsedMs: number
  /** Total overlap duration in ms. */
  durationMs: number
  /** Estimated elapsed ms at which musical dominance hands off from `from` to `to`. */
  handoffMs: number
  /** Estimated normalized `[0, 1]` handoff point (`handoffMs / durationMs`). */
  handoffProgress: number
  /** Live playback position in ms for `from` (Track A). */
  fromPositionMs: number
  /** Total duration in ms for `from` (Track A, including fade-out tail). */
  fromDurationMs: number
  /** Effective playback speed for `from` (`0` when paused). */
  fromPlaybackSpeed: number
  /** Normalized `[0, 1]` playback progress for `from` (Track A). */
  fromProgress: number
  /** Live playback position in ms for `to` (Track B). */
  toPositionMs: number
  /** Total duration in ms for `to` (Track B). */
  toDurationMs: number
  /** Effective playback speed for `to` (`0` when paused). */
  toPlaybackSpeed: number
  /** Normalized `[0, 1]` playback progress for `to` (Track B). */
  toProgress: number
  /** Normalized `[0..1]` Spotify Mix curves, or `null` if unavailable / not opted in. */
  curves: SpotilocalTransitionCurves | null
  /** Structured Spotify Mix DSP effects, or `null` if unavailable / not opted in. */
  effects: SpotilocalTransitionEffects | null
}

export type SpotilocalPlaybackFrame = {
  /** Timestamp in ms used to compute this frame. */
  now: number
  /** Whether playback is currently active (mirrors `state.isPlaying`). */
  isPlaying: boolean
  /** Mirrors `state.isTransitionPreview`. */
  isTransitionPreview: boolean
  /** Effective playback speed for `frame.item` (guaranteed `0` whenever `isPlaying === false`). */
  playbackSpeed: number
  /**
   * Live playback position in ms for `frame.item`.
   * May briefly exceed `frame.durationMs` during `upcoming -> active` transport gaps while
   * `state.durationMs` is cropped to `transition.startsAtMs` (while `frame.progress` clamps to `1`).
   */
  positionMs: number
  /** Duration in ms for `frame.item` (`0` when unknown). */
  durationMs: number
  /** Normalized `[0, 1]` playback progress for `frame.item` (clamps to `1` if `positionMs > durationMs`). */
  progress: number
  /**
   * Current item to display (track, episode, chapter, ad, or unknown).
   * Mirrors `state.current` by default (`switchAt: 0`). When `switchAt` is `'handoff'` or in
   * `(0, 1]`, holds `transition.from` (and its timing) until `transition.progress >= effectiveSwitchAt`.
   */
  item: SpotilocalCurrent | null
  /** Active transition snapshot while transitioning, or `null` when idle or only upcoming. */
  transition: SpotilocalActiveTransitionFrame | null
}

export interface SpotilocalPlaybackFrameOptions {
  /**
   * Point during an active transition at which `frame.item`, `frame.positionMs`,
   * `frame.durationMs`, `frame.playbackSpeed`, and `frame.progress` switch from `from` to `to`:
   * - A normalized `[0, 1]` number. Defaults to `0` (matches `state.current` 1:1 immediately).
   * - `'handoff'` to switch automatically at `transition.handoffProgress` (`handoffMs / durationMs`).
   */
  switchAt?: number | 'handoff'
  /**
   * Override the timestamp in ms used to extrapolate live progress (defaults to `Date.now()`).
   * Clamped to `>= state.lastUpdatedAt` to guard against clock skew, so do not pass
   * `Date.now() - delay` to shift visuals. Remote consumers can pass a host-clock-aligned
   * timestamp measured via `fetchSpotilocalHealth().serverTime`.
   */
  now?: number
}

const normalizeDeckTiming = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt'>,
  timing: unknown,
  now: number
): { positionMs: number; durationMs: number; progress: number; playbackSpeed: number } => {
  const record = isRecord(timing) ? timing : null
  const rawDuration = record && typeof record.durationMs === 'number' ? record.durationMs : 0
  const durationMs = Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0
  const rawSpeed =
    record &&
    typeof record.playbackSpeed === 'number' &&
    Number.isFinite(record.playbackSpeed) &&
    record.playbackSpeed >= 0
      ? record.playbackSpeed
      : 1
  const playbackSpeed = state.isPlaying ? rawSpeed : 0
  const rawPosition = record && typeof record.positionMs === 'number' ? record.positionMs : 0
  const positionMs = getPositionMs(
    {
      isPlaying: state.isPlaying,
      positionMs: rawPosition,
      durationMs,
      playbackSpeed,
      lastUpdatedAt: state.lastUpdatedAt
    },
    now
  )
  const progress = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0
  return { positionMs, durationMs, progress, playbackSpeed }
}

/**
 * Compute a single live playback frame from a `SpotilocalState` snapshot.
 * Extrapolates `positionMs`/`progress` from `state.lastUpdatedAt` (frozen when paused) and
 * populates `frame.transition` while a Mix or Crossfade transition is active.
 */
export function getPlaybackFrame(
  state: SpotilocalState,
  nowOrOptions?: number | SpotilocalPlaybackFrameOptions
): SpotilocalPlaybackFrame
export function getPlaybackFrame(
  state: SpotilocalState | null | undefined,
  nowOrOptions?: number | SpotilocalPlaybackFrameOptions
): SpotilocalPlaybackFrame | null
export function getPlaybackFrame(
  state: SpotilocalState | null | undefined,
  nowOrOptions?: number | SpotilocalPlaybackFrameOptions
): SpotilocalPlaybackFrame | null {
  if (!state) {
    return null
  }
  const now =
    typeof nowOrOptions === 'number'
      ? nowOrOptions
      : typeof nowOrOptions?.now === 'number'
        ? nowOrOptions.now
        : Date.now()
  const rawSwitchAt = typeof nowOrOptions === 'object' ? nowOrOptions?.switchAt : undefined
  const useHandoffSwitch = rawSwitchAt === 'handoff'
  const numericSwitchAt =
    typeof rawSwitchAt === 'number' && Number.isFinite(rawSwitchAt)
      ? Math.min(1, Math.max(0, rawSwitchAt))
      : 0

  let item = state.current ?? null
  let positionMs = getPositionMs(state, now)
  let durationMs = Number.isFinite(state.durationMs) && state.durationMs > 0 ? state.durationMs : 0
  let progress = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0
  const stateSpeed =
    typeof state.playbackSpeed === 'number' &&
    Number.isFinite(state.playbackSpeed) &&
    state.playbackSpeed >= 0
      ? state.playbackSpeed
      : 1
  let playbackSpeed = state.isPlaying ? stateSpeed : 0
  let transition: SpotilocalActiveTransitionFrame | null = null

  const active = state.transition
  if (
    active &&
    active.status === 'active' &&
    isRecord(active.from) &&
    isRecord(active.to) &&
    Number.isFinite(active.durationMs) &&
    active.durationMs > 0
  ) {
    const baseElapsed = Number.isFinite(active.elapsedMs) ? Math.max(0, active.elapsedMs) : 0
    let elapsedMs = baseElapsed
    if (
      state.isPlaying &&
      typeof state.lastUpdatedAt === 'number' &&
      Number.isFinite(state.lastUpdatedAt)
    ) {
      const safeNow = Number.isFinite(now) ? now : state.lastUpdatedAt
      elapsedMs = baseElapsed + Math.max(0, safeNow - state.lastUpdatedAt)
    }

    if (elapsedMs < active.durationMs) {
      const transitionProgress = Math.min(1, Math.max(0, elapsedMs / active.durationMs))
      const handoffMs = Number.isFinite(active.handoffMs)
        ? Math.min(active.durationMs, Math.max(0, active.handoffMs))
        : active.durationMs * 0.5
      const handoffProgress = Math.min(1, Math.max(0, handoffMs / active.durationMs))
      const fromDeck = normalizeDeckTiming(state, active.fromTiming, now)
      const toDeck = normalizeDeckTiming(state, active.toTiming, now)

      transition = {
        kind: active.kind,
        from: active.from,
        to: active.to,
        progress: transitionProgress,
        elapsedMs,
        durationMs: active.durationMs,
        handoffMs,
        handoffProgress,
        fromPositionMs: fromDeck.positionMs,
        fromDurationMs: fromDeck.durationMs,
        fromPlaybackSpeed: fromDeck.playbackSpeed,
        fromProgress: fromDeck.progress,
        toPositionMs: toDeck.positionMs,
        toDurationMs: toDeck.durationMs,
        toPlaybackSpeed: toDeck.playbackSpeed,
        toProgress: toDeck.progress,
        curves: active.curves ?? null,
        effects: active.effects ?? null
      }

      const effectiveSwitchAt = useHandoffSwitch ? handoffProgress : numericSwitchAt
      if (useHandoffSwitch || effectiveSwitchAt > 0) {
        if (transitionProgress < effectiveSwitchAt) {
          item = active.from
          positionMs = fromDeck.positionMs
          durationMs = fromDeck.durationMs
          progress = fromDeck.progress
          playbackSpeed = fromDeck.playbackSpeed
        } else {
          item = active.to
          positionMs = toDeck.positionMs
          durationMs = toDeck.durationMs
          progress = toDeck.progress
          playbackSpeed = toDeck.playbackSpeed
        }
      }
    }
  }

  return {
    now,
    isPlaying: state.isPlaying,
    isTransitionPreview: Boolean(state.isTransitionPreview),
    playbackSpeed,
    positionMs,
    durationMs,
    progress,
    item,
    transition
  }
}

// --- Playback capabilities ---

/**
 * Effective playback and queue command capabilities for the active Spotify Connect device,
 * derived 1:1 from `state.device` and `state.restrictions` (matching `POST /api/command` checks).
 */
export type SpotilocalPlaybackCapabilities = {
  /** `true` when an active, unrestricted Spotify Connect device is available. */
  readonly control: boolean
  /** `true` when `client.seek()` is allowed (`control && !restrictions.disallowSeeking`). */
  readonly seek: boolean
  /** `true` when `client.setVolume()` on the active device is supported (`control && device.supportsVolume`). */
  readonly volume: boolean
  readonly shuffle: {
    /** `true` when `client.setShuffle(boolean | 'off' | 'on')` is allowed (`control && !restrictions.disallowTogglingShuffle`). */
    readonly toggle: boolean
    /** `true` when `client.setShuffle('smart')` is allowed (`shuffle.toggle && !restrictions.disallowSmartShuffle`). */
    readonly smart: boolean
  }
  readonly repeat: {
    /** `true` when `client.setRepeat('off')` is allowed (`control`). */
    readonly off: boolean
    /** `true` when `client.setRepeat('context')` is allowed (`control && !restrictions.disallowTogglingRepeatContext`). */
    readonly context: boolean
    /** `true` when `client.setRepeat('track')` is allowed (`control && !restrictions.disallowTogglingRepeatTrack`). */
    readonly track: boolean
  }
  readonly queue: {
    /** `true` when `client.queue.add(target)` (default / `position: 'end'`) is allowed (`control && !restrictions.disallowAddToQueue`). */
    readonly append: boolean
    /** `true` when positioned `client.queue.add(target, { position: 'front' | beforeUid | afterUid })` is allowed (`control && !restrictions.disallowSetQueue`). */
    readonly insert: boolean
    /** `true` when `client.queue.move()` is allowed (`control && !restrictions.disallowSetQueue`). */
    readonly move: boolean
    /** `true` when `client.queue.remove()` is allowed (`control && !restrictions.disallowSetQueue`). */
    readonly remove: boolean
    /** `true` when `client.queue.clear()` is allowed (`control && !restrictions.disallowSetQueue`). */
    readonly clear: boolean
  }
}

const NO_PLAYBACK_CAPABILITIES: SpotilocalPlaybackCapabilities = Object.freeze({
  control: false,
  seek: false,
  volume: false,
  shuffle: Object.freeze({
    toggle: false,
    smart: false
  }),
  repeat: Object.freeze({
    off: false,
    context: false,
    track: false
  }),
  queue: Object.freeze({
    append: false,
    insert: false,
    move: false,
    remove: false,
    clear: false
  })
})

let playbackCapabilitiesCache: Array<SpotilocalPlaybackCapabilities | undefined> | null = null

/**
 * Compute effective playback and queue command capabilities for the active Spotify Connect device
 * from `state.device` and `state.restrictions`, matching server-side `POST /api/command` checks 1:1.
 *
 * Returns a deeply frozen all-`false` constant when `state` is null/undefined, no active device is
 * present (`state.device === null`), or the active device is restricted (`state.device.isRestricted`).
 * Cached by capability bitmask for zero-allocation, reference-stable (`===`) reads in 60fps `onFrame`
 * and UI render loops.
 */
export const getPlaybackCapabilities = (
  state: Pick<SpotilocalState, 'device' | 'restrictions'> | null | undefined
): SpotilocalPlaybackCapabilities => {
  if (!isRecord(state)) {
    return NO_PLAYBACK_CAPABILITIES
  }
  const device = state.device
  if (!isRecord(device) || device.isRestricted) {
    return NO_PLAYBACK_CAPABILITIES
  }
  const rawRestrictions = state.restrictions
  const restrictions = isRecord(rawRestrictions) ? rawRestrictions : null
  const seek = !restrictions?.disallowSeeking
  const volume = device.supportsVolume === true
  const shuffleToggle = !restrictions?.disallowTogglingShuffle
  const shuffleSmart = shuffleToggle && !restrictions?.disallowSmartShuffle
  const repeatContext = !restrictions?.disallowTogglingRepeatContext
  const repeatTrack = !restrictions?.disallowTogglingRepeatTrack
  const queueAppend = !restrictions?.disallowAddToQueue
  const queueSet = !restrictions?.disallowSetQueue

  const mask =
    (seek ? 1 : 0) |
    (volume ? 2 : 0) |
    (shuffleToggle ? 4 : 0) |
    (shuffleSmart ? 8 : 0) |
    (repeatContext ? 16 : 0) |
    (repeatTrack ? 32 : 0) |
    (queueAppend ? 64 : 0) |
    (queueSet ? 128 : 0)

  if (!playbackCapabilitiesCache) {
    playbackCapabilitiesCache = new Array<SpotilocalPlaybackCapabilities | undefined>(256)
  }
  let cached = playbackCapabilitiesCache[mask]
  if (!cached) {
    cached = Object.freeze({
      control: true,
      seek,
      volume,
      shuffle: Object.freeze({
        toggle: shuffleToggle,
        smart: shuffleSmart
      }),
      repeat: Object.freeze({
        off: true,
        context: repeatContext,
        track: repeatTrack
      }),
      queue: Object.freeze({
        append: queueAppend,
        insert: queueSet,
        move: queueSet,
        remove: queueSet,
        clear: queueSet
      })
    })
    playbackCapabilitiesCache[mask] = cached
  }
  return cached
}

// --- Lossless `metaPatch` & state patching ---

const applyFlatBucketPatch = <T>(
  prevBucket: Record<string, T>,
  removeKeys: readonly string[] | undefined,
  updates: Record<string, T> | undefined
): Record<string, T> => {
  let next: Record<string, T> | null = null
  const ensureClone = () => {
    if (!next) {
      next = { ...prevBucket }
    }
    return next
  }

  if (removeKeys) {
    for (const key of removeKeys) {
      if (!isSafeKey(key)) continue
      const target = next ?? prevBucket
      if (Object.hasOwn(target, key)) {
        delete ensureClone()[key]
      }
    }
  }

  if (updates) {
    for (const [key, val] of Object.entries(updates)) {
      if (!isSafeKey(key)) continue
      const target = next ?? prevBucket
      if (!Object.hasOwn(target, key) || !Object.is(target[key], val)) {
        ensureClone()[key] = val
      }
    }
  }

  return next ?? prevBucket
}

const applyTracksPatch = (
  prevTracks: Record<string, SpotilocalTrackMeta>,
  removeTracks: Record<string, true | ReadonlyArray<keyof SpotilocalTrackMeta>> | undefined,
  trackUpdates: Record<string, Partial<SpotilocalTrackMeta>> | undefined
): Record<string, SpotilocalTrackMeta> => {
  let next: Record<string, SpotilocalTrackMeta> | null = null
  const ensureClone = () => {
    if (!next) {
      next = { ...prevTracks }
    }
    return next
  }

  // Apply `remove` BEFORE `tracks` additions/updates.
  if (removeTracks) {
    for (const [uri, spec] of Object.entries(removeTracks)) {
      if (!isSafeKey(uri)) continue
      const current = (next ?? prevTracks)[uri]
      if (!current || !Object.hasOwn(next ?? prevTracks, uri)) continue
      if (spec === true) {
        delete ensureClone()[uri]
      } else if (Array.isArray(spec)) {
        let updatedEntry: Record<string, unknown> | null = null
        for (const field of spec) {
          if (!isSafeKey(field)) continue
          const src = updatedEntry ?? (current as Record<string, unknown>)
          if (Object.hasOwn(src, field)) {
            if (!updatedEntry) {
              updatedEntry = { ...current }
            }
            delete updatedEntry[field]
          }
        }
        if (updatedEntry) {
          if (Object.keys(updatedEntry).length === 0) {
            delete ensureClone()[uri]
          } else {
            ensureClone()[uri] = updatedEntry as SpotilocalTrackMeta
          }
        }
      }
    }
  }

  if (trackUpdates) {
    for (const [uri, fieldPatch] of Object.entries(trackUpdates)) {
      if (!isSafeKey(uri) || !isRecord(fieldPatch)) continue
      const existing = Object.hasOwn(next ?? prevTracks, uri)
        ? (next ?? prevTracks)[uri]
        : undefined
      let merged: Record<string, unknown> | null = null
      for (const [field, val] of Object.entries(fieldPatch)) {
        if (!isSafeKey(field) || val === undefined) continue
        const src = merged ?? (existing as Record<string, unknown> | undefined)
        if (!src || !Object.hasOwn(src, field) || !Object.is(src[field], val)) {
          if (!merged) {
            merged = existing ? { ...existing } : {}
          }
          merged[field] = val
        }
      }
      if (merged) {
        if (Object.keys(merged).length === 0) {
          if (existing) {
            delete ensureClone()[uri]
          }
        } else {
          ensureClone()[uri] = merged as SpotilocalTrackMeta
        }
      }
    }
  }

  return next ?? prevTracks
}

/**
 * Apply a lossless `SpotilocalMetaPatch` onto an existing `SpotilocalMeta` object,
 * applying `remove` before updates, stripping prototype keys, deleting empty track buckets,
 * and preserving `===` references for untouched buckets and URIs.
 */
export const applySpotilocalMetaPatch = (
  prevMeta: SpotilocalMeta | undefined,
  metaPatch: SpotilocalMetaPatch
): SpotilocalMeta => {
  const base: SpotilocalMeta = prevMeta ?? {
    tracks: {},
    albums: {},
    artists: {},
    contexts: {}
  }

  const tracks = applyTracksPatch(base.tracks, metaPatch.remove?.tracks, metaPatch.tracks)
  const albums = applyFlatBucketPatch(base.albums, metaPatch.remove?.albums, metaPatch.albums)
  const artists = applyFlatBucketPatch(base.artists, metaPatch.remove?.artists, metaPatch.artists)
  const contexts = applyFlatBucketPatch(
    base.contexts,
    metaPatch.remove?.contexts,
    metaPatch.contexts
  )

  if (
    prevMeta &&
    tracks === prevMeta.tracks &&
    albums === prevMeta.albums &&
    artists === prevMeta.artists &&
    contexts === prevMeta.contexts
  ) {
    return prevMeta
  }

  return { tracks, albums, artists, contexts }
}

/**
 * Apply a `SpotilocalStatePatch` (including lossless `metaPatch`) onto an existing
 * `SpotilocalState`, returning a new object while preserving object references
 * for unchanged keys and untouched `state.meta` buckets.
 */
export const applySpotilocalPatch = (
  state: SpotilocalState,
  patch: SpotilocalStatePatch
): SpotilocalState => {
  const { metaPatch, meta, ...rest } = patch
  if ('devices' in rest && rest.devices === undefined) {
    delete rest.devices
  }
  const next: SpotilocalState = {
    ...state,
    ...rest,
    schemaVersion: SPOTILOCAL_SCHEMA_VERSION
  }

  if (meta !== undefined) {
    next.meta = meta
  } else if (metaPatch) {
    next.meta = applySpotilocalMetaPatch(state.meta, metaPatch)
  }

  return next
}

/**
 * Apply a parsed `SpotilocalServerMessage` (`'state'` or `'patch'`) onto an existing
 * `SpotilocalState | null`. Returns the updated `SpotilocalState`, or `null` if a `'patch'`
 * arrives before an initial `'state'` snapshot.
 */
export const applySpotilocalMessage = (
  state: SpotilocalState | null,
  message: SpotilocalServerMessage
): SpotilocalState | null => {
  if (message.command === 'state') {
    return message.value
  }
  if (message.command === 'patch') {
    if (!state) {
      return null
    }
    return applySpotilocalPatch(state, message.value)
  }
  return state
}

// --- Artwork, subtitle, URI, and URL helpers ---

export type SpotilocalArtworkSource =
  | SpotilocalCurrent
  | SpotilocalPlayableItem
  | SpotilocalAlbum
  | SpotilocalShow
  | SpotilocalAudiobook
  | SpotilocalVisualAsset
  | SpotilocalArtistMeta
  | SpotilocalContextMeta
  | SpotilocalImages

/**
 * Resolve the best artwork URL for any item, container, metadata asset, or images object.
 * Checks `'images' in source` before `'type' in source`, prefers item-specific artwork with
 * album/show/audiobook fallback, and falls back across sizes (`large`/`medium`/`small`).
 */
export const getArtworkUrl = (
  source: SpotilocalArtworkSource | null | undefined,
  preferredSize: SpotilocalImageSize = 'large'
): string | null => {
  if (!source || typeof source !== 'object') {
    return null
  }

  if (isSpotilocalImages(source)) {
    return pickImageSize(source, preferredSize)
  }

  if ('images' in source) {
    const direct = pickImageSize(source.images, preferredSize)
    if (direct) {
      return direct
    }
    if ('album' in source && source.album) {
      return pickImageSize(source.album.images, preferredSize)
    }
    if ('show' in source && source.show) {
      return pickImageSize(source.show.images, preferredSize)
    }
    if ('audiobook' in source && source.audiobook) {
      return pickImageSize(source.audiobook.images, preferredSize)
    }
    return null
  }

  return null
}

/**
 * Return a human-readable primary subtitle for any `SpotilocalCurrent` or
 * `SpotilocalPlayableItem` variant (artists for tracks, show name for episodes,
 * audiobook/authors for chapters).
 */
export const getDisplaySubtitle = (
  item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): string => {
  if (!item || !isRecord(item)) {
    return ''
  }
  switch (item.type) {
    case 'track':
      return formatArtists(item.artists ?? [])
    case 'episode':
      return item.show?.name || item.show?.publisher || ''
    case 'chapter':
      return item.audiobook?.name || formatArtists(item.audiobook?.authors ?? [])
    case 'unknown':
      return item.subtitle ?? ''
    case 'ad':
      return ''
    default:
      return ''
  }
}

export type ParsedSpotifyUri = {
  type: string
  id: string | null
  user?: string
  uri: string
}

const STANDARD_SPOTIFY_URI_RE = /^spotify:([a-z0-9_-]+):([A-Za-z0-9_-]+)$/i
const CATALOG_BASE62_TYPES = new Set([
  'track',
  'album',
  'artist',
  'playlist',
  'episode',
  'show',
  'audiobook',
  'chapter'
])
const isDotPathSegment = (segment: string): boolean => {
  const lower = segment.toLowerCase()
  return (
    lower === '.' ||
    lower === '..' ||
    lower === '%2e' ||
    lower === '%2e%2e' ||
    lower === '.%2e' ||
    lower === '%2e.'
  )
}

const USER_PROFILE_URI_RE = /^spotify:user:([A-Za-z0-9_.+~%-]+)$/i
const STATION_URI_RE = /^spotify:station:([^:\s]+(?::[^:\s]+)*)$/i
const PLAYABLE_STATION_ID_RE = /^[A-Za-z0-9_.:-]+$/
const USER_PLAYLIST_URI_RE = /^spotify:user:([A-Za-z0-9_.+~%-]+):playlist:([A-Za-z0-9]+)$/i
const USER_COLLECTION_RE = /^spotify:user:([A-Za-z0-9_.+~%-]+):collection(?::([a-z0-9-]+))?$/i
const USER_LOCAL_RE = /^spotify:user:([A-Za-z0-9_.+~%-]+):local$/i

/**
 * Parse a Spotify URI (or an object with `{ uri }`) into its structural components.
 * Does not accept `open.spotify.com` URLs; convert URLs with `toSpotifyUri()` first.
 */
export const parseSpotifyUri = (
  uriOrItem: string | { uri: string | null } | null | undefined
): ParsedSpotifyUri | null => {
  const raw = typeof uriOrItem === 'string' ? uriOrItem : uriOrItem?.uri
  if (typeof raw !== 'string') {
    return null
  }
  const uri = raw.trim()
  if (!uri || !uri.toLowerCase().startsWith('spotify:')) {
    return null
  }
  const lower = uri.toLowerCase()

  if (lower.startsWith('spotify:local:')) {
    return { type: 'local', id: null, uri: `spotify:local:${uri.slice('spotify:local:'.length)}` }
  }
  if (lower === 'spotify:local-files') {
    return { type: 'local_files', id: null, uri: 'spotify:local-files' }
  }
  const userLocal = USER_LOCAL_RE.exec(uri)
  if (userLocal) {
    if (isDotPathSegment(userLocal[1])) {
      return null
    }
    return {
      type: 'local_files',
      id: null,
      user: userLocal[1],
      uri: `spotify:user:${userLocal[1]}:local`
    }
  }

  const userPlaylist = USER_PLAYLIST_URI_RE.exec(uri)
  if (userPlaylist) {
    if (isDotPathSegment(userPlaylist[1])) {
      return null
    }
    return {
      type: 'playlist',
      id: userPlaylist[2],
      user: userPlaylist[1],
      uri: `spotify:user:${userPlaylist[1]}:playlist:${userPlaylist[2]}`
    }
  }

  if (lower === 'spotify:collection:tracks') {
    return { type: 'liked_songs', id: null, uri: 'spotify:collection:tracks' }
  }
  if (lower === 'spotify:collection:your-episodes') {
    return { type: 'your_episodes', id: null, uri: 'spotify:collection:your-episodes' }
  }

  const userCollection = USER_COLLECTION_RE.exec(uri)
  if (userCollection) {
    if (isDotPathSegment(userCollection[1])) {
      return null
    }
    const sub = userCollection[2]?.toLowerCase()
    const canonicalUri = sub
      ? `spotify:user:${userCollection[1]}:collection:${sub}`
      : `spotify:user:${userCollection[1]}:collection`
    if (!sub || sub === 'tracks') {
      return { type: 'liked_songs', id: null, user: userCollection[1], uri: canonicalUri }
    }
    if (sub === 'your-episodes') {
      return { type: 'your_episodes', id: null, user: userCollection[1], uri: canonicalUri }
    }
    return { type: 'collection', id: sub, user: userCollection[1], uri: canonicalUri }
  }

  if (lower.startsWith('spotify:search:')) {
    const query = uri.slice('spotify:search:'.length)
    if (!query || !query.trim()) {
      return null
    }
    return { type: 'search', id: query, uri: `spotify:search:${query}` }
  }

  const station = STATION_URI_RE.exec(uri)
  if (station) {
    return { type: 'station', id: station[1], uri: `spotify:station:${station[1]}` }
  }

  const userProfile = USER_PROFILE_URI_RE.exec(uri)
  if (userProfile) {
    if (isDotPathSegment(userProfile[1])) {
      return null
    }
    return { type: 'user', id: userProfile[1], uri: `spotify:user:${userProfile[1]}` }
  }

  const std = STANDARD_SPOTIFY_URI_RE.exec(uri)
  if (std) {
    const type = std[1].toLowerCase()
    const id = std[2]
    if (CATALOG_BASE62_TYPES.has(type) && !SPOTIFY_BASE62_ID_RE.test(id)) {
      return null
    }
    return { type, id, uri: `spotify:${type}:${id}` }
  }

  return null
}

const QUEUEABLE_URI_TYPES = new Set(['track', 'episode', 'chapter'])
const PLAYABLE_CONTEXT_URI_TYPES = new Set(['album', 'playlist', 'artist', 'show', 'audiobook'])

/**
 * Return `true` if `uriOrItem` is a valid Spotify URI accepted by `client.play()`
 * (`track`, `episode`, `chapter`, `album`, `playlist`, `artist`, `show`, `audiobook`,
 * `genre`, `liked_songs`, `your_episodes`, or `station`).
 *
 * Strictly checks Spotify URIs (or `{ uri }` objects); call `toSpotifyUri(url)` first
 * when validating `open.spotify.com` links.
 */
export const canPlaySpotifyUri = (
  uriOrItem: string | { uri: string | null } | null | undefined
): boolean => {
  const parsed = parseSpotifyUri(uriOrItem)
  if (!parsed) {
    return false
  }
  if (QUEUEABLE_URI_TYPES.has(parsed.type) || PLAYABLE_CONTEXT_URI_TYPES.has(parsed.type)) {
    return typeof parsed.id === 'string' && SPOTIFY_BASE62_ID_RE.test(parsed.id)
  }
  if (parsed.type === 'genre') {
    return typeof parsed.id === 'string' && SPOTIFY_GENRE_ID_RE.test(parsed.id)
  }
  if (parsed.type === 'liked_songs' || parsed.type === 'your_episodes') {
    return true
  }
  if (parsed.type === 'station') {
    return typeof parsed.id === 'string' && PLAYABLE_STATION_ID_RE.test(parsed.id)
  }
  return false
}

/**
 * Return `true` if `uriOrItem` is a valid Spotify URI accepted by `client.queue.add()`
 * (`track`, `episode`, or `chapter` only).
 *
 * Strictly checks Spotify URIs (or `{ uri }` objects); call `toSpotifyUri(url)` first
 * when validating `open.spotify.com` links.
 */
export const canQueueSpotifyUri = (
  uriOrItem: string | { uri: string | null } | null | undefined
): boolean => {
  const parsed = parseSpotifyUri(uriOrItem)
  return Boolean(
    parsed &&
    QUEUEABLE_URI_TYPES.has(parsed.type) &&
    typeof parsed.id === 'string' &&
    SPOTIFY_BASE62_ID_RE.test(parsed.id)
  )
}

/**
 * Return `true` if `uriOrItem` is a valid Spotify URI accepted by `client.lookup()` /
 * `lookupSpotilocal()` (`spotify:track:<base62>` only).
 *
 * Strictly checks Spotify URIs (or `{ uri }` objects); call `toSpotifyUri(url)` first
 * when validating `open.spotify.com` links.
 */
export const canLookupSpotifyUri = (
  uriOrItem: string | { uri: string | null } | null | undefined
): boolean => {
  const parsed = parseSpotifyUri(uriOrItem)
  return Boolean(
    parsed &&
    parsed.type === 'track' &&
    typeof parsed.id === 'string' &&
    SPOTIFY_BASE62_ID_RE.test(parsed.id)
  )
}

const SHAREABLE_WEB_PATHS = new Map<string, string>([
  ['track', 'track'],
  ['album', 'album'],
  ['artist', 'artist'],
  ['episode', 'episode'],
  ['show', 'show'],
  ['playlist', 'playlist'],
  ['chapter', 'episode'],
  ['audiobook', 'show'],
  ['user', 'user'],
  ['genre', 'genre']
])

const encodePreservingPercentEscapes = (value: string): string | null => {
  try {
    return value
      .split(/(%[0-9A-Fa-f]{2})/)
      .map((part, idx) => (idx % 2 === 1 ? part : encodeURIComponent(part)))
      .join('')
  } catch {
    return null
  }
}

export type GetSpotifyUrlOptions = {
  /**
   * When `true`, returns `null` for personal/non-shareable routes (`liked_songs`, `your_episodes`,
   * `local_files`, `search`) and only returns publicly shareable `open.spotify.com` links.
   * Defaults to `false`.
   */
  shareableOnly?: boolean
}

/**
 * Convert a Spotify URI (or an object with `{ uri }`) into an `https://open.spotify.com/...` URL.
 * Supports standard `spotify:<type>:<id>` URIs (mapping `chapter` -> `/episode/` and `audiobook` -> `/show/`),
 * legacy user-scoped playlists, `genre`, and (unless `options.shareableOnly` is `true`) personal/local routes
 * (`liked_songs`, `your_episodes`, `local_files`, `search`).
 * Returns `null` for local files (`spotify:local:...`), ads (`spotify:ad:...`), or invalid URIs.
 */
export const getSpotifyUrl = (
  uriOrItem: string | { uri: string | null } | null | undefined,
  options?: GetSpotifyUrlOptions
): string | null => {
  const parsed = parseSpotifyUri(uriOrItem)
  if (!parsed) {
    return null
  }
  const webPath = SHAREABLE_WEB_PATHS.get(parsed.type)
  if (parsed.id && webPath) {
    const encodedId = parsed.type === 'user' ? encodePreservingPercentEscapes(parsed.id) : parsed.id
    if (!encodedId || isDotPathSegment(encodedId)) {
      return null
    }
    return `https://open.spotify.com/${webPath}/${encodedId}`
  }
  if (!options?.shareableOnly) {
    if (parsed.type === 'liked_songs') {
      return 'https://open.spotify.com/collection/tracks'
    }
    if (parsed.type === 'your_episodes') {
      return 'https://open.spotify.com/collection/your-episodes'
    }
    if (parsed.type === 'local_files') {
      return 'https://open.spotify.com/collection/local-files'
    }
    if (parsed.type === 'search' && parsed.id) {
      const encodedQuery = encodePreservingPercentEscapes(parsed.id)
      if (!encodedQuery || isDotPathSegment(encodedQuery)) {
        return null
      }
      return `https://open.spotify.com/search/${encodedQuery}`
    }
  }
  return null
}

const WEB_URL_RESOURCE_TYPES = new Set([
  'track',
  'album',
  'artist',
  'playlist',
  'episode',
  'show',
  'audiobook',
  'chapter'
])
const SPOTIFY_BASE62_ID_RE = /^[A-Za-z0-9]+$/
const SPOTIFY_GENRE_ID_RE = /^[A-Za-z0-9_-]+$/
const INTL_LOCALE_SEGMENT_RE = /^intl-[a-z]{2,3}(?:-[a-z0-9]{2,4}){0,2}$/i
const SAFE_USER_SEGMENT_RE = /^[A-Za-z0-9_.+~%-]+$/

/**
 * Convert a Spotify URI, an `https://open.spotify.com/...` share link (including `/intl-xx/`
 * locale prefixes and `/embed/` paths), or an object with `{ uri }` into a canonical `spotify:...`
 * URI, or `null` if invalid or unsupported (e.g. `spotify.link` shortlinks).
 */
export const toSpotifyUri = (
  input: string | { uri: string | null } | null | undefined
): string | null => {
  const raw = typeof input === 'string' ? input : input?.uri
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.toLowerCase().startsWith('spotify:')) {
    const parsed = parseSpotifyUri(trimmed)
    return parsed ? parsed.uri : null
  }
  // Reject raw dot path segments (`/.`, `/..`, `/%2e`, etc.) and backslashes before `new URL()`
  // normalizes them away (e.g. `/user/../playlist/abc` or `https://open.spotify.com\..\track/abc`).
  const schemeSep = trimmed.indexOf('://')
  if (schemeSep === -1) {
    return null
  }
  const afterScheme = trimmed.slice(schemeSep + 3)
  const rawQueryOrHashInAuthority = afterScheme.search(/[?#]/)
  const rawAuthorityAndPath =
    rawQueryOrHashInAuthority === -1 ? afterScheme : afterScheme.slice(0, rawQueryOrHashInAuthority)
  if (rawAuthorityAndPath.includes('\\')) {
    return null
  }
  const afterAuthorityStart = rawAuthorityAndPath.indexOf('/')
  if (afterAuthorityStart === -1) {
    return null
  }
  const rawPath = rawAuthorityAndPath.slice(afterAuthorityStart)
  for (const rawSeg of rawPath.split('/')) {
    if (rawSeg.length > 0 && isDotPathSegment(rawSeg)) {
      return null
    }
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch {
    return null
  }
  if (
    (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') ||
    parsedUrl.hostname.toLowerCase() !== 'open.spotify.com' ||
    parsedUrl.port !== '' ||
    parsedUrl.username !== '' ||
    parsedUrl.password !== ''
  ) {
    return null
  }

  const rawSegments = parsedUrl.pathname.split('/').filter((segment) => segment.length > 0)
  if (rawSegments.length === 0) {
    return null
  }
  for (const segment of rawSegments) {
    if (isDotPathSegment(segment)) {
      return null
    }
  }

  let idx = 0
  if (INTL_LOCALE_SEGMENT_RE.test(rawSegments[idx])) {
    idx += 1
  }
  if (idx < rawSegments.length && rawSegments[idx].toLowerCase() === 'embed') {
    idx += 1
  }
  const segments = rawSegments.slice(idx)
  if (segments.length === 2) {
    const type = segments[0].toLowerCase()
    const id = segments[1]
    if (WEB_URL_RESOURCE_TYPES.has(type) && SPOTIFY_BASE62_ID_RE.test(id)) {
      return `spotify:${type}:${id}`
    }
    if (type === 'genre' && SPOTIFY_GENRE_ID_RE.test(id)) {
      return `spotify:genre:${id}`
    }
    if (type === 'collection') {
      const sub = id.toLowerCase()
      if (sub === 'tracks') {
        return 'spotify:collection:tracks'
      }
      if (sub === 'your-episodes') {
        return 'spotify:collection:your-episodes'
      }
    }
    return null
  }
  if (
    segments.length === 4 &&
    segments[0].toLowerCase() === 'user' &&
    segments[2].toLowerCase() === 'playlist' &&
    SAFE_USER_SEGMENT_RE.test(segments[1]) &&
    SPOTIFY_BASE62_ID_RE.test(segments[3])
  ) {
    return `spotify:user:${segments[1]}:playlist:${segments[3]}`
  }
  return null
}

/**
 * Return the `open.spotify.com` URL for an item's parent collection
 * (album for tracks, show for episodes, audiobook for chapters), or `null`.
 */
export const getCollectionUrl = (
  item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined,
  options?: GetSpotifyUrlOptions
): string | null => {
  if (!item) {
    return null
  }
  switch (item.type) {
    case 'track':
      return getSpotifyUrl(item.album, options)
    case 'episode':
      return getSpotifyUrl(item.show, options)
    case 'chapter':
      return getSpotifyUrl(item.audiobook, options)
    case 'ad':
    case 'unknown':
      return null
  }
}

// --- Extended metadata lookup helpers ---

export type SpotilocalMetaSource = SpotilocalState | SpotilocalLookupResponse

/** Minimal container accepted by metadata lookup helpers when an explicit target item or URI is provided. */
export type SpotilocalMetaContainer = { readonly meta?: SpotilocalMeta | null }

const getDefaultMetaItem = (
  source: SpotilocalMetaSource | SpotilocalMetaContainer
): SpotilocalCurrent | SpotilocalPlayableItem | null =>
  'current' in source ? (source.current ?? null) : 'item' in source ? (source.item ?? null) : null

const extractUri = (
  uriOrObj: string | { uri: string | null } | null | undefined
): string | null => {
  if (!uriOrObj) return null
  if (typeof uriOrObj === 'string') return uriOrObj || null
  return uriOrObj.uri || null
}

export function getTrackMeta(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  itemOrUri?: string | { uri: string | null } | null
): SpotilocalTrackMeta | null
export function getTrackMeta(
  source: SpotilocalMetaContainer | null | undefined,
  itemOrUri: string | { uri: string | null } | null | undefined
): SpotilocalTrackMeta | null
export function getTrackMeta(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  itemOrUri?: string | { uri: string | null } | null
): SpotilocalTrackMeta | null {
  if (!stateOrLookup?.meta?.tracks) return null
  const uri =
    itemOrUri === undefined ? extractUri(getDefaultMetaItem(stateOrLookup)) : extractUri(itemOrUri)
  if (!uri || !isSafeKey(uri) || !Object.hasOwn(stateOrLookup.meta.tracks, uri)) {
    return null
  }
  return stateOrLookup.meta.tracks[uri] ?? null
}

export function getAlbumMeta(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  albumOrTrackOrUri?: string | SpotilocalAlbum | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalAlbumMeta | null
export function getAlbumMeta(
  source: SpotilocalMetaContainer | null | undefined,
  albumOrTrackOrUri:
    string | SpotilocalAlbum | SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): SpotilocalAlbumMeta | null
export function getAlbumMeta(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  albumOrTrackOrUri?: string | SpotilocalAlbum | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalAlbumMeta | null {
  if (!stateOrLookup?.meta?.albums) return null
  const source =
    albumOrTrackOrUri === undefined ? getDefaultMetaItem(stateOrLookup) : albumOrTrackOrUri
  if (!source) return null
  let uri: string | null = null
  if (typeof source === 'string') {
    uri = source
  } else if ('album' in source && isRecord(source.album)) {
    uri = typeof source.album.uri === 'string' ? source.album.uri : null
  } else if ('type' in source) {
    uri = null
  } else {
    uri = source.uri
  }
  if (!uri || !isSafeKey(uri) || !Object.hasOwn(stateOrLookup.meta.albums, uri)) {
    return null
  }
  return stateOrLookup.meta.albums[uri] ?? null
}

export function getArtistMeta(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  artistOrTrackOrUri?: string | SpotilocalArtist | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalArtistMeta | null
export function getArtistMeta(
  source: SpotilocalMetaContainer | null | undefined,
  artistOrTrackOrUri:
    string | SpotilocalArtist | SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): SpotilocalArtistMeta | null
export function getArtistMeta(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  artistOrTrackOrUri?: string | SpotilocalArtist | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalArtistMeta | null {
  if (!stateOrLookup?.meta?.artists) return null
  const source =
    artistOrTrackOrUri === undefined ? getDefaultMetaItem(stateOrLookup) : artistOrTrackOrUri
  if (!source) return null
  let uri: string | null = null
  if (typeof source === 'string') {
    uri = source
  } else if ('artists' in source && Array.isArray(source.artists)) {
    const first = source.artists[0]
    uri = isRecord(first) && typeof first.uri === 'string' ? first.uri : null
  } else if ('type' in source) {
    uri = null
  } else {
    uri = source.uri
  }
  if (!uri || !isSafeKey(uri) || !Object.hasOwn(stateOrLookup.meta.artists, uri)) {
    return null
  }
  return stateOrLookup.meta.artists[uri] ?? null
}

/**
 * Resolve all available non-null `SpotilocalArtistMeta` entries for a track item
 * (defaulting to `state.current` or `lookup.item`, or an explicitly passed track/queue/history item).
 * Deduplicates artist URIs while preserving track artist order; returns `[]` when unavailable or non-track.
 */
export function getArtistsMeta(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  item?: SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalArtistMeta[]
export function getArtistsMeta(
  source: SpotilocalMetaContainer | null | undefined,
  item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): SpotilocalArtistMeta[]
export function getArtistsMeta(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  item?: SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalArtistMeta[] {
  if (!isRecord(stateOrLookup)) return []
  const metaRecord = stateOrLookup.meta
  if (!isRecord(metaRecord)) return []
  const artistsMap = metaRecord.artists
  if (!isRecord(artistsMap)) return []
  const source = item === undefined ? getDefaultMetaItem(stateOrLookup) : item
  if (!isRecord(source) || ('type' in source && source.type !== 'track')) {
    return []
  }
  const artists = source.artists
  if (!Array.isArray(artists) || artists.length === 0) {
    return []
  }
  const result: SpotilocalArtistMeta[] = []
  let firstUri: string | null = null
  let seen: Set<string> | null = null
  for (const artist of artists) {
    if (!isRecord(artist)) continue
    const uri = artist.uri
    if (typeof uri !== 'string' || !isSafeKey(uri) || !Object.hasOwn(artistsMap, uri)) continue
    if (firstUri === null) {
      firstUri = uri
    } else if (uri === firstUri) {
      continue
    } else {
      if (!seen) {
        seen = new Set([firstUri])
      }
      if (seen.has(uri)) continue
      seen.add(uri)
    }
    const meta = artistsMap[uri]
    if (isRecord(meta)) {
      result.push(meta)
    }
  }
  return result
}

export function getContextMeta(
  state: SpotilocalState | null | undefined,
  contextOrUri?: string | SpotilocalContext | null
): SpotilocalContextMeta | null
export function getContextMeta(
  source: SpotilocalMetaContainer | null | undefined,
  contextOrUri: string | SpotilocalContext | null | undefined
): SpotilocalContextMeta | null
export function getContextMeta(
  state: SpotilocalState | SpotilocalMetaContainer | null | undefined,
  contextOrUri?: string | SpotilocalContext | null
): SpotilocalContextMeta | null {
  if (!state?.meta?.contexts) return null
  const uri =
    contextOrUri === undefined
      ? extractUri('context' in state ? state.context : null)
      : extractUri(contextOrUri)
  if (!uri || !isSafeKey(uri)) {
    return null
  }
  if (Object.hasOwn(state.meta.contexts, uri)) {
    return state.meta.contexts[uri] ?? null
  }
  const parsed = parseSpotifyUri(uri)
  if (parsed?.type === 'playlist' && parsed.id) {
    const canonical = `spotify:playlist:${parsed.id}`
    if (canonical !== uri && Object.hasOwn(state.meta.contexts, canonical)) {
      return state.meta.contexts[canonical] ?? null
    }
  }
  return null
}

export function getCanvasMeta(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  itemOrUri?: string | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalCanvasMeta | null
export function getCanvasMeta(
  source: SpotilocalMetaContainer | null | undefined,
  itemOrUri: string | SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): SpotilocalCanvasMeta | null
export function getCanvasMeta(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  itemOrUri?: string | SpotilocalCurrent | SpotilocalPlayableItem | null
): SpotilocalCanvasMeta | null {
  const trackMeta = getTrackMeta(stateOrLookup, itemOrUri)
  return trackMeta?.canvas ?? null
}

/**
 * Resolve the Canvas `.mp4` URL for an item (defaulting to `state.current` or `lookup.item`),
 * preferring opt-in `meta.tracks[uri].canvas.url` and falling back to passive `item.canvas`.
 */
export function getCanvasUrl(
  stateOrLookup: SpotilocalMetaSource | null | undefined,
  itemOrUri?: string | SpotilocalCurrent | SpotilocalPlayableItem | null
): string | null
export function getCanvasUrl(
  source: SpotilocalMetaContainer | null | undefined,
  itemOrUri: string | SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
): string | null
export function getCanvasUrl(
  stateOrLookup: SpotilocalMetaSource | SpotilocalMetaContainer | null | undefined,
  itemOrUri?: string | SpotilocalCurrent | SpotilocalPlayableItem | null
): string | null {
  const fromMeta = getCanvasMeta(stateOrLookup, itemOrUri)?.url
  if (fromMeta) {
    return fromMeta
  }
  const item =
    itemOrUri === undefined ? (stateOrLookup ? getDefaultMetaItem(stateOrLookup) : null) : itemOrUri
  if (item && typeof item === 'object' && 'type' in item && item.type === 'track') {
    return item.canvas ?? null
  }
  if (typeof item === 'string' && stateOrLookup) {
    if ('item' in stateOrLookup) {
      if (
        stateOrLookup.item?.type === 'track' &&
        stateOrLookup.item.uri === item &&
        stateOrLookup.item.canvas
      ) {
        return stateOrLookup.item.canvas
      }
      return null
    }
    if ('current' in stateOrLookup) {
      const state = stateOrLookup
      if (state.current?.type === 'track' && state.current.uri === item && state.current.canvas) {
        return state.current.canvas
      }
      if (state.transition) {
        if (
          state.transition.from?.type === 'track' &&
          state.transition.from.uri === item &&
          state.transition.from.canvas
        ) {
          return state.transition.from.canvas
        }
        if (
          state.transition.to?.type === 'track' &&
          state.transition.to.uri === item &&
          state.transition.to.canvas
        ) {
          return state.transition.to.canvas
        }
      }
      if (Array.isArray(state.queue)) {
        for (const qItem of state.queue) {
          if (qItem?.type === 'track' && qItem.uri === item && qItem.canvas) {
            return qItem.canvas
          }
        }
      }
      if (Array.isArray(state.previous)) {
        for (const pItem of state.previous) {
          if (pItem?.type === 'track' && pItem.uri === item && pItem.canvas) {
            return pItem.canvas
          }
        }
      }
    }
  }
  return null
}

// --- Audio timeline & lyrics sync helpers ---

export type SpotilocalWaveformSample = {
  /** Normalized overall peak energy in `[0, 1]` (`raw / 255`; not normalized per track to `1`). */
  peak: number
  /** Normalized low-frequency band in `[0, 1]` (`raw / 255`). */
  low: number
  /** Normalized mid-frequency band in `[0, 1]` (`raw / 255`). */
  mid: number
  /** Normalized high-frequency band in `[0, 1]` (`raw / 255`). */
  high: number
  /** Clamped sample index used (`0..sampleCount - 1`). */
  index: number
}

/**
 * Sample normalized `[0, 1]` 3-band waveform amplitudes at `positionMs`.
 *
 * - **Scale (`0..1` vs `0..255`):** Unlike raw `SpotilocalWaveform` arrays and
 *   `getWaveformWindow` views (which stay in raw `0..255`), this helper divides every channel by
 *   `255`. Real Spotify tracks are not normalized per track to `255`, so values frequently stay
 *   below `1.0`.
 * - **Step lookup & clamping:** Uses floor step lookup
 *   `Math.floor(positionMs / waveform.sampleWindowSizeMs)` with no linear interpolation, clamped
 *   to `[0, sampleCount - 1]` (negative or non-finite `positionMs` clamps to index `0`; positions
 *   past the end clamp to the last sample).
 * - Returns `null` when `waveform` is missing/empty or has invalid `sampleCount` /
 *   `sampleWindowSizeMs`.
 */
export const sampleWaveformAt = (
  waveform: SpotilocalWaveform | null | undefined,
  positionMs: number
): SpotilocalWaveformSample | null => {
  if (
    !waveform ||
    !Number.isFinite(waveform.sampleCount) ||
    waveform.sampleCount <= 0 ||
    !Number.isFinite(waveform.sampleWindowSizeMs) ||
    waveform.sampleWindowSizeMs <= 0
  ) {
    return null
  }
  const safePos = Number.isFinite(positionMs) ? Math.max(0, positionMs) : 0
  const maxIndex =
    Math.min(
      Math.floor(waveform.sampleCount),
      waveform.peaks.length,
      waveform.lows.length,
      waveform.mids.length,
      waveform.highs.length
    ) - 1
  if (maxIndex < 0) return null
  const index = Math.min(maxIndex, Math.max(0, Math.floor(safePos / waveform.sampleWindowSizeMs)))
  return {
    peak: waveform.peaks[index] / 255,
    low: waveform.lows[index] / 255,
    mid: waveform.mids[index] / 255,
    high: waveform.highs[index] / 255,
    index
  }
}

export type SpotilocalWaveformWindow = {
  /** Start timestamp (ms) of the requested window (`centerMs - windowMs / 2`; may be negative near track start). */
  windowStartMs: number
  /** End timestamp (ms) of the requested window (`centerMs + windowMs / 2`; may exceed `durationMs` near track end). */
  windowEndMs: number
  /** First sample index in `waveform` included in the window (`0..sampleCount`). */
  startIndex: number
  /** Exclusive end sample index in `waveform` (`startIndex..sampleCount`). */
  endIndex: number
  /** Number of samples in the returned views (`endIndex - startIndex`; may be `0` if out of range). */
  sampleCount: number
  /** Timestamp (ms) corresponding to `startIndex` (`startIndex * sampleWindowSizeMs`). */
  startTimeMs: number
  /** Sample step duration in ms (mirrors `waveform.sampleWindowSizeMs`). */
  sampleWindowSizeMs: number
  /** Zero-copy, read-only `Uint8Array.subarray` views in raw `0..255` for `[startIndex, endIndex)`. */
  peaks: Uint8Array
  /** Zero-copy, read-only `Uint8Array.subarray` view of low-band magnitudes in raw `0..255`. */
  lows: Uint8Array
  /** Zero-copy, read-only `Uint8Array.subarray` view of mid-band magnitudes in raw `0..255`. */
  mids: Uint8Array
  /** Zero-copy, read-only `Uint8Array.subarray` view of high-band magnitudes in raw `0..255`. */
  highs: Uint8Array
}

/**
 * Extract a zero-copy scrolling window of a `SpotilocalWaveform` centered on `centerMs`
 * spanning `windowMs` (`[centerMs - windowMs / 2, centerMs + windowMs / 2]`).
 *
 * - **Raw `0..255`, zero-copy & read-only:** Returned `peaks`, `lows`, `mids`, and `highs` are
 *   `Uint8Array.subarray` views into the source buffers (NOT divided by `255`). Do not mutate them.
 * - **Sub-sample timestamp positioning:** Position sample `i` using its timestamp rather than
 *   `i / window.sampleCount`, so scrolling is smooth and empty lead-in/tail space appears cleanly
 *   when `windowStartMs < 0` or `windowEndMs > waveform.durationMs`:
 *   ```ts
 *   const timeMs = win.startTimeMs + i * win.sampleWindowSizeMs
 *   const x = ((timeMs - win.windowStartMs) / windowMs) * width
 *   ```
 *   For an off-center playhead at fraction `anchor` in `[0, 1]` (e.g. `0.25` from the left), pass
 *   `centerMs = positionMs + (0.5 - anchor) * windowMs`.
 * - Returns `null` when `waveform` is missing/empty or `centerMs`/`windowMs` is invalid
 *   (`windowMs <= 0` or non-finite).
 */
export const getWaveformWindow = (
  waveform: SpotilocalWaveform | null | undefined,
  centerMs: number,
  windowMs: number
): SpotilocalWaveformWindow | null => {
  if (
    !waveform ||
    !Number.isFinite(waveform.sampleCount) ||
    waveform.sampleCount <= 0 ||
    !Number.isFinite(waveform.sampleWindowSizeMs) ||
    waveform.sampleWindowSizeMs <= 0 ||
    !Number.isFinite(centerMs) ||
    !Number.isFinite(windowMs) ||
    windowMs <= 0
  ) {
    return null
  }
  const n = Math.min(
    Math.floor(waveform.sampleCount),
    waveform.peaks.length,
    waveform.lows.length,
    waveform.mids.length,
    waveform.highs.length
  )
  if (n <= 0) {
    return null
  }
  const step = waveform.sampleWindowSizeMs
  const half = windowMs / 2
  const windowStartMs = centerMs - half
  const windowEndMs = centerMs + half
  const startIndex = Math.max(0, Math.min(n, Math.floor(windowStartMs / step)))
  const endIndex = Math.max(startIndex, Math.min(n, Math.ceil(windowEndMs / step)))
  return {
    windowStartMs,
    windowEndMs,
    startIndex,
    endIndex,
    sampleCount: endIndex - startIndex,
    startTimeMs: startIndex * step,
    sampleWindowSizeMs: step,
    peaks: waveform.peaks.subarray(startIndex, endIndex),
    lows: waveform.lows.subarray(startIndex, endIndex),
    mids: waveform.mids.subarray(startIndex, endIndex),
    highs: waveform.highs.subarray(startIndex, endIndex)
  }
}

/**
 * Pooling mode for {@link downsampleWaveform}:
 * - `'max'` — maximum per bin (preserves sharp transient peaks; matches server `waveformBins`).
 * - `'mean'` — rounded arithmetic mean per bin (preserves true band color balance for RGB waveforms).
 * - `'rms'` — rounded root-mean-square per bin (preserves perceived loudness without transient saturation).
 */
export type SpotilocalWaveformPoolMode = 'max' | 'mean' | 'rms'

const poolUint8 = (
  src: Uint8Array,
  length: number,
  outCount: number,
  mode: SpotilocalWaveformPoolMode
): Uint8Array => {
  const out = new Uint8Array(outCount)
  if (mode === 'mean') {
    for (let b = 0; b < outCount; b++) {
      const start = Math.floor((b * length) / outCount)
      const end = Math.max(start + 1, Math.min(length, Math.floor(((b + 1) * length) / outCount)))
      let sum = 0
      for (let i = start; i < end; i++) {
        sum += src[i]
      }
      out[b] = Math.round(sum / (end - start))
    }
    return out
  }
  if (mode === 'rms') {
    for (let b = 0; b < outCount; b++) {
      const start = Math.floor((b * length) / outCount)
      const end = Math.max(start + 1, Math.min(length, Math.floor(((b + 1) * length) / outCount)))
      let sumSq = 0
      for (let i = start; i < end; i++) {
        const v = src[i]
        sumSq += v * v
      }
      out[b] = Math.min(255, Math.round(Math.sqrt(sumSq / (end - start))))
    }
    return out
  }
  for (let b = 0; b < outCount; b++) {
    const start = Math.floor((b * length) / outCount)
    const end = Math.max(start + 1, Math.min(length, Math.floor(((b + 1) * length) / outCount)))
    let max = 0
    for (let i = start; i < end; i++) {
      if (src[i] > max) max = src[i]
    }
    out[b] = max
  }
  return out
}

/**
 * Downsample a `SpotilocalWaveform` client-side to `bins` bins across all 4 channels
 * (`peaks`, `lows`, `mids`, `highs`), keeping values in raw `0..255` with
 * `sampleWindowSizeMs = durationMs / outCount`.
 *
 * - **Pooling `mode`:** Defaults to `'max'` (matches server-side `waveformBins`). Pass `'mean'` or
 *   `'rms'` when downsampling a full-resolution waveform for RGB frequency-colored bars so wide
 *   bins do not wash out toward white/gray. On `'max'`, `peaks[b] === Math.max(lows[b], mids[b], highs[b])`;
 *   on `'mean'`/`'rms'`, `peaks` is pooled independently from the source `peaks` envelope so
 *   `peaks[b] >= Math.max(lows[b], mids[b], highs[b])`.
 * - **Short tracks:** When `Math.floor(bins) >= waveform.sampleCount`, returns `waveform` unchanged
 *   (preserving reference identity when array lengths match `sampleCount`). Always size bars using
 *   `Math.max(1, out.sampleCount)` rather than the requested `bins` so short tracks still span the
 *   full container width.
 * - **Performance:** Memoize on `waveform` object identity instead of calling inside a 60fps loop.
 * - Returns `null` when `waveform` is missing/empty, `bins < 1` or non-finite, or duration cannot
 *   be determined.
 */
export const downsampleWaveform = (
  waveform: SpotilocalWaveform | null | undefined,
  bins: number,
  mode: SpotilocalWaveformPoolMode = 'max'
): SpotilocalWaveform | null => {
  if (
    !waveform ||
    !Number.isFinite(waveform.sampleCount) ||
    waveform.sampleCount <= 0 ||
    !Number.isFinite(bins) ||
    bins < 1
  ) {
    return null
  }
  const n = Math.min(
    Math.floor(waveform.sampleCount),
    waveform.peaks.length,
    waveform.lows.length,
    waveform.mids.length,
    waveform.highs.length
  )
  if (n <= 0) {
    return null
  }
  const durationMs =
    Number.isFinite(waveform.durationMs) && waveform.durationMs > 0
      ? waveform.durationMs
      : Number.isFinite(waveform.sampleWindowSizeMs) && waveform.sampleWindowSizeMs > 0
        ? n * waveform.sampleWindowSizeMs
        : 0
  if (durationMs <= 0) {
    return null
  }
  const hasValidWindowMs =
    Number.isFinite(waveform.sampleWindowSizeMs) && waveform.sampleWindowSizeMs > 0
  const outCount = Math.floor(bins)
  if (outCount >= n) {
    if (
      hasValidWindowMs &&
      waveform.sampleCount === n &&
      waveform.durationMs === durationMs &&
      waveform.peaks.length === n &&
      waveform.lows.length === n &&
      waveform.mids.length === n &&
      waveform.highs.length === n
    ) {
      return waveform
    }
    return {
      ...waveform,
      sampleWindowSizeMs: hasValidWindowMs ? waveform.sampleWindowSizeMs : durationMs / n,
      sampleCount: n,
      durationMs,
      peaks: waveform.peaks.subarray(0, n),
      lows: waveform.lows.subarray(0, n),
      mids: waveform.mids.subarray(0, n),
      highs: waveform.highs.subarray(0, n)
    }
  }
  const resolvedMode: SpotilocalWaveformPoolMode = mode === 'mean' || mode === 'rms' ? mode : 'max'
  return {
    sampleRate: waveform.sampleRate,
    sampleWindowSizeMs: durationMs / outCount,
    sampleCount: outCount,
    durationMs,
    peaks: poolUint8(waveform.peaks, n, outCount, resolvedMode),
    lows: poolUint8(waveform.lows, n, outCount, resolvedMode),
    mids: poolUint8(waveform.mids, n, outCount, resolvedMode),
    highs: poolUint8(waveform.highs, n, outCount, resolvedMode)
  }
}

/**
 * Sample normalized `[0, 1]` vocal activity at `positionMs` (`Math.min(1, raw / 100)`, clamped index).
 */
export const sampleVocalsAt = (
  vocals: SpotilocalVocals | null | undefined,
  positionMs: number
): number | null => {
  if (
    !vocals ||
    !Number.isFinite(vocals.sampleCount) ||
    vocals.sampleCount <= 0 ||
    !Number.isFinite(vocals.sampleWindowSizeMs) ||
    vocals.sampleWindowSizeMs <= 0
  ) {
    return null
  }
  const safePos = Number.isFinite(positionMs) ? Math.max(0, positionMs) : 0
  const maxIndex = Math.min(Math.floor(vocals.sampleCount), vocals.activity.length) - 1
  if (maxIndex < 0) return null
  const index = Math.min(maxIndex, Math.max(0, Math.floor(safePos / vocals.sampleWindowSizeMs)))
  return Math.min(1, vocals.activity[index] / 100)
}

export type SpotilocalBeatState = {
  index: number
  timeMs: number
  nextTimeMs: number | null
  /** Beat duration in track-time ms (divide by `frame.playbackSpeed` for wall-clock ms during time-stretched Mix transitions). */
  durationMs: number
  /** Normalized `[0, 1]` progress within the current beat (smooth on the final beat too). */
  progress: number
  beatInBar: number
  beatsPerBar: number
  barIndex: number
  isDownbeat: boolean
}

/**
 * Look up the active beat state at `positionMs`.
 * Returns `null` during the lead-in before `beats.timesMs[0]`, and extrapolates smooth
 * final-beat progress using the preceding beat interval. `durationMs` is reported in
 * track-time milliseconds (divide by `frame.playbackSpeed` during time-stretched Mixes).
 */
export const getBeatStateAt = (
  beats: SpotilocalBeats | null | undefined,
  positionMs: number
): SpotilocalBeatState | null => {
  if (!beats || !Number.isFinite(beats.count) || beats.count <= 0 || !Number.isFinite(positionMs)) {
    return null
  }
  const count = Math.min(
    Math.floor(beats.count),
    beats.timesMs.length,
    beats.beatInBar.length,
    beats.barIndices.length
  )
  if (count <= 0 || positionMs < beats.timesMs[0]) {
    return null
  }

  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (beats.timesMs[mid] <= positionMs) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  const index = lo
  const timeMs = beats.timesMs[index]
  const nextTimeMs = index + 1 < count ? beats.timesMs[index + 1] : null
  const durationMs =
    nextTimeMs !== null ? nextTimeMs - timeMs : index > 0 ? timeMs - beats.timesMs[index - 1] : 500
  const progress = durationMs > 0 ? Math.min(1, Math.max(0, (positionMs - timeMs) / durationMs)) : 0
  const beatInBar = beats.beatInBar[index]

  return {
    index,
    timeMs,
    nextTimeMs,
    durationMs,
    progress,
    beatInBar,
    beatsPerBar: beats.beatsPerBar,
    barIndex: beats.barIndices[index],
    isDownbeat: beatInBar === 1
  }
}

export type SpotilocalBeatTick = {
  beat: SpotilocalBeatState | null
  /** True on the first frame after crossing a new beat boundary. */
  triggered: boolean
  /** True when a downbeat (`beatInBar === 1`) was reached or crossed (including across dropped frames). */
  isDownbeatTriggered: boolean
  /** Number of intermediate beats skipped since the previous frame. */
  skippedBeats: number
}

export interface SpotilocalBeatTracker {
  update(beats: SpotilocalBeats | null | undefined, positionMs: number): SpotilocalBeatTick
  reset(): void
}

/**
 * Stateful per-overlay beat edge detector for `requestAnimationFrame` loops.
 * Separates initialization from lead-in (`lastBeatIndex === -1`) so beat 0 triggers cleanly
 * after a lead-in while mid-song joins do not emit a false initial trigger, detects downbeats
 * even across skipped frames, ignores small trailing-edge backward clock jitter so beats do
 * not double-fire, and suppresses triggers on backward seeks.
 */
export const createBeatTracker = (): SpotilocalBeatTracker => {
  let lastBeatsRef: SpotilocalBeats | null = null
  let hasInitialized = false
  let lastBeatIndex = -1

  const reset = () => {
    lastBeatsRef = null
    hasInitialized = false
    lastBeatIndex = -1
  }

  const update = (
    beats: SpotilocalBeats | null | undefined,
    positionMs: number
  ): SpotilocalBeatTick => {
    if (!beats) {
      reset()
      return { beat: null, triggered: false, isDownbeatTriggered: false, skippedBeats: 0 }
    }
    if (beats !== lastBeatsRef) {
      lastBeatsRef = beats
      hasInitialized = false
      lastBeatIndex = -1
    }

    const beat = getBeatStateAt(beats, positionMs)

    if (!hasInitialized) {
      hasInitialized = true
      lastBeatIndex = beat ? beat.index : -1
      return { beat, triggered: false, isDownbeatTriggered: false, skippedBeats: 0 }
    }

    if (!beat) {
      const firstBeatStepMs =
        beats.count > 1 && beats.timesMs.length > 1
          ? Math.max(0, beats.timesMs[1] - beats.timesMs[0])
          : 500
      const isBeat0Jitter =
        lastBeatIndex === 0 &&
        beats.count > 0 &&
        beats.timesMs.length > 0 &&
        Number.isFinite(positionMs) &&
        positionMs >= beats.timesMs[0] - firstBeatStepMs * 0.15
      if (!isBeat0Jitter) {
        lastBeatIndex = -1
      }
      return { beat: null, triggered: false, isDownbeatTriggered: false, skippedBeats: 0 }
    }

    if (beat.index === lastBeatIndex) {
      return { beat, triggered: false, isDownbeatTriggered: false, skippedBeats: 0 }
    }

    if (beat.index < lastBeatIndex) {
      // Only rewind on a real backward seek; ignore tiny trailing-edge WS clock jitter
      // right behind the beat boundary so the next frame does not double-fire the same beat.
      if (beat.index < lastBeatIndex - 1 || beat.progress < 0.85) {
        lastBeatIndex = beat.index
      }
      return { beat, triggered: false, isDownbeatTriggered: false, skippedBeats: 0 }
    }

    const prevIndex = lastBeatIndex
    lastBeatIndex = beat.index
    const delta = beat.index - prevIndex
    const skippedBeats = Math.max(0, delta - 1)
    let isDownbeatTriggered = false
    const startCheck = Math.max(0, prevIndex + 1)
    const endCheck = Math.min(beat.index, beats.beatInBar.length - 1)
    for (let i = startCheck; i <= endCheck; i++) {
      if (beats.beatInBar[i] === 1) {
        isDownbeatTriggered = true
        break
      }
    }

    return {
      beat,
      triggered: true,
      isDownbeatTriggered,
      skippedBeats
    }
  }

  return { update, reset }
}

export type SpotilocalLyricState = {
  index: number
  line: SpotilocalLyricLine
  nextLine: SpotilocalLyricLine | null
  /** Normalized `[0, 1]` progress toward `nextLine.startTimeMs`, or `null` on the final line. */
  progress: number | null
}

/**
 * Look up the active synced lyric line at `positionMs`.
 * Returns `null` for unsynced, capped, empty lyrics, or before the first lyric timestamp.
 */
export const getLyricLineAt = (
  lyrics: SpotilocalLyrics | null | undefined,
  positionMs: number
): SpotilocalLyricState | null => {
  if (
    !lyrics ||
    lyrics.syncType !== 'line' ||
    lyrics.isCapped ||
    !Array.isArray(lyrics.lines) ||
    lyrics.lines.length === 0 ||
    !Number.isFinite(positionMs)
  ) {
    return null
  }

  let matchedIndex = -1
  for (let i = 0; i < lyrics.lines.length; i++) {
    const entry = lyrics.lines[i]
    if (!isRecord(entry)) continue
    const start = entry.startTimeMs
    if (typeof start === 'number' && Number.isFinite(start)) {
      if (start <= positionMs) {
        matchedIndex = i
      } else {
        break
      }
    }
  }

  if (matchedIndex === -1) {
    return null
  }

  const line = lyrics.lines[matchedIndex]
  const rawNext = matchedIndex + 1 < lyrics.lines.length ? lyrics.lines[matchedIndex + 1] : null
  const nextLine = isRecord(rawNext) ? rawNext : null
  let progress: number | null = null
  if (
    typeof line.startTimeMs === 'number' &&
    Number.isFinite(line.startTimeMs) &&
    nextLine &&
    typeof nextLine.startTimeMs === 'number' &&
    Number.isFinite(nextLine.startTimeMs) &&
    nextLine.startTimeMs > line.startTimeMs
  ) {
    progress = Math.min(
      1,
      Math.max(0, (positionMs - line.startTimeMs) / (nextLine.startTimeMs - line.startTimeMs))
    )
  }

  return {
    index: matchedIndex,
    line,
    nextLine,
    progress
  }
}

// --- WebSocket message parsing ---

export type ParseSpotilocalMessageResult =
  | { ok: true; message: SpotilocalServerMessage }
  | {
      ok: false
      reason: 'invalid_json' | 'invalid_message' | 'incompatible_version'
      message: string
    }

/**
 * Parse and validate an incoming raw WebSocket payload from Spotilocal,
 * auto-decoding any Base64 `waveform`, `beats`, and `vocals` timelines into native TypedArrays
 * without mutating caller-supplied objects.
 */
export const parseSpotilocalMessage = (raw: string | unknown): ParseSpotilocalMessageResult => {
  let parsed: unknown = raw
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw)
    } catch {
      return { ok: false, reason: 'invalid_json', message: 'Failed to parse JSON message' }
    }
  }

  if (!isRecord(parsed) || typeof parsed.command !== 'string') {
    return { ok: false, reason: 'invalid_message', message: 'Message is missing a command field' }
  }

  if (parsed.command === 'state') {
    const value = parsed.value
    if (!isRecord(value)) {
      return {
        ok: false,
        reason: 'invalid_message',
        message: 'State message is missing value object'
      }
    }
    if (value.schemaVersion !== SPOTILOCAL_SCHEMA_VERSION) {
      const detected =
        typeof value.schemaVersion === 'number'
          ? `schemaVersion ${value.schemaVersion}`
          : 'v0.1 (unversioned)'
      return {
        ok: false,
        reason: 'incompatible_version',
        message: `Spotilocal ${detected} detected; expected schemaVersion ${SPOTILOCAL_SCHEMA_VERSION}. Please update Spotilocal.`
      }
    }
    if (
      typeof value.isPlaying !== 'boolean' ||
      !Array.isArray(value.queue) ||
      !Array.isArray(value.previous) ||
      ('devices' in value && value.devices !== undefined && !Array.isArray(value.devices))
    ) {
      return {
        ok: false,
        reason: 'invalid_message',
        message: 'State message is missing required SpotilocalState fields'
      }
    }
    const decodedValue =
      'meta' in value && value.meta !== undefined
        ? { ...value, meta: decodeSpotilocalMeta(value.meta) }
        : value
    return {
      ok: true,
      message: {
        command: 'state',
        value: decodedValue as unknown as SpotilocalState
      }
    }
  }

  if (parsed.command === 'patch') {
    const value = parsed.value
    if (!isRecord(value)) {
      return {
        ok: false,
        reason: 'invalid_message',
        message: 'Patch message is missing value object'
      }
    }
    if ('schemaVersion' in value && value.schemaVersion !== SPOTILOCAL_SCHEMA_VERSION) {
      const detected =
        typeof value.schemaVersion === 'number'
          ? `schemaVersion ${value.schemaVersion}`
          : 'unknown schemaVersion'
      return {
        ok: false,
        reason: 'incompatible_version',
        message: `Spotilocal ${detected} detected; expected schemaVersion ${SPOTILOCAL_SCHEMA_VERSION}. Please update Spotilocal.`
      }
    }
    if ('devices' in value && value.devices !== undefined && !Array.isArray(value.devices)) {
      return {
        ok: false,
        reason: 'invalid_message',
        message: 'Patch message has invalid devices field'
      }
    }
    const hasMeta = 'meta' in value && value.meta !== undefined
    const hasMetaPatch = 'metaPatch' in value && value.metaPatch !== undefined
    const decodedValue =
      hasMeta || hasMetaPatch
        ? {
            ...value,
            ...(hasMeta ? { meta: decodeSpotilocalMeta(value.meta) } : {}),
            ...(hasMetaPatch ? { metaPatch: decodeSpotilocalMetaPatch(value.metaPatch) } : {})
          }
        : value
    return {
      ok: true,
      message: {
        command: 'patch',
        value: decodedValue as unknown as SpotilocalStatePatch
      }
    }
  }

  return {
    ok: false,
    reason: 'invalid_message',
    message: `Unknown Spotilocal command: ${parsed.command}`
  }
}
