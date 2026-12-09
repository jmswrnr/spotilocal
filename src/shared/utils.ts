import { Artist, SpotilocalCurrent, Track } from '@shared/types/state'
import { getDisplaySubtitle } from '@spotilocal/client/helpers'

export const DEFAULT_TEXT_FORMAT = '{track} - {artist}'

export const TEXT_FORMAT_TOKENS = [
  { label: 'Track', token: '{track}', ariaLabel: 'Insert track title token' },
  { label: 'Artist', token: '{artist}', ariaLabel: 'Insert artist token' },
  { label: 'Album', token: '{album}', ariaLabel: 'Insert album token' },
  { label: '↵', token: '\\n', ariaLabel: 'Insert line break' }
] as const

export const formatArtists = (artists: (Artist | undefined)[]) =>
  artists.map((artist) => artist?.name ?? '?').join(', ')

export const formatName = (track: Track, artists: (Artist | undefined)[]) =>
  `${track.name} - ${formatArtists(artists)}`

export const getCollectionName = (current: SpotilocalCurrent | null | undefined): string => {
  if (!current) return ''
  switch (current.type) {
    case 'track':
      return current.album.name || ''
    case 'episode':
      return current.show.name || ''
    case 'chapter':
      return current.audiobook.name || ''
    case 'ad':
    case 'unknown':
      return ''
  }
}

/**
 * Format a `SpotilocalCurrent` item using a user template supporting
 * `{track}`, `{artist}`, `{album}`, and `\n` line breaks.
 */
export const formatTrackText = (
  template: string | undefined,
  current: SpotilocalCurrent | null | undefined,
  lineBreak: string = '\n'
): string => {
  if (!current || current.type === 'ad' || !current.name) {
    return ''
  }

  const effectiveTemplate = template && template.length > 0 ? template : DEFAULT_TEXT_FORMAT
  const track = current.name
  const artist = getDisplaySubtitle(current)
  const album = getCollectionName(current)

  // Preserve exact default behavior when subtitle/artists are empty (no trailing " - ").
  if (effectiveTemplate === DEFAULT_TEXT_FORMAT) {
    return artist ? `${track} - ${artist}` : track
  }

  const values: Record<string, string> = { track, artist, album }
  return effectiveTemplate.replace(
    /\\n|\r\n|\r|\n|\{(track|artist|album)\}/gi,
    (_match, token?: string) => (token ? values[token.toLowerCase()] : lineBreak)
  )
}
