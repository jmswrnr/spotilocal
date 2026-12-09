import {
  SpotilocalCurrent,
  SpotilocalCurvePoint,
  SpotilocalDeckTiming,
  SpotilocalHistoryItem,
  SpotilocalQueueTransition,
  SpotilocalRepeatMode,
  SpotilocalTransition,
  SpotilocalTransitionCurveChannel,
  SpotilocalTransitionCurves,
  SpotilocalTransitionKind,
  SpotilocalUpcomingTransition
} from '@shared/types/state'
import { evaluateCurve } from '@spotilocal/client/helpers'

export const MIN_TRANSITION_MS = 500
export const MAX_CROSSFADE_MS = 15_000
export const MAX_MIX_MS = 120_000
const MIX_ENTRY_TOLERANCE_MS = 2_500
const MIX_END_TOLERANCE_MS = 3_000
const CROSSFADE_END_TOLERANCE_MS = 3_000
const CROSSFADE_ENTRY_TOLERANCE_MS = 2_500

type RawSpotifyCurveSegment = {
  start_point?: number
  end_point?: number
  fade_curve?: Array<{ x?: number; y?: number }>
}

const round4 = (n: number): number => Math.round(n * 10_000) / 10_000
const clamp01 = (n: number): number => Math.min(1, Math.max(0, n))

