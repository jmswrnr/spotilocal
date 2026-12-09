import { useEffect, useState } from 'react'
import { getArtworkUrl, getDisplaySubtitle } from '@spotilocal/client/helpers'
import { useRemoteApplicationStore } from './useReadApplicationState'

export const App = () => {
  const state = useRemoteApplicationStore()
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null)

  const current = state?.isPlaying ? state.current : null
  const cover = current && current.type !== 'ad' ? getArtworkUrl(current, 'medium') : null

  useEffect(() => {
    setFailedCoverUrl(null)
  }, [cover, current?.uri, Boolean(state)])

  if (!current || current.type === 'ad' || !current.name) {
    return null
  }

  const showCover = Boolean(cover && failedCoverUrl !== cover)
  const subtitle = getDisplaySubtitle(current)

  return (
    <div className="wrapper">
      {showCover && cover ? (
        <img className="cover" src={cover} alt="" onError={() => setFailedCoverUrl(cover)} />
      ) : null}
      <div className={'text' + (showCover ? '' : ' no-cover')}>
        <div className="trackName">{current.name}</div>
        <div className="artists">{subtitle}</div>
      </div>
    </div>
  )
}
