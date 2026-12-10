import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  createSpotilocalClient,
  getArtworkUrl,
  getDisplaySubtitle,
  type SpotilocalConnectionStatus,
  type SpotilocalCurrent
} from '@spotilocal/client'

type OverlayView =
  | { mode: 'hidden' }
  | { mode: 'track'; item: SpotilocalCurrent }
  | { mode: 'transition'; from: SpotilocalCurrent; to: SpotilocalCurrent }

const itemKey = (item: SpotilocalCurrent) =>
  `${item.type}:${item.uri ?? item.name}:${item.name}:${getDisplaySubtitle(item)}:${getArtworkUrl(item, 'large') ?? ''}`
const easeInOut = (t: number) => t * t * (3 - 2 * t)

/**
 * Subscribe to Spotilocal in React without re-rendering at 60fps.
 * React state only updates when the playing track or active transition pair changes,
 * while progress and crossfade opacity are updated imperatively via refs at 60fps.
 */
export function NowPlayingCard({ port = 24872 }: { port?: number }) {
  const [status, setStatus] = useState<SpotilocalConnectionStatus>('disconnected')
  const [view, setView] = useState<OverlayView>({ mode: 'hidden' })
  const lastViewKeyRef = useRef('hidden')
  const latestVisualsRef = useRef<{ barProgress: number; transitionProgress: number | null }>({
    barProgress: 0,
    transitionProgress: null
  })
  const progressBarRef = useRef<HTMLDivElement>(null)
  const fromRef = useRef<HTMLDivElement>(null)
  const toRef = useRef<HTMLDivElement>(null)

  const syncVisuals = () => {
    const { barProgress, transitionProgress } = latestVisualsRef.current
    if (progressBarRef.current) {
      progressBarRef.current.style.transform = `scaleX(${barProgress})`
    }
    if (transitionProgress !== null) {
      const t = easeInOut(transitionProgress)
      if (fromRef.current) fromRef.current.style.opacity = String(1 - t)
      if (toRef.current) toRef.current.style.opacity = String(t)
    }
  }

  useLayoutEffect(() => {
    syncVisuals()
  }, [status, view])

  useEffect(() => {
    const client = createSpotilocalClient({ port })
    const unsubscribeStatus = client.onStatusChange(setStatus)

    const stop = client.onFrame((frame) => {
      if (!frame.isPlaying) {
        if (lastViewKeyRef.current !== 'hidden') {
          lastViewKeyRef.current = 'hidden'
          setView({ mode: 'hidden' })
        }
        return
      }

      if (frame.transition) {
        const { from, to, progress } = frame.transition
        latestVisualsRef.current = {
          barProgress: progress,
          transitionProgress: progress
        }
        const nextKey = `transition:${itemKey(from)}->${itemKey(to)}`
        if (nextKey !== lastViewKeyRef.current) {
          lastViewKeyRef.current = nextKey
          setView({ mode: 'transition', from, to })
        }
        syncVisuals()
      } else if (frame.item && frame.item.type !== 'ad') {
        latestVisualsRef.current = {
          barProgress: frame.progress,
          transitionProgress: null
        }
        const nextKey = `track:${itemKey(frame.item)}`
        if (nextKey !== lastViewKeyRef.current) {
          lastViewKeyRef.current = nextKey
          setView({ mode: 'track', item: frame.item })
        }
        syncVisuals()
      } else if (lastViewKeyRef.current !== 'hidden') {
        lastViewKeyRef.current = 'hidden'
        setView({ mode: 'hidden' })
      }
    })

    client.connect()

    return () => {
      stop()
      unsubscribeStatus()
      client.disconnect()
      lastViewKeyRef.current = 'hidden'
      setView({ mode: 'hidden' })
    }
  }, [port])

  if (status !== 'connected' || view.mode === 'hidden') {
    return null
  }

  return (
    <div style={{ width: 420 }}>
      {view.mode === 'transition' ? (
        <div style={{ position: 'relative', height: 64 }}>
          <div ref={fromRef} style={{ position: 'absolute', inset: 0 }}>
            <TrackRow item={view.from} />
          </div>
          <div ref={toRef} style={{ position: 'absolute', inset: 0 }}>
            <TrackRow item={view.to} />
          </div>
        </div>
      ) : (
        <TrackRow item={view.item} />
      )}
      <div style={{ height: 4, background: 'rgba(255,255,255,0.2)', marginTop: 8 }}>
        <div
          ref={progressBarRef}
          style={{
            height: '100%',
            background: '#1ed760',
            transformOrigin: 'left center'
          }}
        />
      </div>
    </div>
  )
}

function TrackRow({ item }: { item: SpotilocalCurrent }) {
  const artworkUrl = getArtworkUrl(item, 'large')
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      {artworkUrl ? (
        <img
          src={artworkUrl}
          alt=""
          width={64}
          height={64}
          style={{ borderRadius: 8, objectFit: 'cover' }}
        />
      ) : null}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div>{item.name}</div>
        <div style={{ opacity: 0.7 }}>{getDisplaySubtitle(item)}</div>
      </div>
    </div>
  )
}