export const parseNumericMeta = (
  meta: Record<string, string> | undefined,
  key: string
): number | null => {
  if (!meta) {
    return null
  }
  const raw = meta[key]
  if (raw === undefined || raw === '') {
    return null
  }
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

/**
 * Flatten Spotify's stringified segment array (`start_point`/`end_point`/`fade_curve`)
 * into a deduplicated, normalized `[0..1]` polyline directly usable for SVG/canvas/interpolation.
 */
export const parseSpotifyCurve = (raw?: string): SpotilocalCurvePoint[] | null => {
  if (!raw || typeof raw !== 'string') {
    return null
  }
  let segments: unknown
  try {
    segments = JSON.parse(raw)
  } catch {
    return null
  }
  if (!Array.isArray(segments) || segments.length === 0) {
    return null
  }

  const rawPoints: SpotilocalCurvePoint[] = []
  for (const seg of segments as RawSpotifyCurveSegment[]) {
    if (
      typeof seg?.start_point !== 'number' ||
      typeof seg?.end_point !== 'number' ||
      !Array.isArray(seg.fade_curve)
    ) {
      continue
    }
    const start = clamp01(seg.start_point)
    const end = clamp01(seg.end_point)
    const span = Math.max(0, end - start)
    for (const pt of seg.fade_curve) {
      if (typeof pt?.x !== 'number' || typeof pt?.y !== 'number') {
        continue
      }
      const x = round4(clamp01(start + clamp01(pt.x) * span))
      const y = round4(clamp01(pt.y))
      const prev = rawPoints[rawPoints.length - 1]
      if (prev && prev.x === x && prev.y === y) {
        continue
      }
      rawPoints.push({ x, y })
    }
  }

  if (rawPoints.length < 2) {
    return null
  }

  // Collapse redundant collinear interior points on flat horizontal runs while preserving
  // step discontinuities (two adjacent points with equal x and different y).
  const simplified: SpotilocalCurvePoint[] = [rawPoints[0]]
  for (let i = 1; i < rawPoints.length - 1; i++) {
    const prev = simplified[simplified.length - 1]
    const curr = rawPoints[i]
    const next = rawPoints[i + 1]
    const isRedundantFlat =
      prev.y === curr.y && curr.y === next.y && prev.x <= curr.x && curr.x <= next.x
    if (!isRedundantFlat) {
      simplified.push(curr)
    }
  }
  const last = rawPoints[rawPoints.length - 1]
  const tail = simplified[simplified.length - 1]
  if (tail.x !== last.x || tail.y !== last.y) {
    simplified.push(last)
  }

  return simplified.length >= 2 ? simplified : null
}

const buildChannel = (
  fromRaw?: string,
  toRaw?: string
): SpotilocalTransitionCurveChannel | null => {
  const from = parseSpotifyCurve(fromRaw)
  const to = parseSpotifyCurve(toRaw)
  if (!from && !to) {
    return null
  }
  return { from, to }
}

export const parseTransitionCurves = (
  outMeta?: Record<string, string>,
  inMeta?: Record<string, string>
): SpotilocalTransitionCurves | null => {
  const volume = buildChannel(outMeta?.['audio.fade_out_curves'], inMeta?.['audio.fade_in_curves'])
  const eqLow = buildChannel(
    outMeta?.['audio.fade_out_eq_low_gain_curves'],
    inMeta?.['audio.fade_in_eq_low_gain_curves']
  )
  const filter = buildChannel(
    outMeta?.['audio.fade_out_filter_cutoff_curves'],
    inMeta?.['audio.fade_in_filter_cutoff_curves']
  )

  if (!volume && !eqLow && !filter) {
    return null
  }
  return { volume, eqLow, filter }
}

/**
 * Estimate the normalized `[0, 1]` crossover point where incoming audio energy
 * overtakes outgoing audio energy across volume, low-EQ, and filter curves.
 * Defaults cleanly to `0.5` when curves are absent or symmetric.
 */
export const estimateHandoffRatio = (curves: SpotilocalTransitionCurves | null): number => {
  if (!curves) {
    return 0.5
  }
  const steps = 100
  let firstTie: number | null = null
  let firstStrict: number | null = null
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const vOut = evaluateCurve(curves.volume?.from, t) ?? 1 - t
    const vIn = evaluateCurve(curves.volume?.to, t) ?? t
    const eqOut = evaluateCurve(curves.eqLow?.from, t) ?? 0.5
    const eqIn = evaluateCurve(curves.eqLow?.to, t) ?? 0.5
    const fltOut = evaluateCurve(curves.filter?.from, t) ?? 0.5
    const fltIn = evaluateCurve(curves.filter?.to, t) ?? 0.5

    const energyOut = vOut * (0.4 + eqOut + fltOut)
    const energyIn = vIn * (0.4 + eqIn + fltIn)
    if (firstTie === null && energyIn >= energyOut) {
      firstTie = t
    }
    if (energyIn > energyOut) {
      firstStrict = t
      break
    }
  }
  if (firstStrict === null || firstStrict === 1) {
    return 0.5
  }
  const ratio = firstTie !== null ? (firstTie + firstStrict) * 0.5 : firstStrict
  // Snap tiny discretization jitter near 0.5 (e.g. 0.50 or 0.51) cleanly to 0.5.
  if (Math.abs(ratio - 0.5) <= 0.02) {
    return 0.5
  }
  return round4(ratio)
}

export const hasMixMetadata = (meta?: Record<string, string>): boolean => {
  if (!meta) {
    return false
  }
  return (
    parseNumericMeta(meta, 'audio.fade_overlap') !== null ||
    parseNumericMeta(meta, 'audio.fade_out_duration') !== null ||
    parseNumericMeta(meta, 'audio.fade_in_duration') !== null ||
    parseNumericMeta(meta, 'audio.fade_out_start_time') !== null
  )
}

export const hasMixFadeOutMetadata = (meta?: Record<string, string>): boolean => {
  if (!meta) {
    return false
  }
  return (
    parseNumericMeta(meta, 'audio.fade_out_duration') !== null ||
    parseNumericMeta(meta, 'audio.fade_out_start_time') !== null
  )
}

const isCrossfadeEligibleTrack = (
  item: SpotilocalCurrent | SpotilocalHistoryItem | null | undefined
): boolean => Boolean(item && item.type === 'track' && !item.isLocal)

