import fs from 'node:fs'
import { historyJsonOutput } from '../../constants'
import { Album, ApplicationState, Artist, Track } from '@shared/types/state'
import { isSafeSpotifyKey, isSyntheticTrack } from '../image-url'
import { logger } from '../../logger'

let historyCorruptOnLoad = false

export const wasHistoryCorruptOnLoad = (): boolean => historyCorruptOnLoad

export type HistoryJson = {
  trackMap: ApplicationState['trackMap']
  albumMap: ApplicationState['albumMap']
  artistMap: ApplicationState['artistMap']
  history: ApplicationState['playbackHistory']
  latestPlaybackId?: string
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const sanitizeTrackMap = (raw: unknown): Record<string, Track> => {
  const result: Record<string, Track> = {}
  if (!isPlainRecord(raw)) {
    return result
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeSpotifyKey(key) || !isPlainRecord(value)) {
      continue
    }
    if (
      !isSafeSpotifyKey(value.uri) ||
      typeof value.name !== 'string' ||
      !isSafeSpotifyKey(value.albumUri) ||
      !Array.isArray(value.artistUris) ||
      !value.artistUris.every((u) => isSafeSpotifyKey(u))
    ) {
      continue
    }
    const clean: Track = {
      uri: value.uri,
      name: value.name,
      albumUri: value.albumUri,
      artistUris: value.artistUris
    }
    if (typeof value.explicit === 'boolean') {
      clean.explicit = value.explicit
    }
    if (
      isSafeSpotifyKey(value.linkedFromUri) &&
      value.linkedFromUri.startsWith('spotify:track:') &&
      value.linkedFromUri !== clean.uri
    ) {
      clean.linkedFromUri = value.linkedFromUri
    }
    result[key] = clean
  }
  for (const track of Object.values(result)) {
    if (!isSyntheticTrack(track) && track.linkedFromUri && track.linkedFromUri !== track.uri) {
      const existingAtLinked = Object.hasOwn(result, track.linkedFromUri)
        ? result[track.linkedFromUri]
        : undefined
      if (!existingAtLinked || isSyntheticTrack(existingAtLinked)) {
        result[track.linkedFromUri] = track
      }
    }
  }
  return result
}

const sanitizeAlbumMap = (raw: unknown): Record<string, Album> => {
  const result: Record<string, Album> = {}
  if (!isPlainRecord(raw)) {
    return result
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeSpotifyKey(key) || !isPlainRecord(value)) {
      continue
    }
    if (!isSafeSpotifyKey(value.uri) || typeof value.name !== 'string') {
      continue
    }
    result[key] = { uri: value.uri, name: value.name }
  }
  return result
}

const sanitizeArtistMap = (raw: unknown): Record<string, Artist> => {
  const result: Record<string, Artist> = {}
  if (!isPlainRecord(raw)) {
    return result
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeSpotifyKey(key) || !isPlainRecord(value)) {
      continue
    }
    if (!isSafeSpotifyKey(value.uri) || typeof value.name !== 'string') {
      continue
    }
    result[key] = { uri: value.uri, name: value.name }
  }
  return result
}

const sanitizeHistoryEntries = (raw: unknown): ApplicationState['playbackHistory'] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const result: ApplicationState['playbackHistory'] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry)) {
      continue
    }
    if (
      isSafeSpotifyKey(entry.trackUri) &&
      typeof entry.timestamp === 'number' &&
      Number.isFinite(entry.timestamp)
    ) {
      result.push({
        trackUri: entry.trackUri,
        timestamp: entry.timestamp
      })
    }
  }
  return result
}

const backupCorruptHistoryFile = () => {
  try {
    if (typeof fs.copyFileSync === 'function') {
      fs.copyFileSync(historyJsonOutput, `${historyJsonOutput}.corrupt.${Date.now()}.bak`)
    }
  } catch (backupError) {
    logger.warn('history', 'Failed to back up corrupt Spotilocal_History.json', backupError)
  }
}

export const loadHistoryJson = (): HistoryJson | null => {
  historyCorruptOnLoad = false
  let jsonString: string
  try {
    jsonString = fs.readFileSync(historyJsonOutput, 'utf-8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code && code !== 'ENOENT') {
      logger.error('history', 'Failed to read Spotilocal_History.json', error)
    }
    return null
  }

  try {
    const parsed = JSON.parse(jsonString) as Partial<HistoryJson>
    if (!isPlainRecord(parsed)) {
      historyCorruptOnLoad = true
      logger.error('history', 'Spotilocal_History.json root is not an object; backing up file')
      backupCorruptHistoryFile()
      return null
    }
    return {
      trackMap: sanitizeTrackMap(parsed.trackMap),
      albumMap: sanitizeAlbumMap(parsed.albumMap),
      artistMap: sanitizeArtistMap(parsed.artistMap),
      history: sanitizeHistoryEntries(parsed.history),
      latestPlaybackId:
        typeof parsed.latestPlaybackId === 'string' ? parsed.latestPlaybackId : undefined
    }
  } catch (error) {
    historyCorruptOnLoad = true
    logger.error('history', 'Corrupt Spotilocal_History.json detected; backing up file', error)
    backupCorruptHistoryFile()
    return null
  }
}
