export const SPOTILOCAL_SCHEMA_VERSION = 3 as const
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

export type SpotilocalAuthor = {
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
  authors: SpotilocalAuthor[]
  images: SpotilocalImages | null
}

export type SpotilocalShuffleMode = 'off' | 'on' | 'smart'
export type SpotilocalRepeatMode = 'off' | 'track' | 'context'
export type SpotilocalPlaybackSource = 'context' | 'queue' | 'autoplay' | 'unknown'

export type SpotilocalTrack = {
  type: 'track'
  uri: string
  name: string
  durationMs: number | null
  isLocal: boolean
  isExplicit: boolean | null
  /**
   * Passive session Canvas `.mp4` URL, or `null`.
   * For opt-in Canvas + poster metadata, use `?meta=canvas` (`getCanvasUrl(state, item)`).
   */
  canvas: string | null
  /**
   * Track-specific artwork only (null if Spotify did not supply track-level art).
   * Does not auto-fallback to `album.images`; use `getArtworkUrl(item, size)`
   * or `item.images ?? item.album.images` for display fallback.
   */
  images: SpotilocalImages | null
  album: SpotilocalAlbum
  artists: SpotilocalArtist[]
}

export type SpotilocalEpisode = {
  type: 'episode'
  uri: string
  name: string
  durationMs: number | null
  isExplicit: boolean | null
  images: SpotilocalImages | null
  show: SpotilocalShow
}

export type SpotilocalChapter = {
  type: 'chapter'
  uri: string
  name: string
  durationMs: number | null
  isExplicit: boolean | null
  images: SpotilocalImages | null
  audiobook: SpotilocalAudiobook
}

export type SpotilocalUnknownItem = {
  type: 'unknown'
  uri: string
  name: string | null
  subtitle: string | null
  durationMs: number | null
  images: SpotilocalImages | null
}

export type SpotilocalPlayableItem =
  SpotilocalTrack | SpotilocalEpisode | SpotilocalChapter | SpotilocalUnknownItem

export type SpotilocalQueueItemType = SpotilocalPlayableItem['type']

export type SpotilocalQueuedItem = SpotilocalPlayableItem & {
  /** Unique queue instance identifier bridging `queue` -> `current` -> `transition` -> `previous`. */
  uid: string | null
  /** Playback origin (`'queue'`, `'context'`, `'autoplay'`, or `'unknown'`). */
  source: SpotilocalPlaybackSource
}

export type SpotilocalQueueTransition = {
  kind: SpotilocalTransitionKind
  /**
   * Position in the preceding track (ms) where the transition starts, or `null`
   * when the preceding track's duration is not yet known.
   */
  startsAtMs: number | null
  /** Total wall-clock overlap duration in ms (e.g. 15000 for Mix, 5000 for Crossfade). */
  durationMs: number
  /** Elapsed ms into the overlap at which musical dominance hands off to this track. */
  handoffMs: number
}

export type SpotilocalQueueItem = SpotilocalQueuedItem & {
  /**
   * Transition from the immediately preceding item (`current` for `queue[0]`,
   * `queue[i - 1]` for `queue[i]`) into this queued item, or `null` if none.
   *
   * @remarks Best-effort: derived from Spotify Mix/Crossfade internals and may be `null`
   * if Spotify changes or omits transition metadata.
   */
  transitionIn: SpotilocalQueueTransition | null
}

export type SpotilocalCurrentPlayable = SpotilocalQueuedItem & {
  /** Unique identifier for this distinct play event (constant across pause/seek; changes on replay). */
  playbackId: string | null
}

export type SpotilocalAd = {
  type: 'ad'
  uri: string
  name: string | null
  images: SpotilocalImages | null
  playbackId: string | null
  uid: string | null
}

export type SpotilocalCurrent = SpotilocalCurrentPlayable | SpotilocalAd

