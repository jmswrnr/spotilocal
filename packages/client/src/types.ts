export const SPOTILOCAL_SCHEMA_VERSION = 2 as const
export const SPOTILOCAL_DEFAULT_PORT = 24872

export type SpotilocalImageSize = 'small' | 'medium' | 'large'

export type SpotilocalImages = {
  small: string | null
  medium: string | null
  large: string | null
}

export type SpotilocalArtist = {
  uri: string | null
  name: string
}

export type SpotilocalAlbum = {
  uri: string | null
  name: string
  images: SpotilocalImages | null
}

export type SpotilocalShow = {
  uri: string | null
  name: string
  publisher: string | null
  images: SpotilocalImages | null
}

export type SpotilocalAudiobook = {
  uri: string | null
  name: string
  authors: string[]
  images: SpotilocalImages | null
}

export type SpotilocalTrack = {
  type: 'track'
  uri: string
  name: string
  isLocal: boolean
  isExplicit: boolean | null
  /**
   * Looping Canvas video URL (`.mp4`), or `null` if unavailable.
   *
   * @remarks Best-effort: derived from Spotify Web Player internals and may
   * return `null` if Spotify changes or restricts this data.
   */
  canvas: string | null
  /**
   * Track-specific artwork only (null if Spotify did not supply track-level art).
   * Does not auto-fallback to `album.images`; use `getArtworkUrl(current, size)`
   * or `current.images ?? current.album.images` for display fallback.
   */
  images: SpotilocalImages | null
  album: SpotilocalAlbum
  artists: SpotilocalArtist[]
}

export type SpotilocalEpisode = {
  type: 'episode'
  uri: string
  name: string
  isExplicit: boolean | null
  images: SpotilocalImages | null
  show: SpotilocalShow
}

export type SpotilocalChapter = {
  type: 'chapter'
  uri: string
  name: string
  isExplicit: boolean | null
  images: SpotilocalImages | null
  audiobook: SpotilocalAudiobook
}

export type SpotilocalAd = {
  type: 'ad'
  uri: string
  name: string | null
  images: SpotilocalImages | null
}

export type SpotilocalUnknownItem = {
  type: 'unknown'
  uri: string
  name: string | null
  subtitle: string | null
  images: SpotilocalImages | null
}

export type SpotilocalCurrent =
  SpotilocalTrack | SpotilocalEpisode | SpotilocalChapter | SpotilocalAd | SpotilocalUnknownItem

export type SpotilocalQueueItemType = 'track' | 'episode' | 'chapter' | 'unknown'

export type SpotilocalQueueTransition = {
  kind: SpotilocalTransitionKind
  /**
   * Position in the preceding track (ms) where the transition starts, or `null`
   * when the preceding track's duration is not yet known (e.g. inferred crossfade further down the queue).
   */
  startsAtMs: number | null
  /** Total wall-clock overlap duration in ms (e.g. 15000 for Mix, 5000 for Crossfade). */
  durationMs: number
  /** Elapsed ms into the overlap at which musical dominance hands off to this track. */
  handoffMs: number
}

export type SpotilocalHistoryItem = {
  type: SpotilocalQueueItemType
  uri: string
  name: string | null
  isLocal: boolean
  isExplicit: boolean | null
  /**
   * Looping Canvas video URL (`.mp4`) if already captured this session, or `null`.
   *
   * @remarks Best-effort: populated passively from session data and may be `null`.
   */
  canvas: string | null
  /**
   * Item-specific artwork only (null if artwork lives on `album.images`).
   * Use `getArtworkUrl(item, size)` for automatic item -> album fallback.
   */
  images: SpotilocalImages | null
  album: SpotilocalAlbum | null
  artists: SpotilocalArtist[]
}

export type SpotilocalQueueItem = SpotilocalHistoryItem & {
  /**
   * Transition from the immediately preceding item (`current` for `queue[0]`,
   * `queue[i - 1]` for `queue[i]`) into this queued item, or `null` if none.
   *
   * @remarks Best-effort: derived from Spotify Mix/Crossfade internals and may be `null`
   * if Spotify changes or omits transition metadata.
   */
  transitionIn: SpotilocalQueueTransition | null
}

export type SpotilocalCurvePoint = {
  x: number
  y: number
}