export const measureCrossfadeMs = (
  currentDurationMs: number,
  currentMetaDurationMs?: number
): number | null => {
  if (
    currentDurationMs > 0 &&
    typeof currentMetaDurationMs === 'number' &&
    Number.isFinite(currentMetaDurationMs) &&
    currentMetaDurationMs > currentDurationMs
  ) {
    const diffMs = Math.round(currentMetaDurationMs - currentDurationMs)
    if (diffMs >= MIN_TRANSITION_MS && diffMs <= MAX_CROSSFADE_MS) {
      return diffMs
    }
  }
  return null
}

const getAlbumIdentity = (
  item: SpotilocalCurrent | SpotilocalHistoryItem | null
): string | null => {
  if (!item || item.type !== 'track') {
    return null
  }
  return item.album?.uri || item.album?.name || null
}

/**
 * Build the lightweight `transitionIn` edge metadata for an upcoming queue entry
 * given its immediately preceding item and raw Spotify track metadata.
 */
export const buildQueueTransitionIn = (params: {
  isHead: boolean
  prevItem: SpotilocalCurrent | SpotilocalHistoryItem | null
  currItem: SpotilocalHistoryItem
  prevMetadata?: Record<string, string>
  currMetadata?: Record<string, string>
  currentDurationMs?: number
  inferredCrossfadeMs: number | null
  repeatMode: SpotilocalRepeatMode
  isTransitionPreview: boolean
}): SpotilocalQueueTransition | null => {
  const {
    isHead,
    prevItem,
    currItem,
    prevMetadata,
    currMetadata,
    currentDurationMs,
    inferredCrossfadeMs,
    repeatMode,
    isTransitionPreview
  } = params

  if (repeatMode === 'track' || isTransitionPreview || !prevItem || prevItem.type === 'ad') {
    return null
  }

  // 1. Mix mode: Spotify attaches `audio.fade_overlap` and curves to every queued track.
  const mixOverlapMs = parseNumericMeta(currMetadata, 'audio.fade_overlap')
  if (
    mixOverlapMs !== null &&
    mixOverlapMs >= MIN_TRANSITION_MS &&
    mixOverlapMs <= MAX_MIX_MS &&
    prevItem.type === 'track' &&
    currItem.type === 'track'
  ) {
    const fadeOutStartMs = parseNumericMeta(prevMetadata, 'audio.fade_out_start_time')
    const startsAtMs =
      fadeOutStartMs !== null && fadeOutStartMs > 0
        ? fadeOutStartMs
        : isHead && currentDurationMs && currentDurationMs > 0
          ? currentDurationMs
          : null
    const curves = parseTransitionCurves(prevMetadata, currMetadata)
    const handoffRatio = estimateHandoffRatio(curves)
    return {
      kind: 'mix',
      startsAtMs,
      durationMs: Math.round(mixOverlapMs),
      handoffMs: Math.round(mixOverlapMs * handoffRatio)
    }
  }

  // 2. Regular Crossfade: global player setting (skip non-tracks, local files, Mix-trimmed tracks, and consecutive same-album tracks).
  if (
    inferredCrossfadeMs !== null &&
    isCrossfadeEligibleTrack(prevItem) &&
    isCrossfadeEligibleTrack(currItem) &&
    !hasMixMetadata(prevMetadata) &&
    !hasMixMetadata(currMetadata)
  ) {
    if (isHead) {
      return {
        kind: 'crossfade',
        startsAtMs: currentDurationMs && currentDurationMs > 0 ? currentDurationMs : null,
        durationMs: inferredCrossfadeMs,
        handoffMs: Math.round(inferredCrossfadeMs * 0.5)
      }
    }
    const prevAlbum = getAlbumIdentity(prevItem)
    const currAlbum = getAlbumIdentity(currItem)
    if (!(prevAlbum && currAlbum && prevAlbum === currAlbum)) {
      return {
        kind: 'crossfade',
        startsAtMs: null,
        durationMs: inferredCrossfadeMs,
        handoffMs: Math.round(inferredCrossfadeMs * 0.5)
      }
    }
  }

  return null
}

