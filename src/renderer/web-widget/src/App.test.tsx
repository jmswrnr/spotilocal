import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SPOTILOCAL_SCHEMA_VERSION, type SpotilocalState } from '@spotilocal/client'

const storeState = vi.hoisted(() => ({
  current: null as SpotilocalState | null
}))

vi.mock('./useReadApplicationState', () => ({
  useRemoteApplicationStore: (selector?: (s: SpotilocalState | null) => unknown) =>
    selector ? selector(storeState.current) : storeState.current
}))

import { App } from './App'

const makeState = (overrides: Partial<SpotilocalState> = {}): SpotilocalState => ({
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isPlaying: true,
  isShuffling: false,
  repeatMode: 'off',
  positionMs: 1000,
  durationMs: 180_000,
  playbackSpeed: 1,
  lastUpdatedAt: 1_700_000_000_000,
  current: {
    type: 'track',
    uri: 'spotify:track:1',
    name: 'Midnight City',
    isLocal: false,
    isExplicit: false,
    canvas: null,
    images: {
      small: 'https://i.scdn.co/image/s1',
      medium: 'https://i.scdn.co/image/m1',
      large: 'https://i.scdn.co/image/l1'
    },
    album: {
      uri: 'spotify:album:1',
      name: 'Hurry Up',
      images: null
    },
    artists: [{ uri: 'spotify:artist:1', name: 'M83' }]
  },
  transition: null,
  context: null,
  device: null,
  queue: [],
  previous: [],
  ...overrides
})

describe('Web Widget App', () => {
  beforeEach(() => {
    storeState.current = null
  })

  it('renders nothing when disconnected, paused, or playing an ad', () => {
    expect(renderToStaticMarkup(<App />)).toBe('')

    storeState.current = makeState({ isPlaying: false })
    expect(renderToStaticMarkup(<App />)).toBe('')

    storeState.current = makeState({
      isPlaying: true,
      current: { type: 'ad', uri: 'spotify:ad:1', name: 'Advertisement', images: null }
    })
    expect(renderToStaticMarkup(<App />)).toBe('')
  })

  it('renders track artwork and metadata when playing, and falls back cleanly when cover art is absent', () => {
    storeState.current = makeState()
    const withCover = renderToStaticMarkup(<App />)
    expect(withCover).toContain('Midnight City')
    expect(withCover).toContain('M83')
    expect(withCover).toContain('src="https://i.scdn.co/image/m1"')
    expect(withCover).not.toContain('no-cover')

    storeState.current = makeState({
      current: {
        type: 'track',
        uri: 'spotify:track:2',
        name: 'Local Demo',
        isLocal: true,
        isExplicit: null,
        canvas: null,
        images: null,
        album: { uri: null, name: 'Local Album', images: null },
        artists: [{ uri: null, name: 'Indie Artist' }]
      }
    })
    const noCover = renderToStaticMarkup(<App />)
    expect(noCover).toContain('Local Demo')
    expect(noCover).toContain('Indie Artist')
    expect(noCover).toContain('no-cover')
    expect(noCover).not.toContain('<img')
  })

  it('renders podcast episode show name as subtitle', () => {
    storeState.current = makeState({
      current: {
        type: 'episode',
        uri: 'spotify:episode:ep1',
        name: 'Episode 42',
        isExplicit: null,
        images: null,
        show: { uri: 'spotify:show:s1', name: 'Tech Talk', publisher: 'Net', images: null }
      }
    })
    const html = renderToStaticMarkup(<App />)
    expect(html).toContain('Episode 42')
    expect(html).toContain('Tech Talk')
  })
})
