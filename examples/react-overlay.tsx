import { useEffect, useRef, useState } from 'react'
import {
  createPlaybackFrameLoop,
  createSpotilocalClient,
  getArtworkUrl,
  getDisplaySubtitle,
  type SpotilocalConnectionStatus,
  type SpotilocalCurrent,
  type SpotilocalState
} from '@spotilocal/client'

/**
 * Subscribe to Spotilocal in React without re-rendering at 60fps.
 * Track metadata updates only when the displayed item changes (including transition handoffs),
 * while `progressRef` is updated imperatively on each animation frame.
 */
export function NowPlayingCard({ port = 24872 }: { port?: number }) {
  const [status, setStatus] = useState<SpotilocalConnectionStatus>('disconnected')
  const [state, setState] = useState<SpotilocalState | null>(null)
  const [displayedItem, setDisplayedItem] = useState<SpotilocalCurrent | null>(null)
  const progressBarRef = useRef<HTMLDivElement>(null)
  const lastDisplayedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const client = createSpotilocalClient({ port })
    const unsubscribeStatus = client.onStatusChange(setStatus)
    const unsubscribeState = client.subscribe(setState)

    const loop = createPlaybackFrameLoop(client, (frame) => {
      if (progressBarRef.current) {
        progressBarRef.current.style.transform = `scaleX(${frame.progress})`
      }
      const next = frame.displayedItem
      const nextKey = next ? `${next.type}:${next.uri ?? next.name}:${next.name}` : null
      if (nextKey !== lastDisplayedKeyRef.current) {
        lastDisplayedKeyRef.current = nextKey
        setDisplayedItem(next)
      }
    })

    client.connect()

    return () => {
      loop.stop()
      unsubscribeState()
      unsubscribeStatus()
      client.disconnect()
    }
  }, [port])

  if (
    status !== 'connected' ||
    !state?.isPlaying ||
    !displayedItem ||
    displayedItem.type === 'ad'
  ) {
    return null
  }

  const artworkUrl = getArtworkUrl(displayedItem, 'large')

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
        <div>{displayedItem.name}</div>
        <div style={{ opacity: 0.7 }}>{getDisplaySubtitle(displayedItem)}</div>
        <div style={{ height: 4, background: 'rgba(255,255,255,0.2)', marginTop: 8 }}>
          <div
            ref={progressBarRef}
            style={{
              height: '100%',
              background: '#1ed760',
              transformOrigin: 'left center',
              transform: 'scaleX(0)'
            }}
          />
        </div>
      </div>
    </div>
  )
}