export type SpotilocalTransitionCurveChannel = {
  from: SpotilocalCurvePoint[] | null
  to: SpotilocalCurvePoint[] | null
}

export type SpotilocalTransitionCurves = {
  volume?: SpotilocalTransitionCurveChannel
  eqLow?: SpotilocalTransitionCurveChannel
  eqMid?: SpotilocalTransitionCurveChannel
  eqHigh?: SpotilocalTransitionCurveChannel
  filter?: SpotilocalTransitionCurveChannel
  filterResonance?: SpotilocalTransitionCurveChannel
  noise?: SpotilocalTransitionCurveChannel
}

export type SpotilocalTransitionEchoEffect = {
  dryWet?: SpotilocalTransitionCurveChannel
  sendLevel?: SpotilocalTransitionCurveChannel
  feedback?: SpotilocalTransitionCurveChannel
  /** Delay time polyline in milliseconds (not clamped to `[0, 1]`). */
  delayTimeMs?: SpotilocalTransitionCurveChannel
}

export type SpotilocalTransitionDelayEffect = {
  dryWet?: SpotilocalTransitionCurveChannel
  /** Delay time polyline in milliseconds (not clamped to `[0, 1]`). */
  delayTimeMs?: SpotilocalTransitionCurveChannel
}

export type SpotilocalTransitionReverbEffect = {
  dryWet?: SpotilocalTransitionCurveChannel
  sendLevel?: SpotilocalTransitionCurveChannel
  roomSize?: SpotilocalTransitionCurveChannel
  brightness?: SpotilocalTransitionCurveChannel
  damping?: SpotilocalTransitionCurveChannel
  /** Reverb decay time polyline in milliseconds (not clamped to `[0, 1]`). */
  decayTimeMs?: SpotilocalTransitionCurveChannel
}

export type SpotilocalTransitionRollEffect = {
  /** Loop/beat-roll length polyline in milliseconds (not clamped to `[0, 1]`). */
  timeMs?: SpotilocalTransitionCurveChannel
}

export type SpotilocalTransitionEffects = {
  echo?: SpotilocalTransitionEchoEffect
  delay?: SpotilocalTransitionDelayEffect
  reverb?: SpotilocalTransitionReverbEffect
  roll?: SpotilocalTransitionRollEffect
}

export type SpotilocalTransitionKind = 'mix' | 'crossfade'

export type SpotilocalDeckTiming = {
  /** Playback position in ms as of `state.lastUpdatedAt` (freezes when paused). */
  positionMs: number
  /** Duration in ms (`from` includes the fade-out tail so progress hits 100% as audio ends). */
  durationMs: number
  /** Playback rate during the transition (e.g. `1` for `from`, `0.948` for beatmatched `to`). */
  playbackSpeed: number
}

export type SpotilocalUpcomingTransition = {
  status: 'upcoming'
  kind: SpotilocalTransitionKind
  /** Position in `from` (ms) where the transition will start (matches `state.durationMs`). */
  startsAtMs: number
  /** Total wall-clock overlap duration in ms (e.g. 15000 for Mix, 5000 for Crossfade). */
  durationMs: number
  /** Elapsed ms into the overlap at which musical dominance hands off from `from` to `to`. */
  handoffMs: number
  /** Current item that will fade out (Track A). */
  from: SpotilocalCurrent
  /** Upcoming item that will fade in (Track B, from `queue[0]`). */
  to: SpotilocalHistoryItem
  /**
   * Flattened normalized `[0..1]` Mix curves grouped by channel (`volume`, `eqLow`, `eqMid`,
   * `eqHigh`, `filter`, `filterResonance`, `noise`), or `null` when unavailable or when the
   * client did not opt in (`?curves=true`).
   *
   * @remarks Best-effort: derived from Spotify Mix metadata and may be `null`
   * if Spotify changes or omits curve data.
   */
  curves: SpotilocalTransitionCurves | null
  /**
   * Structured Spotify Mix DSP effects (`echo`, `delay`, `reverb`, `roll`), or `null` when
   * unavailable or when the client did not opt in (`?curves=true`).
   *
   * @remarks Best-effort: derived from Spotify Mix metadata and may be `null`
   * if Spotify changes or omits effect data.
   */
  effects: SpotilocalTransitionEffects | null
}

