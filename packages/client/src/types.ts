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
  /** Normalized `[0, 1]` transition progress (`0` = transition start, `1` = transition end). */
  x: number
  /**
   * Curve value at `x`: normalized `[0, 1]` for mixer/DSP parameters, or milliseconds for
   * `*TimeMs` effect curves (`delayTimeMs`, `decayTimeMs`, `roll.timeMs`).
   *
   * @remarks Real Spotify Mix curves frequently contain exact or near-vertical step jumps
   * (for example `0 -> 1` at `x = 0.0001` or an abrupt DJ bass-swap around `x ≈ 0.498`).
   */
  y: number
}

export type SpotilocalTransitionCurveChannel = {
  /** Automation polyline for the outgoing track (`from`), or `null` if absent. */
  from: SpotilocalCurvePoint[] | null
  /** Automation polyline for the incoming track (`to`), or `null` if absent. */
  to: SpotilocalCurvePoint[] | null
}

/**
 * Flattened normalized `[0, 1]` Spotify Mix automation curves grouped by mixer channel.
 *
 * **Unity / neutral scales differ by channel:**
 * - `volume`: unity (full track gain) is **`1.0`** (`0` = silent, `1.0` = full volume).
 * - `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, and `noise`: flat 0 dB / neutral
 *   unity is **`0.5`** (`0` = full cut / low-pass sweep, `0.5` = neutral / open, `1` = boost /
 *   high-pass sweep).
 *
 * **Step discontinuities:** Real Spotify Mix presets routinely include exact or near-vertical
 * step jumps (such as `0 -> 1` at `x = 0.0001` or a bass-swap jump around `x ≈ 0.498`).
 */
export type SpotilocalTransitionCurves = {
  /** Track gain (`0` = silent, `1.0` = unity / full volume). */
  volume?: SpotilocalTransitionCurveChannel
  /** Low-band EQ gain (`0` = full cut, `0.5` = flat 0 dB neutral unity, `1` = boost). */
  eqLow?: SpotilocalTransitionCurveChannel
  /** Mid-band EQ gain (`0` = full cut, `0.5` = flat 0 dB neutral unity, `1` = boost). */
  eqMid?: SpotilocalTransitionCurveChannel
  /** High-band EQ gain (`0` = full cut, `0.5` = flat 0 dB neutral unity, `1` = boost). */
  eqHigh?: SpotilocalTransitionCurveChannel
  /** Bipolar DJ filter cutoff (`0` = low-pass, `0.5` = neutral / open unity, `1` = high-pass). */
  filter?: SpotilocalTransitionCurveChannel
  /** Filter resonance (`0` = minimum, `0.5` = neutral unity, `1` = maximum). */
  filterResonance?: SpotilocalTransitionCurveChannel
  /** Bipolar noise sweep / color level (`0.5` = neutral unity, `[0, 1]`). */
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
  /** True when Spotify restricts remote playback control on this device. */
  isRestricted: boolean
}

export type SpotilocalConnectDevice = SpotilocalDevice & {
  /** Spotify Connect device identifier (pass to `transfer`, `play`, `resume`, `togglePlay`, or `setVolume`). */
  id: string
  /** True when this device is the currently active Spotify Connect playback target. */
  isActive: boolean
}

/**
 * Active Spotify playback context restrictions enforced by `POST /api/command`
 * (`409 command_restricted`).
 */