export const queueTransitionEqual = (
  a: SpotilocalQueueTransition | null,
  b: SpotilocalQueueTransition | null
): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.kind === b.kind &&
    a.startsAtMs === b.startsAtMs &&
    a.durationMs === b.durationMs &&
    a.handoffMs === b.handoffMs
  )
}

export const buildUpcomingTransition = (params: {
  current: SpotilocalCurrent | null
  currentDurationMs: number
  currentMetaDurationMs?: number
  currentMetadata?: Record<string, string>
  nextItem: SpotilocalHistoryItem | undefined
  nextMetadata?: Record<string, string>
  repeatMode: SpotilocalRepeatMode
  isTransitionPreview: boolean
}): SpotilocalUpcomingTransition | null => {
  const {
    current,
    currentDurationMs,
    currentMetaDurationMs,
    currentMetadata,
    nextItem,
    nextMetadata,
    repeatMode,
    isTransitionPreview
  } = params

  if (
    !current ||
    current.type === 'ad' ||
    isTransitionPreview ||
    repeatMode === 'track' ||
    !nextItem ||
    !nextItem.name ||
    currentDurationMs <= 0
  ) {
    return null
  }

  // 1. Mix mode: next_tracks[0] carries `audio.fade_overlap` (and optional curves).
  const mixOverlapMs = parseNumericMeta(nextMetadata, 'audio.fade_overlap')
  if (
    mixOverlapMs !== null &&
    mixOverlapMs >= MIN_TRANSITION_MS &&
    mixOverlapMs <= MAX_MIX_MS &&
    current.type === 'track' &&
    nextItem.type === 'track'
  ) {
    const fadeOutStartMs = parseNumericMeta(currentMetadata, 'audio.fade_out_start_time')
    const startsAtMs =
      fadeOutStartMs !== null && fadeOutStartMs > 0 ? fadeOutStartMs : currentDurationMs
    const curves = parseTransitionCurves(currentMetadata, nextMetadata)
    const handoffRatio = estimateHandoffRatio(curves)
    return {
      status: 'upcoming',
      kind: 'mix',
      startsAtMs,
      durationMs: Math.round(mixOverlapMs),
      handoffMs: Math.round(mixOverlapMs * handoffRatio),
      from: current,
      to: nextItem,
      curves
    }
  }

  // 2. Regular Crossfade: Spotify truncates player_state.duration by the crossfade length.
  if (
    isCrossfadeEligibleTrack(current) &&
    isCrossfadeEligibleTrack(nextItem) &&
    !hasMixMetadata(currentMetadata) &&
    !hasMixMetadata(nextMetadata)
  ) {
    const diffMs = measureCrossfadeMs(currentDurationMs, currentMetaDurationMs)
    if (diffMs !== null) {
      return {
        status: 'upcoming',
        kind: 'crossfade',
        startsAtMs: currentDurationMs,
        durationMs: diffMs,
        handoffMs: Math.round(diffMs * 0.5),
        from: current,
        to: nextItem,
        curves: null
      }
    }
  }

  return null
}

export type OutgoingTrackSnapshot = {
  playbackId?: string
  rawTrackUri?: string
  current: SpotilocalCurrent
  isPlaying: boolean
  positionMs: number
  durationMs: number
  metaDurationMs?: number
  playbackSpeed: number
  lastUpdatedAt: number | null
  serverLastUpdatedAt?: number
  metadata?: Record<string, string>
  isPreview?: boolean
}

export type DetectedTransition = {
  kind: SpotilocalTransitionKind
  durationMs: number
  handoffMs: number
  initialElapsedMs: number
  curves: SpotilocalTransitionCurves | null
  fromTiming: SpotilocalDeckTiming
}