export type SpotilocalActiveTransition = {
  status: 'active'
  kind: SpotilocalTransitionKind
  /** Elapsed overlap time in ms as of `state.lastUpdatedAt` (freezes when paused). */
  elapsedMs: number
  /** Total wall-clock overlap duration in ms (e.g. 15000 for Mix, 5000 for Crossfade). */
  durationMs: number
  /** Elapsed ms at which musical dominance hands off from `from` to `to`. */
  handoffMs: number
  /** Outgoing item (Track A) — stays constant for the entire overlap. */
  from: SpotilocalCurrent
  /** Incoming item (Track B) — stays constant and receives `canvas` live when ready. */
  to: SpotilocalCurrent
  /** Live playback timing anchor for `from` (Track A), anchored to `state.lastUpdatedAt`. */
  fromTiming: SpotilocalDeckTiming
  /** Live playback timing anchor for `to` (Track B), anchored to `state.lastUpdatedAt`. */
  toTiming: SpotilocalDeckTiming
  /**
   * Flattened normalized `[0..1]` Mix curves grouped by channel (`volume`, `eqLow`, `eqMid`,
   * `eqHigh`, `filter`, `filterResonance`, `noise`), or `null` when unavailable or when the
   * client did not opt in (`?curves=true`).
   *
   * @remarks Best-effort: derived from Spotify Mix metadata and may be `null`
   * if Spotify changes or omits curve data.
   */
  curves: SpotilocalTransitionCurves | null
  /**
   * Structured Spotify Mix DSP effects (`echo`, `delay`, `reverb`, `roll`), or `null` when
   * unavailable or when the client did not opt in (`?curves=true`).
   *
   * @remarks Best-effort: derived from Spotify Mix metadata and may be `null`
   * if Spotify changes or omits effect data.
   */
  effects: SpotilocalTransitionEffects | null
}

export type SpotilocalTransition = SpotilocalUpcomingTransition | SpotilocalActiveTransition

export type SpotilocalRepeatMode = 'off' | 'track' | 'context'

export type SpotilocalContext = {
  uri: string
  name: string | null
}

export type SpotilocalDevice = {
  name: string
  /** Lowercase Spotify Connect device type (e.g. `'computer'`, `'smartphone'`, `'speaker'`). */
  type: string
  /** Normalized `[0, 1]` volume scalar (`0` = muted, `1` = max), or `null` when volume control is unsupported. */
  volume: number | null
  /** False on hardware-only / fixed-volume targets (e.g. iOS, AirPlay). */
  supportsVolume: boolean
}

export interface SpotilocalState {
  schemaVersion: typeof SPOTILOCAL_SCHEMA_VERSION
  isPlaying: boolean
  isShuffling: boolean
  repeatMode: SpotilocalRepeatMode
  positionMs: number
  durationMs: number
  playbackSpeed: number
  lastUpdatedAt: number | null
  /**
   * Active playback context (playlist, album, artist, collection), or `null`.
   *
   * @remarks Best-effort: `name` may be `null` depending on Spotify context metadata.
   */
  context: SpotilocalContext | null
  /**
   * Active Spotify Connect playback device and normalized volume (`0..1`), or `null` if unavailable.
   *
   * @remarks Best-effort: captured from Spotify Connect internals and may be `null`
   * if Spotify changes or restricts this data.
   */
  device: SpotilocalDevice | null
  current: SpotilocalCurrent | null
  /**
   * Scheduled (`upcoming`) or live (`active`) Mix/Crossfade transition, or `null`.
   *
   * @remarks Best-effort: derived from Spotify Mix/Crossfade internals and may be `null`
   * if Spotify changes how transitions are reported.
   */
  transition: SpotilocalTransition | null
  queue: SpotilocalQueueItem[]
  /** Recently played items recorded by Spotilocal, most-recent-first (`previous[0]` = last item). */
  previous: SpotilocalHistoryItem[]
}

export type SpotilocalStateMessage = {
  command: 'state'
  value: SpotilocalState
}

export type SpotilocalPatchMessage = {
  command: 'patch'
  value: Partial<SpotilocalState>
}

export type SpotilocalServerMessage = SpotilocalStateMessage | SpotilocalPatchMessage

export type SpotilocalHealthResponse = {
  ok: true
  version: string
  schemaVersion: typeof SPOTILOCAL_SCHEMA_VERSION
  isLoggedIn: boolean | null
  isPlaying: boolean
}
