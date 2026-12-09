import {
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalActiveTransition,
  type SpotilocalArtist,
  type SpotilocalCurrent,
  type SpotilocalCurvePoint,
  type SpotilocalHistoryItem,
  type SpotilocalImages,
  type SpotilocalImageSize,
  type SpotilocalQueueItem,
  type SpotilocalQueueTransition,
  type SpotilocalServerMessage,
  type SpotilocalState,
  type SpotilocalUpcomingTransition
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
 * Compute normalized playback progress in `[0, 1]`.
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
 * Evaluate a normalized polyline curve (`x` in `[0, 1]`, `y` in `[0, 1]`) at progress `t`.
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

/**
 * Compute live elapsed time in ms for an **active** transition, anchored to
 * `state.lastUpdatedAt` and frozen when `state.isPlaying` is false.
 * Returns `null` when there is no active transition.
 */
export const getTransitionElapsedMs = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  now: number = Date.now()
): number | null => {
  const transition = state.transition
  if (
    !transition ||
    transition.status !== 'active' ||
    !Number.isFinite(transition.durationMs) ||
    transition.durationMs <= 0
  ) {
    return null
  }
  const base = Number.isFinite(transition.elapsedMs) ? Math.max(0, transition.elapsedMs) : 0
  let elapsed = base
  if (
    state.isPlaying &&
    typeof state.lastUpdatedAt === 'number' &&
    Number.isFinite(state.lastUpdatedAt)
  ) {
    const safeNow = Number.isFinite(now) ? now : state.lastUpdatedAt
    elapsed = base + Math.max(0, safeNow - state.lastUpdatedAt)
  }
  return Math.min(transition.durationMs, Math.max(0, elapsed))
}

/**
 * Compute normalized progress in `[0, 1]` for an **active** transition.
 * Returns `null` when idle or when the transition is only `'upcoming'`.
 */
export const getTransitionProgress = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  now: number = Date.now()
): number | null => {
  const elapsed = getTransitionElapsedMs(state, now)
  if (
    elapsed === null ||
    !state.transition ||
    !Number.isFinite(state.transition.durationMs) ||
    state.transition.durationMs <= 0
  ) {
    return null
  }
  return Math.min(1, Math.max(0, elapsed / state.transition.durationMs))
}

/**
 * Return true when an active transition is currently in progress (`elapsed < durationMs`).
 */
export const isTransitioning = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  now: number = Date.now()
): boolean => {
  const elapsed = getTransitionElapsedMs(state, now)
  return elapsed !== null && state.transition !== null && elapsed < state.transition.durationMs
}

/**
 * Compute ms remaining until an `'upcoming'` transition starts.
 * Returns `0` while `'active'`, or `null` when no transition is scheduled.
 */
export const getTimeUntilTransitionMs = (
  state: Pick<
    SpotilocalState,
    'isPlaying' | 'positionMs' | 'durationMs' | 'playbackSpeed' | 'lastUpdatedAt' | 'transition'
  >,
  now: number = Date.now()
): number | null => {
  const transition = state.transition
  if (!transition) {
    return null
  }
  if (transition.status === 'active') {
    return 0
  }
  const pos = getPositionMs(state, now)
  return Math.max(0, transition.startsAtMs - pos)
}

export type SpotilocalTransitionPhase = 'idle' | 'upcoming' | 'incoming' | 'outgoing'

/**
 * Return the semantic phase of the current transition:
 * - `'idle'`: no transition
 * - `'upcoming'`: transition scheduled for end of current track
 * - `'incoming'`: active transition, before `handoffMs` (`from` is still dominant)
 * - `'outgoing'`: active transition, at/after `handoffMs` (`to` is now dominant)
 */
export const getTransitionPhase = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  now: number = Date.now()
): SpotilocalTransitionPhase => {
  const transition = state.transition
  if (!transition) {
    return 'idle'
  }
  if (transition.status === 'upcoming') {
    return 'upcoming'
  }
  const elapsed = getTransitionElapsedMs(state, now)
  if (elapsed === null || elapsed >= transition.durationMs) {
    return 'idle'
  }
  return elapsed < transition.handoffMs ? 'incoming' : 'outgoing'
}

/**
 * Compute live playback position in ms for either deck (`'from'` or `'to'`) during
 * an active transition, sharing `state.lastUpdatedAt` for millisecond sync.
 * Returns `null` when no active transition is in progress.
 */