export const detectIncomingTransition = (params: {
  outgoing: OutgoingTrackSnapshot | null
  incomingPlaybackId?: string
  incomingTrackUri?: string
  incomingPositionMs: number
  incomingIsPlaying: boolean
  incomingMetadata?: Record<string, string>
  incomingAnchorAt: number
  incomingServerAnchorAt?: number
  repeatMode?: SpotilocalRepeatMode
  isTransitionPreview?: boolean
}): DetectedTransition | null => {
  const {
    outgoing,
    incomingPlaybackId,
    incomingTrackUri,
    incomingPositionMs,
    incomingIsPlaying,
    incomingMetadata,
    incomingAnchorAt,
    incomingServerAnchorAt,
    repeatMode,
    isTransitionPreview
  } = params

  if (
    !outgoing ||
    !outgoing.isPlaying ||
    !incomingIsPlaying ||
    outgoing.isPreview ||
    isTransitionPreview ||
    repeatMode === 'track' ||
    outgoing.current.type !== 'track'
  ) {
    return null
  }
  if (incomingTrackUri && !incomingTrackUri.startsWith('spotify:track:')) {
    return null
  }
  // Must be a new playback instance (never re-trigger on seeks within the same playbackId).
  if (outgoing.playbackId && incomingPlaybackId && outgoing.playbackId === incomingPlaybackId) {
    return null
  }

  const speed = outgoing.playbackSpeed > 0 ? outgoing.playbackSpeed : 1
  const elapsedOnOutgoing =
    outgoing.serverLastUpdatedAt !== undefined && incomingServerAnchorAt !== undefined
      ? Math.max(0, incomingServerAnchorAt - outgoing.serverLastUpdatedAt) * speed
      : outgoing.lastUpdatedAt !== null
        ? Math.max(0, incomingAnchorAt - outgoing.lastUpdatedAt) * speed
        : 0
  const expectedOutgoingPos = outgoing.positionMs + elapsedOnOutgoing

  // 1. Mix mode: outgoing has Mix fade-out metadata, reached its fade-out window, and
  // incoming track carries `audio.fade_overlap` starting near `audio.fade_in_start_time`.
  const mixOverlapMs = parseNumericMeta(incomingMetadata, 'audio.fade_overlap')
  if (
    mixOverlapMs !== null &&
    mixOverlapMs >= MIN_TRANSITION_MS &&
    mixOverlapMs <= MAX_MIX_MS &&
    hasMixFadeOutMetadata(outgoing.metadata)
  ) {
    const fadeInStartMs = parseNumericMeta(incomingMetadata, 'audio.fade_in_start_time') ?? 0
    const rawFadeOutStartMs = parseNumericMeta(outgoing.metadata, 'audio.fade_out_start_time')
    const fadeOutStartMs =
      rawFadeOutStartMs !== null && rawFadeOutStartMs > 0 ? rawFadeOutStartMs : outgoing.durationMs
    const durationMs = Math.round(mixOverlapMs)
    const initialElapsedMs = Math.min(
      durationMs,
      Math.max(0, Math.round(incomingPositionMs - fadeInStartMs))
    )
    if (
      fadeOutStartMs > 0 &&
      initialElapsedMs < durationMs &&
      Math.abs(incomingPositionMs - fadeInStartMs) <= MIX_ENTRY_TOLERANCE_MS &&
      expectedOutgoingPos >= fadeOutStartMs - MIX_END_TOLERANCE_MS
    ) {
      const curves = parseTransitionCurves(outgoing.metadata, incomingMetadata)
      const handoffRatio = estimateHandoffRatio(curves)
      const fadeOutDurationMs =
        parseNumericMeta(outgoing.metadata, 'audio.fade_out_duration') ?? mixOverlapMs
      const fromDurationMs = Math.round(fadeOutStartMs + fadeOutDurationMs)
      return {
        kind: 'mix',
        durationMs,
        handoffMs: Math.round(mixOverlapMs * handoffRatio),
        initialElapsedMs,
        curves,
        fromTiming: {
          positionMs: Math.min(
            fromDurationMs,
            Math.round(fadeOutStartMs + initialElapsedMs * speed)
          ),
          durationMs: fromDurationMs,
          playbackSpeed: speed
        }
      }
    }
  }

  // 2. Regular Crossfade: non-local tracks without Mix metadata, outgoing reached truncated duration, incoming enters near 0ms.
  if (
    !outgoing.current.isLocal &&
    !hasMixMetadata(outgoing.metadata) &&
    !hasMixMetadata(incomingMetadata) &&
    outgoing.durationMs > 0 &&
    typeof outgoing.metaDurationMs === 'number' &&
    outgoing.metaDurationMs > outgoing.durationMs &&
    incomingPositionMs <= CROSSFADE_ENTRY_TOLERANCE_MS
  ) {
    const crossfadeMs = Math.round(outgoing.metaDurationMs - outgoing.durationMs)
    const initialElapsedMs = Math.min(crossfadeMs, Math.max(0, Math.round(incomingPositionMs)))
    if (
      crossfadeMs >= MIN_TRANSITION_MS &&
      crossfadeMs <= MAX_CROSSFADE_MS &&
      initialElapsedMs < crossfadeMs
    ) {
      if (expectedOutgoingPos >= outgoing.durationMs - CROSSFADE_END_TOLERANCE_MS) {
        const fromDurationMs = Math.round(outgoing.metaDurationMs)
        return {
          kind: 'crossfade',
          durationMs: crossfadeMs,
          handoffMs: Math.round(crossfadeMs * 0.5),
          initialElapsedMs,
          curves: null,
          fromTiming: {
            positionMs: Math.min(
              fromDurationMs,
              Math.round(outgoing.durationMs + initialElapsedMs * speed)
            ),
            durationMs: fromDurationMs,
            playbackSpeed: speed
          }
        }
      }
    }
  }

  return null
}