export type SpotilocalHistoryItem = SpotilocalCurrentPlayable & {
  /** Epoch timestamp (ms) when this play started. */
  playedAt: number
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
  /** Fade-out audio span on `from` in ms, or `null` if unavailable. */
  fromFadeDurationMs?: number | null
  /** Entry cue position in `to` (ms) where `to` starts playing, or `null` if unavailable. */
  toStartMs?: number | null
  /** Fade-in audio span on `to` in ms, or `null` if unavailable. */
  toFadeDurationMs?: number | null
  /** Current item that will fade out (Track A). */
  from: SpotilocalCurrentPlayable
  /** Upcoming item that will fade in (Track B, from `queue[0]`). */
  to: SpotilocalQueuedItem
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
  from: SpotilocalCurrentPlayable
  /** Incoming item (Track B) — stays constant and receives `canvas` live when ready. */
  to: SpotilocalCurrentPlayable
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

export type SpotilocalContextType =
  | 'playlist'
  | 'album'
  | 'artist'
  | 'show'
  | 'audiobook'
  | 'liked_songs'
  | 'your_episodes'
  | 'local_files'
  | 'dj'
  | 'station'
  | 'search'
  | 'genre'
  | 'collection'
  | 'track'
  | 'episode'
  | 'unknown'

export type SpotilocalContext = {
  type: SpotilocalContextType
  uri: string
  name: string | null
  isAutoplay: boolean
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

// --- Extended metadata (`state.meta`) ---

export type SpotilocalMetaField =
  | 'colors'
  | 'widescreen'
  | 'canvas'
  | 'audio'
  | 'stats'
  | 'genres'
  | 'catalog'
  | 'waveform'
  | 'beats'
  | 'vocals'
  | 'lyrics'
  | 'album'
  | 'artist'
  | 'context'

export type SpotilocalMetaScope = 'current' | 'next' | 'queue' | 'all'

export type SpotilocalMetaFieldSpec =
  SpotilocalMetaField | `${SpotilocalMetaField}:${SpotilocalMetaScope}`

export type SpotilocalContrastSet = {
  background: string
  backgroundTinted: string
  text: string
  textSubdued: string
  textAccent: string
}

export type SpotilocalColorSet = {
  /** Base accent text color (`#rrggbb` or `#rrggbbaa`), or `null`. */
  accent: string | null
  minContrast: SpotilocalContrastSet | null
  highContrast: SpotilocalContrastSet | null
  higherContrast: SpotilocalContrastSet | null
}

export type SpotilocalVisualAsset = {
  images: SpotilocalImages
  colors: SpotilocalColorSet | null
}

export type SpotilocalCanvasType = 'video' | 'video_looping' | 'video_looping_random'

export type SpotilocalCanvasArtist = {
  uri: string | null
  name: string | null
  avatar: string | null
}

export type SpotilocalCanvasMeta = {
  url: string
  poster: string | null
  type: SpotilocalCanvasType
  artist: SpotilocalCanvasArtist | null
  uploadedBy: string | null
}

export type SpotilocalTrackAudioMeta = {
  /** Raw floating-point BPM, or `null` if unavailable. */
  bpm: number | null
  key: string | null
  mode: 'major' | 'minor' | null
  keyLabel: string | null
  camelot: string | null
  camelotColor: string | null
}

export type SpotilocalTrackStatsMeta = {
  playCount: number | null
}

export type SpotilocalTrackGenre = {
  id: string
  name: string
  weight: number
  uri: string | null
}

export type SpotilocalReleaseDatePrecision = 'year' | 'month' | 'day'

export type SpotilocalTrackCatalogMeta = {
  isrc: string | null
  label: string | null
  releaseDate: string | null
  releaseDatePrecision: SpotilocalReleaseDatePrecision | null
  popularity: number | null
  discNumber: number | null
  trackNumber: number | null
  durationMs: number | null
  languages: string[]
  canonicalUri: string | null
}

export type SpotilocalWaveform = {
  sampleRate: number
  sampleWindowSizeMs: number
  sampleCount: number
  durationMs: number
  peaks: Uint8Array
  lows: Uint8Array
  mids: Uint8Array
  highs: Uint8Array
}

export type SpotilocalBeats = {
  beatsPerBar: number
  count: number
  timesMs: Float32Array
  beatInBar: Uint8Array
  barIndices: Uint16Array
}

export type SpotilocalVocals = {
  sampleRate: number
  sampleWindowSizeMs: number
  sampleCount: number
  durationMs: number
  /** Maximum raw activity value in `activity` (`0..100`). */
  peak: number
  /** Raw vocal activity samples (`0..100`). Use `sampleVocalsAt(vocals, ms)` for normalized `0..1`. */
  activity: Uint8Array
}

export type SpotilocalLyricLine = {
  startTimeMs: number | null
  words: string
}

export type SpotilocalLyrics = {
  syncType: 'line' | 'unsynced'
  language: string | null
  isRtl: boolean
  provider: string | null
  isCapped: boolean
  lines: SpotilocalLyricLine[]
}

export interface SpotilocalTrackMeta {
  colors?: SpotilocalColorSet | null
  widescreen?: SpotilocalVisualAsset | null
  canvas?: SpotilocalCanvasMeta | null
  audio?: SpotilocalTrackAudioMeta | null
  stats?: SpotilocalTrackStatsMeta | null
  genres?: SpotilocalTrackGenre[] | null
  catalog?: SpotilocalTrackCatalogMeta | null
  waveform?: SpotilocalWaveform | null
  beats?: SpotilocalBeats | null
  vocals?: SpotilocalVocals | null
  lyrics?: SpotilocalLyrics | null
}

export interface SpotilocalAlbumMeta {
  releaseType: string | null
  releaseDate: string | null
  releaseDatePrecision: SpotilocalReleaseDatePrecision | null
  label: string | null
  upc: string | null
  copyrights: string[]
  trackCount: number | null
  totalDurationMs: number | null
}

export interface SpotilocalArtistMeta {
  name: string | null
  description: string | null
  images: SpotilocalImages | null
  banner: SpotilocalVisualAsset | null
  colors: SpotilocalColorSet | null
  followers: number | null
  monthlyListeners: number | null
  isVerified: boolean
  aiPersona: 'confirmed' | 'likely' | null
}

export interface SpotilocalContextMeta {
  type: string | null
  name: string | null
  description: string | null
  owner: { name: string; uri: string | null } | null
  contributors: Array<{ name: string; uri: string | null }>
  images: SpotilocalImages | null
  banner: SpotilocalVisualAsset | null
  colors: SpotilocalColorSet | null
  followers: number | null
  trackCount: number | null
  format: string | null
  isMixed: boolean | null
}

export interface SpotilocalMeta {
  tracks: Record<string, SpotilocalTrackMeta>
  albums: Record<string, SpotilocalAlbumMeta | null>
  artists: Record<string, SpotilocalArtistMeta | null>
  contexts: Record<string, SpotilocalContextMeta | null>
}

export type SpotilocalMetaPatch = {
  tracks?: Record<string, Partial<SpotilocalTrackMeta>>
  albums?: Record<string, SpotilocalAlbumMeta | null>
  artists?: Record<string, SpotilocalArtistMeta | null>
  contexts?: Record<string, SpotilocalContextMeta | null>
  remove?: {
    tracks?: Record<string, true | ReadonlyArray<keyof SpotilocalTrackMeta>>
    albums?: string[]
    artists?: string[]
    contexts?: string[]
  }
}

export interface SpotilocalState {
  schemaVersion: typeof SPOTILOCAL_SCHEMA_VERSION
  isPlaying: boolean
  /** True while Spotify is auditioning a Mix Editor transition preview. */
  isTransitionPreview: boolean
  shuffleMode: SpotilocalShuffleMode
  repeatMode: SpotilocalRepeatMode
  positionMs: number
  durationMs: number
  /** Playback rate (guaranteed `0` whenever `isPlaying === false`). */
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
  /** Omitted when client does not opt into `?meta=`; always `{ tracks, albums, artists, contexts }` when opted in. */
  meta?: SpotilocalMeta
}

export type SpotilocalStatePatch = Partial<Omit<SpotilocalState, 'meta'>> & {
  meta?: SpotilocalMeta
  metaPatch?: SpotilocalMetaPatch
}

export type SpotilocalStateMessage = {
  command: 'state'
  value: SpotilocalState
}

export type SpotilocalPatchMessage = {
  command: 'patch'
  value: SpotilocalStatePatch
}

export type SpotilocalServerMessage = SpotilocalStateMessage | SpotilocalPatchMessage

export type SpotilocalHealthCapabilities = {
  extraMetadata: boolean
  passiveLyrics: boolean
}

export type SpotilocalHealthResponse = {
  ok: true
  version: string
  schemaVersion: typeof SPOTILOCAL_SCHEMA_VERSION
  isLoggedIn: boolean | null
  isPlaying: boolean
  capabilities: SpotilocalHealthCapabilities
}