export const getTransitionDeckPositionMs = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  deck: 'from' | 'to',
  now: number = Date.now()
): number | null => {
  const transition = state.transition
  if (!transition || transition.status !== 'active') {
    return null
  }
  const timing = deck === 'from' ? transition.fromTiming : transition.toTiming
  return getPositionMs(
    {
      isPlaying: state.isPlaying,
      positionMs: timing.positionMs,
      durationMs: timing.durationMs,
      playbackSpeed: timing.playbackSpeed,
      lastUpdatedAt: state.lastUpdatedAt
    },
    now
  )
}

/**
 * Compute normalized progress in `[0, 1]` for either deck (`'from'` or `'to'`) during
 * an active transition. Returns `null` when no active transition is in progress.
 */
export const getTransitionDeckProgress = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  deck: 'from' | 'to',
  now: number = Date.now()
): number | null => {
  const transition = state.transition
  if (!transition || transition.status !== 'active') {
    return null
  }
  const timing = deck === 'from' ? transition.fromTiming : transition.toTiming
  if (!Number.isFinite(timing.durationMs) || timing.durationMs <= 0) {
    return 0
  }
  const pos = getTransitionDeckPositionMs(state, deck, now)
  if (pos === null) {
    return null
  }
  return Math.min(1, Math.max(0, pos / timing.durationMs))
}

const isFlatCurve = (points: readonly SpotilocalCurvePoint[] | null | undefined): boolean => {
  if (!points || points.length < 2) {
    return true
  }
  // Sample the interior [0.05, 0.95] so Spotify Blend presets — whose volume curves
  // stay flat at 1.0 across the mix with tiny edge mute gates at 0.0003 / 0.9998 —
  // are recognized as flat and fall back to the smooth cosine crossfade.
  let minY = Infinity
  let maxY = -Infinity
  for (let i = 1; i <= 19; i++) {
    const y = evaluateCurve(points, i * 0.05)
    if (y !== null) {
      if (y < minY) minY = y
      if (y > maxY) maxY = y
    }
  }
  return !Number.isFinite(minY) || maxY - minY < 0.02
}

export type SpotilocalMixWeights = {
  from: number
  to: number
}

/**
 * Compute smooth `[0, 1]` visual mix weights for `from` and `to` during an active
 * transition. Uses Spotify's real volume curves when non-flat, and falls back to
 * a raised-cosine crossfade centered on `handoffMs` for blends and plain crossfades.
 */
export const getTransitionMixWeights = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'transition'>,
  now: number = Date.now()
): SpotilocalMixWeights | null => {
  const progress = getTransitionProgress(state, now)
  const transition = state.transition
  if (progress === null || !transition || transition.status !== 'active') {
    return null
  }

  const vol = transition.curves?.volume
  if (vol && (!isFlatCurve(vol.from) || !isFlatCurve(vol.to))) {
    const rawFrom = evaluateCurve(vol.from, progress)
    const rawTo = evaluateCurve(vol.to, progress)
    if (rawFrom !== null && rawTo !== null) {
      return {
        from: Math.min(1, Math.max(0, rawFrom)),
        to: Math.min(1, Math.max(0, rawTo))
      }
    }
  }

  // Smooth cosine crossfade warped so the 0.5 crossover aligns with `handoffMs`.
  const handoffRatio =
    Number.isFinite(transition.durationMs) &&
    transition.durationMs > 0 &&
    Number.isFinite(transition.handoffMs)
      ? Math.min(0.95, Math.max(0.05, transition.handoffMs / transition.durationMs))
      : 0.5
  const warped =
    progress <= handoffRatio
      ? 0.5 * (progress / handoffRatio)
      : 0.5 + 0.5 * ((progress - handoffRatio) / (1 - handoffRatio))
  const toWeight = 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, warped)))
  return {
    from: Math.min(1, Math.max(0, 1 - toWeight)),
    to: Math.min(1, Math.max(0, toWeight))
  }
}

export type SpotilocalDisplaySwitchMode = 'handoff' | 'start' | 'end' | number

/**
 * Choose which item to show in a single-card widget during an active transition.
 * `state.current` switches immediately at `0%` (`'start'`); use `getDisplayedItem(state)`
 * (defaults to `'handoff'`) to hold `transition.from` until `handoffMs`, `'end'` to hold
 * until `100%`, `'start'` to match `state.current`, or a custom `[0, 1]` ratio.
 */
