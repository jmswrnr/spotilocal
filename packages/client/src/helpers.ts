import {
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalArtist,
  type SpotilocalCurrent,
  type SpotilocalCurvePoint,
  type SpotilocalHistoryItem,
  type SpotilocalImages,
  type SpotilocalImageSize,
  type SpotilocalServerMessage,
  type SpotilocalState,
  type SpotilocalTransitionCurves,
  type SpotilocalTransitionEffects,
  type SpotilocalTransitionKind
} from './types.js'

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
  artists: readonly (Pick<SpotilocalArtist, 'name'> | string | null | undefined)[]
): string => {
  return artists
    .map((artist) => (typeof artist === 'string' ? artist : artist?.name))
    .filter((name): name is string => Boolean(name))
    .join(', ')
}

/**
 * Compute live playback position in milliseconds.
 * Freezes at `state.positionMs` when paused or when `lastUpdatedAt` is null,
 * scales elapsed time by `state.playbackSpeed`, and clamps to `[0, durationMs]`.
 */
export const getPositionMs = (
  state: Pick<
    SpotilocalState,
    'isPlaying' | 'positionMs' | 'durationMs' | 'playbackSpeed' | 'lastUpdatedAt'
  >,
  now: number = Date.now()
): number => {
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

  if (Number.isFinite(state.durationMs) && state.durationMs > 0) {
    return Math.min(state.durationMs, Math.max(0, position))
  }
  return Math.max(0, position)
}

/**
 * Compute normalized playback progress in `[0, 1]` for `state.current`.
 * Returns `0` when `durationMs <= 0`.
 */
export const getProgress = (
  state: Pick<
    SpotilocalState,
    'isPlaying' | 'positionMs' | 'durationMs' | 'playbackSpeed' | 'lastUpdatedAt'
  >,
  now: number = Date.now()
): number => {
  if (!Number.isFinite(state.durationMs) || state.durationMs <= 0) {
    return 0
  }
  const pos = getPositionMs(state, now)
  return Math.min(1, Math.max(0, pos / state.durationMs))
}

/**
 * Evaluate a Spotify Mix polyline curve (`x` in `[0, 1]`) at `progress`.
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
  // Defensively sort a copy only if input points are out of order on `x`.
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
  // Walk right-to-left on step discontinuities (e.g. (0.4, 0) -> (0.4, 1)) so at x === 0.4 we take the post-step value.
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
  from: SpotilocalCurrent
  /** Incoming item (Track B) fading in. */
  to: SpotilocalCurrent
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
  /** Normalized `[0, 1]` playback progress for `from` (Track A). */
  fromProgress: number
  /** Live playback position in ms for `to` (Track B). */
  toPositionMs: number
  /** Normalized `[0, 1]` playback progress for `to` (Track B). */
  toProgress: number
  /** Normalized `[0..1]` Spotify Mix curves (`volume`, `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, `noise`), or `null` if unavailable / not opted in. */
  curves: SpotilocalTransitionCurves | null
  /** Structured Spotify Mix DSP effects (`echo`, `delay`, `reverb`, `roll`), or `null` if unavailable / not opted in. */
  effects: SpotilocalTransitionEffects | null
}

export type SpotilocalPlaybackFrame = {
  /** Timestamp in ms used to compute this frame. */
  now: number
  /** Whether playback is currently active (mirrors `state.isPlaying`). */
  isPlaying: boolean
  /** Live playback position in ms for `frame.item`. */
  positionMs: number
  /** Duration in ms for `frame.item` (`0` when unknown). */
  durationMs: number
  /** Normalized `[0, 1]` playback progress for `frame.item`. */
  progress: number
  /**
   * Current item to display (track, episode, chapter, ad, or unknown).
   * Mirrors `state.current` by default (`switchAt: 0`). When `switchAt` is in `(0, 1]`,
   * holds `transition.from` (and its timing) until `transition.progress >= switchAt`.
   */
  item: SpotilocalCurrent | null
  /** Active transition snapshot while transitioning, or `null` when idle or only upcoming. */
  transition: SpotilocalActiveTransitionFrame | null
}

export interface SpotilocalPlaybackFrameOptions {
  /**
   * Normalized `[0, 1]` point during an active transition at which `frame.item`,
   * `frame.positionMs`, `frame.durationMs`, and `frame.progress` switch from `from` to `to`.
   * Defaults to `0` (matches `state.current` 1:1 immediately).
   */
  switchAt?: number
  /** Override the timestamp in ms used to extrapolate live progress (defaults to `Date.now()`). */
  now?: number
}

