import {
  createPlaybackFrameLoop,
  createSpotilocalClient,
  evaluateCurve,
  getDisplaySubtitle,
  getQueueTimeline,
  type SpotilocalPlaybackFrame,
  type SpotilocalState
} from '@spotilocal/client'

export interface DualDeckVisualSnapshot {
  phase: SpotilocalPlaybackFrame['transitionPhase']
  displayedTitle: string | null
  fromDeck: {
    name: string
    subtitle: string
    weight: number
    progress: number | null
    eqLow: number | null
    filter: number | null
  } | null
  toDeck: {
    name: string
    subtitle: string
    weight: number
    progress: number | null
    eqLow: number | null
    filter: number | null
  } | null
  upcomingSetlist: string[]
}

/**
 * Computes a dual-deck visual state for Spotify Mix and Crossfade overlays,
 * combining `frame.mixWeights`, best-effort Mix EQ/filter curves (`evaluateCurve`),
 * and the interleaved queue timeline (`getQueueTimeline`).
 */
export function mountMixDualDeckController(
  onRender: (snapshot: DualDeckVisualSnapshot) => void,
  port = 24872
): () => void {
  const client = createSpotilocalClient({ port })

  const loop = createPlaybackFrameLoop(client, (frame, state: SpotilocalState) => {
    const activeTransition = state.transition?.status === 'active' ? state.transition : null
    const progress = frame.transitionProgress ?? 0
    const curves = activeTransition?.curves ?? null

    const upcomingSetlist = getQueueTimeline(state).map((entry) => {
      if (entry.kind === 'transition') {
        const label = entry.transition.presetName ?? entry.transition.kind
        return `↳ [${entry.status}] ${label} (${Math.round(entry.transition.durationMs / 1000)}s)`
      }
      const prefix = entry.role === 'current' ? '▶' : `${entry.queueIndex + 1}.`
      return `${prefix} ${entry.item.name}`
    })

    onRender({
      phase: frame.transitionPhase,
      displayedTitle: frame.displayedItem?.name ?? null,
      fromDeck: activeTransition
        ? {
            name: activeTransition.from.name,
            subtitle: getDisplaySubtitle(activeTransition.from),
            weight: frame.mixWeights?.from ?? 0,
            progress: frame.fromProgress,
            eqLow: curves?.eqLow ? evaluateCurve(curves.eqLow.from, progress) : null,
            filter: curves?.filter ? evaluateCurve(curves.filter.from, progress) : null
          }
        : null,
      toDeck: activeTransition
        ? {
            name: activeTransition.to.name,
            subtitle: getDisplaySubtitle(activeTransition.to),
            weight: frame.mixWeights?.to ?? 1,
            progress: frame.toProgress,
            eqLow: curves?.eqLow ? evaluateCurve(curves.eqLow.to, progress) : null,
            filter: curves?.filter ? evaluateCurve(curves.filter.to, progress) : null
          }
        : null,
      upcomingSetlist
    })
  })

  client.connect()

  return () => {
    loop.stop()
    client.disconnect()
  }
}