export const getDisplayedItem = (
  state: Pick<SpotilocalState, 'isPlaying' | 'lastUpdatedAt' | 'current' | 'transition'>,
  options?: { switchAt?: SpotilocalDisplaySwitchMode },
  now: number = Date.now()
): SpotilocalCurrent | null => {
  const transition = state.transition
  if (!transition || transition.status !== 'active') {
    return state.current
  }
  const switchAt = options?.switchAt ?? 'handoff'
  if (
    switchAt === 'start' ||
    !Number.isFinite(transition.durationMs) ||
    transition.durationMs <= 0
  ) {
    return transition.to
  }
  const elapsed = getTransitionElapsedMs(state, now) ?? 0
  if (switchAt === 'end') {
    return elapsed >= transition.durationMs ? transition.to : transition.from
  }
  if (switchAt === 'handoff') {
    return elapsed >= transition.handoffMs ? transition.to : transition.from
  }
  const ratio = Math.min(1, Math.max(0, Number.isFinite(switchAt) ? switchAt : 0.5))
  const progress = transition.durationMs > 0 ? elapsed / transition.durationMs : 1
  return progress >= ratio ? transition.to : transition.from
}

export type SpotilocalPlaybackFrame = {
  now: number
  positionMs: number
  progress: number
  /** Item to display in a single-card overlay (accounts for transition handoff at `frame.now`). */
  displayedItem: SpotilocalCurrent | null
  isTransitioning: boolean
  transitionPhase: SpotilocalTransitionPhase
  transitionProgress: number | null
  timeUntilTransitionMs: number | null
  mixWeights: SpotilocalMixWeights | null
  fromPositionMs: number | null
  fromProgress: number | null
  toPositionMs: number | null
  toProgress: number | null
}

export interface SpotilocalFrameLoopOptions {
  /**
   * When to switch `frame.displayedItem` during an active transition
   * (`'handoff'` default, `'start'`, `'end'`, or a `0..1` ratio).
   */
  switchAt?: SpotilocalDisplaySwitchMode
  /**
   * Fixed polling interval in ms (e.g. `250` for Node.js scripts or hardware controllers
   * where `requestAnimationFrame` is unavailable). When omitted, uses `requestAnimationFrame`
   * in browsers and emits only on state changes in non-browser runtimes.
   */
  intervalMs?: number
}

export interface SpotilocalFrameLoop {
  /** Render one frame immediately and resume the loop if `state.isPlaying` is true. */
  wake(): void
  /** Stop the loop and detach any client subscription. */
  stop(): void
}

type StateSourceLike = {
  getState(): SpotilocalState | null
  subscribe(listener: (state: SpotilocalState) => void): () => void
}

const isStateSource = (value: unknown): value is StateSourceLike =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as StateSourceLike).getState === 'function' &&
  typeof (value as StateSourceLike).subscribe === 'function'

/**
 * Framework-agnostic playback loop for 60fps progress bars, `displayedItem` handoffs,
 * and transition animations. Uses `requestAnimationFrame` in browsers (or a fixed timer
 * when `options.intervalMs` is set), sleeps at 0% CPU when paused or idle, and accepts
 * either a `SpotilocalClient` (auto-wakes on state changes) or a state getter.
 */
