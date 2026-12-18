import { describe, expect, it } from 'vitest'
import type { SpotilocalCurrent } from './types/state'
import { DEFAULT_TEXT_FORMAT, formatTrackText } from './utils'

const makeTrack = (
  overrides: { name?: string; artist?: string; album?: string } = {}
): SpotilocalCurrent => ({
  type: 'track',
  uri: 'spotify:track:1',
  name: overrides.name ?? 'Song',
  durationMs: 180_000,
  isLocal: false,
  isExplicit: false,
  canvas: null,
  images: null,
  album: {
    uri: 'spotify:album:1',
    name: overrides.album ?? 'Album',
    images: null
  },
  artists:
    overrides.artist === ''
      ? []
      : [{ uri: 'spotify:artist:1', name: overrides.artist ?? 'Artist' }],
  uid: null,
  source: 'context',
  playbackId: null
})

describe('formatTrackText', () => {
  it('preserves default formatting without trailing separator when artist is empty', () => {
    expect(formatTrackText(DEFAULT_TEXT_FORMAT, makeTrack({ name: 'Solo', artist: '' }))).toBe(
      'Solo'
    )
    expect(formatTrackText('', makeTrack({ name: 'Hit', artist: 'Singer' }))).toBe('Hit - Singer')
  })

  it("does not corrupt $ replacement patterns ($$, $&, $`, $') in track/artist/album metadata", () => {
    const track = makeTrack({
      name: '$$100 $& Remix',
      artist: 'Joey Bada$$ & A$AP Rocky',
      album: "Cash $' Rules $` All"
    })
    expect(formatTrackText('{artist} — {track} ({album})', track)).toBe(
      "Joey Bada$$ & A$AP Rocky — $$100 $& Remix (Cash $' Rules $` All)"
    )
  })

  it('does not recursively expand literal {artist} or {album} tokens inside track names', () => {
    const track = makeTrack({
      name: 'Literal {artist} and {album}',
      artist: 'Daft Punk',
      album: 'Discovery'
    })
    expect(formatTrackText('{track} | {artist} | {album}', track)).toBe(
      'Literal {artist} and {album} | Daft Punk | Discovery'
    )
  })

  it('normalizes escaped \\n, LF, CRLF, and CR line breaks to the target EOL', () => {
    const track = makeTrack({ name: 'Track', artist: 'Artist', album: 'Album' })
    expect(formatTrackText('{track}\\n{artist}\r\n{album}\rEnd', track, '\r\n')).toBe(
      'Track\r\nArtist\r\nAlbum\r\nEnd'
    )
  })

  it('handles episodes, chapters, and returns empty string for ads or null', () => {
    const episode: SpotilocalCurrent = {
      type: 'episode',
      uri: 'spotify:episode:1',
      name: 'Ep 1',
      durationMs: 600_000,
      isExplicit: null,
      images: null,
      show: { uri: 'spotify:show:1', name: 'My Podcast', publisher: 'Pub', images: null },
      uid: null,
      source: 'context',
      playbackId: null
    }
    const chapter: SpotilocalCurrent = {
      type: 'chapter',
      uri: 'spotify:chapter:1',
      name: 'Ch 1',
      durationMs: 900_000,
      isExplicit: null,
      images: null,
      audiobook: {
        uri: 'spotify:audiobook:1',
        name: 'My Book',
        authors: [{ uri: null, name: 'Author' }],
        images: null
      },
      uid: null,
      source: 'context',
      playbackId: null
    }
    const ad: SpotilocalCurrent = {
      type: 'ad',
      uri: 'spotify:ad:1',
      name: 'Ad',
      images: null,
      playbackId: null,
      uid: null
    }
    expect(formatTrackText('{track} ({album})', episode)).toBe('Ep 1 (My Podcast)')
    expect(formatTrackText('{track} - {album}', chapter)).toBe('Ch 1 - My Book')
    expect(formatTrackText('{track}', ad)).toBe('')
    expect(formatTrackText('{track}', null)).toBe('')
  })
})
