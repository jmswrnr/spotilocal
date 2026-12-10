import {
  createSpotilocalClient,
  evaluateCurve,
  getDisplaySubtitle,
  type SpotilocalCurrent,
  type SpotilocalState
} from '@spotilocal/client'

export interface DualDeckVisualSnapshot {
  /** Active transition progress, or `null` during normal single-track playback. */
  transition: {
    kind: 'mix' | 'crossfade'
    /** Linear `[0, 1]` transition progress. */
    progress: number
    /** Estimated normalized `[0, 1]` point where musical dominance hands off from `from` to `to`. */
    handoffProgress: number
    from: {
      item: SpotilocalCurrent
      subtitle: string
      volume: number | null
      progress: number
      eqLow: number | null
      eqMid: number | null
      eqHigh: number | null
      filter: number | null
      noise: number | null
      echoDryWet: number | null
      reverbDryWet: number | null
      rollTimeMs: number | null
    }
    to: {
      item: SpotilocalCurrent
      subtitle: string
      volume: number | null
      progress: number
      eqLow: number | null
      eqMid: number | null
      eqHigh: number | null
      filter: number | null
      noise: number | null
    }
  } | null
  /** Current track (`state.current`). */
  item: SpotilocalCurrent | null
  progress: number
  upcomingSetlist: string[]
}

const formatSetlist = (state: SpotilocalState): string[] => {
  const lines: string[] = []
  if (state.current) {
    lines.push(`▶ ${state.current.name ?? ''}`)
  }
  state.queue.forEach((item, index) => {
    if (item.transitionIn) {
      lines.push(
        `↳ [${item.transitionIn.kind}] (${Math.round(item.transitionIn.durationMs / 1000)}s)`
      )
    }
    lines.push(`${index + 1}. ${item.name ?? ''}`)
  })
  return lines
}

/**
 * Advanced dual-deck controller for DJ / Spotify Mix overlays.
 *
 * Most overlays only need `frame.transition.from`, `frame.transition.to`, and
 * `frame.transition.progress` (linear `0..1`). This example shows how to also
 * sample Spotify's raw Mix automation curves (`evaluateCurve`) and format
 * upcoming queue transitions directly from `state.queue`.
 */
export function mountMixDualDeckController(
  onRender: (snapshot: DualDeckVisualSnapshot) => void,
  port = 24872
): () => void {
  const client = createSpotilocalClient({ port, curves: true, queue: 10 })

  let cachedState: SpotilocalState | null = null
  let cachedSetlist: string[] = []

  const stop = client.onFrame((frame, state: SpotilocalState) => {
    if (state !== cachedState) {
      cachedState = state
      cachedSetlist = formatSetlist(state)
    }

    const t = frame.transition
    onRender({
      item: frame.item,
      progress: frame.progress,
      transition: t
        ? {
            kind: t.kind,
            progress: t.progress,
            handoffProgress: t.handoffProgress,
            from: {
              item: t.from,
              subtitle: getDisplaySubtitle(t.from),
              volume: evaluateCurve(t.curves?.volume?.from, t.progress),
              progress: t.fromProgress,
              eqLow: evaluateCurve(t.curves?.eqLow?.from, t.progress),
              eqMid: evaluateCurve(t.curves?.eqMid?.from, t.progress),
              eqHigh: evaluateCurve(t.curves?.eqHigh?.from, t.progress),
              filter: evaluateCurve(t.curves?.filter?.from, t.progress),
              noise: evaluateCurve(t.curves?.noise?.from, t.progress),
              echoDryWet: evaluateCurve(t.effects?.echo?.dryWet?.from, t.progress),
              reverbDryWet: evaluateCurve(t.effects?.reverb?.dryWet?.from, t.progress),
              rollTimeMs: evaluateCurve(t.effects?.roll?.timeMs?.from, t.progress)
            },
            to: {
              item: t.to,
              subtitle: getDisplaySubtitle(t.to),
              volume: evaluateCurve(t.curves?.volume?.to, t.progress),
              progress: t.toProgress,
              eqLow: evaluateCurve(t.curves?.eqLow?.to, t.progress),
              eqMid: evaluateCurve(t.curves?.eqMid?.to, t.progress),
              eqHigh: evaluateCurve(t.curves?.eqHigh?.to, t.progress),
              filter: evaluateCurve(t.curves?.filter?.to, t.progress),
              noise: evaluateCurve(t.curves?.noise?.to, t.progress)
            }
          }
        : null,
      upcomingSetlist: cachedSetlist
    })
  })

  client.connect()

  return () => {
    stop()
    client.disconnect()
  }
}