export const createPlaybackFrameLoop = (
  source: StateSourceLike | (() => SpotilocalState | null),
  onFrame: (frame: SpotilocalPlaybackFrame, state: SpotilocalState) => void,
  options?: SpotilocalFrameLoopOptions
): SpotilocalFrameLoop => {
  const getState = isStateSource(source) ? () => source.getState() : source
  const displayOptions =
    options?.switchAt !== undefined ? { switchAt: options.switchAt } : undefined
  const intervalMs =
    typeof options?.intervalMs === 'number' &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : null
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const emitOnce = (): SpotilocalState | null => {
    const state = getState()
    if (!state) {
      return null
    }
    const now = Date.now()
    try {
      onFrame(
        {
          now,
          positionMs: getPositionMs(state, now),
          progress: getProgress(state, now),
          displayedItem: getDisplayedItem(state, displayOptions, now),
          isTransitioning: isTransitioning(state, now),
          transitionPhase: getTransitionPhase(state, now),
          transitionProgress: getTransitionProgress(state, now),
          timeUntilTransitionMs: getTimeUntilTransitionMs(state, now),
          mixWeights: getTransitionMixWeights(state, now),
          fromPositionMs: getTransitionDeckPositionMs(state, 'from', now),
          fromProgress: getTransitionDeckProgress(state, 'from', now),
          toPositionMs: getTransitionDeckPositionMs(state, 'to', now),
          toProgress: getTransitionDeckProgress(state, 'to', now)
        },
        state
      )
    } catch {
      // Isolate consumer frame callback exceptions so one faulty frame cannot kill the loop.
    }
    return state
  }

  const cancel = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const scheduleNext = (state: SpotilocalState | null) => {
    if (stopped || rafId !== null || timerId !== null || !state?.isPlaying) {
      return
    }
    if (intervalMs !== null) {
      timerId = setTimeout(tick, intervalMs)
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    }
  }

  const tick = () => {
    rafId = null
    timerId = null
    if (stopped) {
      return
    }
    const state = emitOnce()
    scheduleNext(state)
  }

  let hasWoken = false
  const wake = () => {
    if (stopped) {
      return
    }
    hasWoken = true
    cancel()
    const state = emitOnce()
    scheduleNext(state)
  }

  const unsubscribe = isStateSource(source) ? source.subscribe(() => wake()) : undefined
  if (!hasWoken) {
    wake()
  }

  return {
    wake,
    stop: () => {
      if (stopped) {
        return
      }
      stopped = true
      cancel()
      unsubscribe?.()
    }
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

export type SpotilocalTimelineItemEntry =
  | {
      kind: 'item'
      role: 'current'
      /** Always `-1` for `current`. */
      queueIndex: -1
      item: SpotilocalCurrent
    }
  | {
      kind: 'item'
      role: 'queue'
      /** Zero-based index inside `state.queue`. */
      queueIndex: number
      item: SpotilocalQueueItem
    }

export type SpotilocalTimelineTransitionEntry =
  | {
      kind: 'transition'
      status: 'active'
      transition: SpotilocalActiveTransition
      from: SpotilocalCurrent
      to: SpotilocalCurrent
    }
  | {
      kind: 'transition'
      status: 'upcoming'
      transition: SpotilocalUpcomingTransition
      from: SpotilocalCurrent
      to: SpotilocalQueueItem
    }
  | {
      kind: 'transition'
      status: 'queued'
      transition: SpotilocalQueueTransition
      from: SpotilocalCurrent | SpotilocalQueueItem
      to: SpotilocalQueueItem
    }

export type SpotilocalTimelineEntry =
  SpotilocalTimelineItemEntry | SpotilocalTimelineTransitionEntry

/**
 * Project `current`, `transition`, and `queue` into an interleaved
 * `[transition?, current, transition?, queue[0], transition?, queue[1], ...]`
 * timeline suitable for rendering DJ setlist / Mix queue UIs.
 */
export const getQueueTimeline = (
  state: SpotilocalState | null | undefined,
  options: { includeActiveTransition?: boolean } = {}
): SpotilocalTimelineEntry[] => {
  if (!state) {
    return []
  }

  const entries: SpotilocalTimelineEntry[] = []
  const includeActive = options.includeActiveTransition ?? true

  if (includeActive && state.transition?.status === 'active') {
    entries.push({
      kind: 'transition',
      status: 'active',
      transition: state.transition,
      from: state.transition.from,
      to: state.transition.to
    })
  }

  if (state.current) {
    entries.push({
      kind: 'item',
      role: 'current',
      queueIndex: -1,
      item: state.current
    })
  }

  let prevItem: SpotilocalCurrent | SpotilocalQueueItem | null = state.current
  for (let i = 0; i < state.queue.length; i++) {
    const queueItem = state.queue[i]
    if (prevItem) {
      if (i === 0 && state.current && state.transition?.status === 'upcoming') {
        entries.push({
          kind: 'transition',
          status: 'upcoming',
          transition: state.transition,
          from: state.current,
          to: queueItem
        })
      } else if (queueItem.transitionIn) {
        entries.push({
          kind: 'transition',
          status: 'queued',
          transition: queueItem.transitionIn,
          from: prevItem,
          to: queueItem
        })
      }
    }
    entries.push({
      kind: 'item',
      role: 'queue',
      queueIndex: i,
      item: queueItem
    })
    prevItem = queueItem
  }

  return entries
}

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
 * Format a list of artist objects or artist name strings into a display string.
 */
export const formatArtists = (
  artists: readonly (Pick<SpotilocalArtist, 'name'> | string | null | undefined)[]
): string => {
  return artists
    .map((artist) => (typeof artist === 'string' ? artist : artist?.name))
    .filter((name): name is string => Boolean(name))
    .join(', ')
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