const normalizeDeckTiming = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt'>,
  timing: { positionMs: number; durationMs: number; playbackSpeed: number },
  now: number
): { positionMs: number; durationMs: number; progress: number } => {
  const durationMs =
    Number.isFinite(timing.durationMs) && timing.durationMs > 0 ? timing.durationMs : 0
  const positionMs = getPositionMs(
    {
      isPlaying: state.isPlaying,
      positionMs: timing.positionMs,
      durationMs,
      playbackSpeed: timing.playbackSpeed,
      lastUpdatedAt: state.lastUpdatedAt
    },
    now
  )
  const progress = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0
  return { positionMs, durationMs, progress }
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
  const switchAt =
    typeof rawSwitchAt === 'number' && Number.isFinite(rawSwitchAt)
      ? Math.min(1, Math.max(0, rawSwitchAt))
      : 0

  let item = state.current
  let positionMs = getPositionMs(state, now)
  let durationMs = Number.isFinite(state.durationMs) && state.durationMs > 0 ? state.durationMs : 0
  let progress = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0
  let transition: SpotilocalActiveTransitionFrame | null = null

  const active = state.transition
  if (
    active &&
    active.status === 'active' &&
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
        fromProgress: fromDeck.progress,
        toPositionMs: toDeck.positionMs,
        toProgress: toDeck.progress,
        curves: active.curves ?? null,
        effects: active.effects ?? null
      }

      if (switchAt > 0 && transitionProgress < switchAt) {
        item = active.from
        positionMs = fromDeck.positionMs
        durationMs = fromDeck.durationMs
        progress = fromDeck.progress
      } else if (switchAt > 0) {
        item = active.to
        positionMs = toDeck.positionMs
        durationMs = toDeck.durationMs
        progress = toDeck.progress
      }
    }
  }

  return {
    now,
    isPlaying: state.isPlaying,
    positionMs,
    durationMs,
    progress,
    item,
    transition
  }
}

/**
 * Apply a shallow top-level `SpotilocalPatchMessage['value']` onto an existing
 * `SpotilocalState`, returning a new object while preserving object references
 * for unchanged keys.
 */
export const applySpotilocalPatch = (
  state: SpotilocalState,
  patch: Partial<SpotilocalState>
): SpotilocalState => ({
  ...state,
  ...patch,
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION
})

/**
 * Resolve the best artwork URL for a current item, queue/history item, or images object.
 * For tracks/episodes/chapters, prefers item-specific artwork and falls back
 * to album/show/audiobook artwork, then falls back across sizes (`large`/`medium`/`small`).
 */
export const getArtworkUrl = (
  source: SpotilocalCurrent | SpotilocalHistoryItem | SpotilocalImages | null | undefined,
  preferredSize: SpotilocalImageSize = 'large'
): string | null => {
  if (!source) {
    return null
  }

  if ('type' in source) {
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

  if (isSpotilocalImages(source)) {
    return pickImageSize(source, preferredSize)
  }

  return null
}

/**
 * Return a human-readable primary subtitle for any `SpotilocalCurrent` or
 * `SpotilocalHistoryItem` / `SpotilocalQueueItem` variant (artists for tracks,
 * show name for episodes, audiobook/authors for chapters).
 */
export const getDisplaySubtitle = (
  item: SpotilocalCurrent | SpotilocalHistoryItem | null | undefined
): string => {
  if (!item) {
    return ''
  }
  switch (item.type) {
    case 'track':
      return formatArtists(item.artists)
    case 'episode':
      if ('show' in item) {
        return item.show?.name || item.show?.publisher || ''
      }
      return item.album?.name || formatArtists(item.artists)
    case 'chapter':
      if ('audiobook' in item) {
        return item.audiobook?.name || formatArtists(item.audiobook?.authors ?? [])
      }
      return item.album?.name || formatArtists(item.artists)
    case 'unknown':
      if ('subtitle' in item) {
        return item.subtitle ?? ''
      }
      return formatArtists(item.artists) || item.album?.name || ''
    case 'ad':
      return ''
  }
}

const OPEN_SPOTIFY_URI_RE =
  /^spotify:(track|album|artist|episode|show|playlist|chapter|user):([A-Za-z0-9]+)$/
const USER_PLAYLIST_URI_RE = /^spotify:user:[^:\s]+:playlist:([A-Za-z0-9]+)$/

/**
 * Convert a Spotify URI (or an object with `{ uri }`) into an `https://open.spotify.com/...` URL.
 * Supports standard `spotify:<type>:<id>` URIs as well as legacy user-scoped playlist URIs
 * (`spotify:user:<username>:playlist:<id>`).
 * Returns `null` for local files (`spotify:local:...`), ads (`spotify:ad:...`), or invalid URIs.
 */
export const getSpotifyUrl = (
  uriOrItem: string | { uri: string | null } | null | undefined
): string | null => {
  const uri = typeof uriOrItem === 'string' ? uriOrItem : uriOrItem?.uri
  if (!uri) {
    return null
  }
  const match = OPEN_SPOTIFY_URI_RE.exec(uri)
  if (match) {
    return `https://open.spotify.com/${match[1]}/${match[2]}`
  }
  const userPlaylistMatch = USER_PLAYLIST_URI_RE.exec(uri)
  if (userPlaylistMatch) {
    return `https://open.spotify.com/playlist/${userPlaylistMatch[1]}`
  }
  return null
}

export type ParseSpotilocalMessageResult =
  | { ok: true; message: SpotilocalServerMessage }
  | {
      ok: false
      reason: 'invalid_json' | 'invalid_message' | 'incompatible_version'
      message: string
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parse and validate an incoming raw WebSocket payload from Spotilocal.
 * Useful for consumers managing their own WebSocket / reconnect lifecycle.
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
    return {
      ok: true,
      message: {
        command: 'state',
        value: value as unknown as SpotilocalState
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
    return {
      ok: true,
      message: {
        command: 'patch',
        value: value as unknown as Partial<SpotilocalState>
      }
    }
  }

  return {
    ok: false,
    reason: 'invalid_message',
    message: `Unknown Spotilocal command: ${parsed.command}`
  }
}