export type SpotilocalPlaybackRestrictions = {
  /** Blocks `seek`. */
  disallowSeeking: boolean
  /** Blocks `setShuffle` (all modes). */
  disallowTogglingShuffle: boolean
  /** Blocks `setShuffle('smart')`. */
  disallowSmartShuffle: boolean
  /** Blocks `setRepeat('context')`. */
  disallowTogglingRepeatContext: boolean
  /** Blocks `setRepeat('track')`. */
  disallowTogglingRepeatTrack: boolean
  /** Blocks `queue.add()` with default `position: 'end'`. */
  disallowAddToQueue: boolean
  /** Blocks `queue.add()` with `front`/`beforeUid`/`afterUid`, plus `queue.move`, `queue.remove`, and `queue.clear`. */
  disallowSetQueue: boolean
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

/**
 * Layered contrast-checked color palette extracted from artwork (Spotify Encore model).
 *
 * Every field may be either 6-digit `#rrggbb` or 8-digit `#rrggbbaa` when Spotify supplies an
 * alpha channel `< 255`. `background` is the base surface; `backgroundTinted`, `text`,
 * `textSubdued`, and `textAccent` are designed to composite over `background` (for example,
 * `backgroundTinted` often uses low-alpha white/black like `#ffffff14`, and `textSubdued` often
 * uses translucent white/black like `#ffffffb3`). CSS and Canvas 2D composite `#rrggbbaa`
 * natively; opaque-only targets (`THREE.Color`, LEDs) should alpha-composite translucent tokens
 * over `background` (`fg * alpha + bg * (1 - alpha)`) rather than stripping the alpha byte.
 */
export type SpotilocalContrastSet = {
  /** Primary surface background hex color (`#rrggbb` or `#rrggbbaa`). */
  background: string
  /** Tinted surface variant designed to composite over `background` (`#rrggbb` or `#rrggbbaa`). */
  backgroundTinted: string
  /** Primary foreground text hex color paired with `background` (`#rrggbb` or `#rrggbbaa`). */
  text: string
  /** Muted secondary text hex color paired with `background` (`#rrggbb` or `#rrggbbaa`). */
  textSubdued: string
  /**
   * Contrast-adjusted accent text hex color paired with `background` (`#rrggbb` or `#rrggbbaa`).
   *
   * @remarks On live Spotify tracks, `highContrast.textAccent` and `higherContrast.textAccent`
   * frequently resolve to plain `#ffffff` to satisfy contrast targets on dark artwork, while
   * `SpotilocalColorSet.accent` holds the vibrant album hue.
   */
  textAccent: string
}

/**
 * Extracted artwork color palette from Spotify.
 *
 * Color strings across `accent`, `minContrast`, `highContrast`, and `higherContrast` may be
 * either 6-digit `#rrggbb` or 8-digit `#rrggbbaa` (when Spotify supplies alpha `< 255`).
 * Prefer `accent` (or `*.background`) when you want a single vibrant/opaque album hue;
 * `highContrast.textAccent` frequently resolves to `#ffffff` on live tracks.
 */
export type SpotilocalColorSet = {
  /** Base vibrant album accent color (`#rrggbb` or `#rrggbbaa`), or `null`. */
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
  originalTitle: string | null
  versionTitle: string | null
}

/**
 * 3-band audio energy timeline (`lows`, `mids`, `highs`) plus derived overall `peaks`.
 *
 * - Every array contains unsigned, **non-negative** magnitudes in `0..255` (not signed `-1..1`
 *   PCM samples — mirror above/below a centerline to draw a symmetric waveform).
 * - Real Spotify tracks are **not normalized to `255` per track** (many tracks peak well below
 *   `200`, and `lows` is frequently the strongest band). Divide by `255` for true cross-track
 *   loudness, or normalize by the track's own max peak when you want every track to fill full
 *   vertical height.
 * - Treat `peaks`, `lows`, `mids`, and `highs` as **read-only**: they are shared across state
 *   snapshots and zero-copy `getWaveformWindow` subarray views.
 * - Position playheads against `waveform.durationMs` (e.g. `positionMs / waveform.durationMs`),
 *   **not** `frame.progress` / `fromProgress` / `toProgress`, because Spotify crops
 *   `state.durationMs` / `frame.durationMs` during Mix and Crossfade transitions while the
 *   waveform always spans the full uncropped track.
 */
export type SpotilocalWaveform = {
  /**
   * Source audio sample rate in Hz reported by Spotify (typically `44100`).
   * Informational only — use `sampleWindowSizeMs` (not `sampleRate`) to convert between
   * timestamps and sample indices.
   */
  sampleRate: number
  /**
   * Duration of each sample bin in milliseconds (typically `20` ms = 50 Hz unbinned, or
   * `durationMs / sampleCount` after `waveformBins` / `downsampleWaveform`).
   * Sample `i` spans `[i * sampleWindowSizeMs, (i + 1) * sampleWindowSizeMs)`.
   */
  sampleWindowSizeMs: number
  /**
   * Number of samples in each channel (`peaks`, `lows`, `mids`, `highs`).
   * Roughly `durationMs / sampleWindowSizeMs` (e.g. ~9,000 for a 3-minute track at 20 ms/sample,
   * or `<= waveformBins` when binned).
   */
  sampleCount: number
  /**
   * Full uncropped track duration covered by this waveform in milliseconds
   * (`Math.round(sampleCount * sampleWindowSizeMs)`). May exceed `state.durationMs` /
   * `frame.durationMs` when Spotify crops playback duration for a Mix or Crossfade transition.
   */
  durationMs: number
  /**
   * Overall peak magnitude per sample (`0..255`, unsigned, read-only).
   * On raw and max-pooled waveforms, `peaks[i] === Math.max(lows[i], mids[i], highs[i])` — not an
   * independent 4th frequency band. On `'mean'`/`'rms'`-downsampled waveforms, `peaks` is pooled
   * independently from the raw peak envelope so `peaks[i] >= Math.max(lows[i], mids[i], highs[i])`.
   */
  peaks: Uint8Array
  /** Low-frequency (bass/sub) energy magnitude per sample (`0..255`, unsigned, read-only). */
  lows: Uint8Array
  /** Mid-frequency (vocals/body) energy magnitude per sample (`0..255`, unsigned, read-only). */
  mids: Uint8Array
  /** High-frequency (treble/hi-hats/air) energy magnitude per sample (`0..255`, unsigned, read-only). */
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
  discCount: number | null
  originalTitle: string | null
  versionTitle: string | null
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
  /**
   * Online Spotify Connect devices (excluding Spotilocal's hidden background player).
   * Omitted when the client did not opt in (`?devices=true`); returns `[]` when *Allow playback control* is disabled.
   */
  devices?: SpotilocalConnectDevice[]
  /** Active Spotify playback context restrictions (1:1 with `POST /api/command` `409 command_restricted`). */
  restrictions: SpotilocalPlaybackRestrictions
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
  playbackControl: boolean
  search: boolean
  lookup: boolean
}

export type SpotilocalHealthResponse = {
  ok: true
  version: string
  schemaVersion: typeof SPOTILOCAL_SCHEMA_VERSION
  /**
   * Spotilocal host wall-clock Unix epoch timestamp in ms (same clock domain as
   * `state.lastUpdatedAt`). Useful for remote consumers/relays measuring clock skew against
   * Spotilocal's host clock. Optional for compatibility with older Spotilocal servers.
   */
  serverTime?: number
  isLoggedIn: boolean | null
  isPlaying: boolean
  capabilities: SpotilocalHealthCapabilities
}

// --- Playback control, queue management & search (HTTP API) ---

export type SpotilocalQueuePosition = 'front' | 'end'

export type SpotilocalQueuePlacement =
  | { position: SpotilocalQueuePosition; beforeUid?: never; afterUid?: never }
  | { beforeUid: string; position?: never; afterUid?: never }
  | { afterUid: string; position?: never; beforeUid?: never }

export type SpotilocalCommand =
  | { command: 'play'; uri: string; contextUri?: string; positionMs?: number; deviceId?: string }
  | { command: 'resume'; deviceId?: string }
  | { command: 'pause' }
  | {
      command: 'toggle_play'
      /**
       * Optional Spotify Connect target device ID. If omitted or matching the active device,
       * toggles play/pause; if targeting a non-active device, transfers and resumes playback on
       * that device even if another device is currently playing.
       */
      deviceId?: string
    }
  | { command: 'skip_next' }
  | { command: 'skip_prev'; allowSeeking?: boolean }
  | { command: 'skip_to'; uid: string }
  | { command: 'seek'; positionMs: number }
  | { command: 'set_volume'; volume: number; deviceId?: string }
  | { command: 'set_shuffle'; mode: SpotilocalShuffleMode }
  | { command: 'set_repeat'; mode: SpotilocalRepeatMode }
  | { command: 'transfer'; deviceId: string; play?: boolean }
  | ({
      command: 'queue_add'
      uri: string
      /**
       * Whether to wait (up to 10 s) for Spotify to confirm the queued item's `uid` (default `true`).
       * Pass `false` for instant fire-and-forget once Spotify accepts the command.
       */
      waitForUid?: boolean
    } & (
      | { position?: SpotilocalQueuePosition; beforeUid?: never; afterUid?: never }
      | { beforeUid: string; position?: never; afterUid?: never }
      | { afterUid: string; position?: never; beforeUid?: never }
    ))
  | ({ command: 'queue_move'; uid: string } & SpotilocalQueuePlacement)
  | { command: 'queue_remove'; uid: string }
  | { command: 'queue_clear' }

export type SpotilocalQueueAddResult = {
  /**
   * Confirmed queue item `uid` from Spotify, or `null` if unavailable (e.g. appended beyond
   * Spotify Connect's rolling visible queue window, or the active device did not echo within 10 s).
   */
  uid: string | null
}

export type SpotilocalCommandResponse = {
  ok: true
  uid?: string | null
}

export type SpotilocalSearchTrack = SpotilocalTrack & {
  /** Whether the track is playable for the signed-in account/market, or `null` if unreported. */
  isPlayable: boolean | null
}

export type SpotilocalSearchResponse = {
  query: string
  offset: number
  limit: number
  total: number
  hasMore: boolean
  items: SpotilocalSearchTrack[]
}

export type SpotilocalLookupMetaField = Exclude<SpotilocalMetaField, 'context'>

export type SpotilocalLookupResponse = {
  item: SpotilocalSearchTrack
  /** Omitted when `?meta=` is not requested; `{ tracks, albums, artists, contexts }` when requested. */
  meta?: SpotilocalMeta
}

export type SpotilocalApiErrorCode =
  | 'forbidden_origin'
  | 'feature_disabled'
  | 'invalid_request'
  | 'method_not_allowed'
  | 'payload_too_large'
  | 'unsupported_media_type'
  | 'not_found'
  | 'queue_item_not_found'
  | 'no_active_device'
  | 'volume_unsupported'
  | 'command_restricted'
  | 'rate_limited'
  | 'not_logged_in'
  | 'session_not_ready'
  | 'search_unavailable'
  | 'upstream_auth_error'
  | 'upstream_error'
  | 'upstream_timeout'

export type SpotilocalApiErrorResponse = {
  ok: false
  error: {
    code: SpotilocalApiErrorCode
    message: string
    retryAfterMs?: number
    upstreamStatus?: number
  }
}