const curvePointsEqual = (
  a: SpotilocalCurvePoint[] | null,
  b: SpotilocalCurvePoint[] | null
): boolean => {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((pt, i) => pt.x === b[i].x && pt.y === b[i].y)
}

const curveChannelEqual = (
  a: SpotilocalTransitionCurveChannel | null,
  b: SpotilocalTransitionCurveChannel | null
): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return curvePointsEqual(a.from, b.from) && curvePointsEqual(a.to, b.to)
}

export const transitionCurvesEqual = (
  a: SpotilocalTransitionCurves | null,
  b: SpotilocalTransitionCurves | null
): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return (
    curveChannelEqual(a.volume, b.volume) &&
    curveChannelEqual(a.eqLow, b.eqLow) &&
    curveChannelEqual(a.filter, b.filter)
  )
}

const deckTimingEqual = (a: SpotilocalDeckTiming, b: SpotilocalDeckTiming): boolean =>
  a.positionMs === b.positionMs &&
  a.durationMs === b.durationMs &&
  a.playbackSpeed === b.playbackSpeed

export const transitionEqual = (
  a: SpotilocalTransition | null,
  b: SpotilocalTransition | null,
  currentEq: (x: SpotilocalCurrent | null, y: SpotilocalCurrent | null) => boolean,
  historyItemEq: (x: SpotilocalHistoryItem, y: SpotilocalHistoryItem) => boolean
): boolean => {
  if (a === b) return true
  if (!a || !b || a.status !== b.status) return false
  if (
    a.kind !== b.kind ||
    a.durationMs !== b.durationMs ||
    a.handoffMs !== b.handoffMs ||
    !currentEq(a.from, b.from) ||
    !transitionCurvesEqual(a.curves, b.curves)
  ) {
    return false
  }
  if (a.status === 'upcoming' && b.status === 'upcoming') {
    return a.startsAtMs === b.startsAtMs && historyItemEq(a.to, b.to)
  }
  if (a.status === 'active' && b.status === 'active') {
    return (
      a.elapsedMs === b.elapsedMs &&
      currentEq(a.to, b.to) &&
      deckTimingEqual(a.fromTiming, b.fromTiming) &&
      deckTimingEqual(a.toTiming, b.toTiming)
    )
  }
  return false
}
