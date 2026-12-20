import { applicationStore, detectHasHistoryFiles } from '../../state'
import { shallow } from 'zustand/shallow'
import { Album, ApplicationState, Artist, Track } from '@shared/types/state'
import { produce } from 'immer'
import { writeToString } from '@fast-csv/format'
import { historyCsvOutput, historyJsonOutput, historyTxtOutput } from '../../constants'
import { HistoryJson, MAX_HISTORY_ENTRIES, wasHistoryCorruptOnLoad } from '../loaders/history'
import dayjs from 'dayjs'
import { EOL } from 'node:os'
import { formatArtists, formatName } from '@shared/utils'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'
import { logger } from '../../logger'
import { isSafeSpotifyKey, isSyntheticTrack } from '../image-url'
import { getLinkedTrackUris, getPlayingTrackUris, getRequestedTrackUris } from '../api-handlers'
import { isAdItem, resetPreviousTracker } from '../resolver'

const HISTORY_WRITE_DEBOUNCE_MS = 250
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r\n]/

type FallbackHistoryMetadata = {
  track: Track
  album: Album
  artists: Artist[]
}

type HistorySlice = {
  trackMap: ApplicationState['trackMap']
  albumMap: ApplicationState['albumMap']
  artistMap: ApplicationState['artistMap']
  history: ApplicationState['playbackHistory']
  latestPlaybackId?: string
}

let pendingHistoryTimer: ReturnType<typeof setTimeout> | null = null
let activeHistoryWrite: Promise<void> | null = null
let lastWrittenHistoryJson: string | undefined
let historyGeneration = 0
let historyWriteSeq = 0
let isClearingHistory = false
let cachedHistoryRef: ApplicationState['playbackHistory'] | null = null
let cachedHistoryTrackUris: Set<string> = new Set()
const fallbackHistoryMetadata = new Map<string, FallbackHistoryMetadata>()

const extractFallbackHistoryMetadata = (
  trackUri: string,
  meta?: Record<string, string>
): FallbackHistoryMetadata | null => {
  const title = typeof meta?.title === 'string' ? meta.title.trim() : ''
  if (!title) {
    return null
  }
  const albumUri = isSafeSpotifyKey(meta?.album_uri) ? meta!.album_uri : `${trackUri}:album`
  const albumName = typeof meta?.album_title === 'string' ? meta.album_title.trim() : ''
  const artists: Artist[] = []
  if (meta) {
    const primaryName = typeof meta.artist_name === 'string' ? meta.artist_name.trim() : ''
    const primaryUri = isSafeSpotifyKey(meta.artist_uri) ? meta.artist_uri : `${trackUri}:artist:0`
    if (primaryName) {
      artists.push({ uri: primaryUri, name: primaryName })
    }
    const indexed: Array<{ idx: number; uri: string; name: string }> = []
    for (const [key, value] of Object.entries(meta)) {
      const match = /^artist_name:(\d+)$/.exec(key)
      if (match && typeof value === 'string' && value.trim()) {
        const idx = Number(match[1])
        const rawUri = meta[`artist_uri:${match[1]}`]
        const uri = isSafeSpotifyKey(rawUri) ? rawUri : `${trackUri}:artist:${idx}`
        indexed.push({ idx, uri, name: value.trim() })
      }
    }
    indexed.sort((a, b) => a.idx - b.idx)
    for (const item of indexed) {
      artists.push({ uri: item.uri, name: item.name })
    }
  }
  return {
    track: {
      uri: trackUri,
      name: title,
      albumUri,
      artistUris: artists.map((artist) => artist.uri).filter((uri): uri is string => Boolean(uri))
    },
    album: {
      uri: albumUri,
      name: albumName
    },
    artists
  }
}

const sanitizeCsvCell = (value: string): string =>
  CSV_FORMULA_PREFIX_RE.test(value) ? `'${value}` : value

const ownGet = <T>(record: Record<string, T>, key: string | undefined): T | undefined =>
  key && Object.hasOwn(record, key) ? record[key] : undefined

const buildScopedHistoryPayload = (slice: {
  trackMap: ApplicationState['trackMap']
  albumMap: ApplicationState['albumMap']
  artistMap: ApplicationState['artistMap']
  history: ApplicationState['playbackHistory']
  latestPlaybackId?: string
}): HistoryJson => {
  const trackMap: Record<string, Track> = Object.create(null)
  const albumMap: Record<string, Album> = Object.create(null)
  const artistMap: Record<string, Artist> = Object.create(null)

  const includeTrackDeps = (t: Track) => {
    const album = ownGet(slice.albumMap, t.albumUri)
    if (album) {
      albumMap[t.albumUri] = album
    }
    for (const artistUri of t.artistUris) {
      const artist = ownGet(slice.artistMap, artistUri)
      if (artist) {
        artistMap[artistUri] = artist
      }
    }
  }

  for (const entry of slice.history) {
    const rawDirectTrack = ownGet(slice.trackMap, entry.trackUri)
    const track = rawDirectTrack && !isSyntheticTrack(rawDirectTrack) ? rawDirectTrack : undefined
    if (track) {
      fallbackHistoryMetadata.delete(entry.trackUri)
      trackMap[entry.trackUri] = track
      includeTrackDeps(track)
      if (track.uri !== entry.trackUri && !Object.hasOwn(trackMap, track.uri)) {
        const directOwn = ownGet(slice.trackMap, track.uri)
        const preferredDirect = directOwn && !isSyntheticTrack(directOwn) ? directOwn : track
        trackMap[track.uri] = preferredDirect
        if (preferredDirect !== track) {
          includeTrackDeps(preferredDirect)
        }
      }
      if (track.linkedFromUri && track.linkedFromUri !== track.uri) {
        const rawLinked = ownGet(slice.trackMap, track.linkedFromUri)
        if (
          rawLinked &&
          rawLinked.uri !== track.uri &&
          !isSyntheticTrack(rawLinked) &&
          !Object.hasOwn(trackMap, track.linkedFromUri)
        ) {
          trackMap[track.linkedFromUri] = rawLinked
          includeTrackDeps(rawLinked)
        }
      }
      for (const linkedUri of [
        ...getRequestedTrackUris(entry.trackUri),
        ...getPlayingTrackUris(entry.trackUri)
      ]) {
        if (Object.hasOwn(trackMap, linkedUri)) continue
        const rawCounterpart = ownGet(slice.trackMap, linkedUri)
        if (
          rawCounterpart &&
          rawCounterpart.uri !== track.uri &&
          !isSyntheticTrack(rawCounterpart)
        ) {
          trackMap[linkedUri] = rawCounterpart
          includeTrackDeps(rawCounterpart)
        }
      }
      continue
    }
    // If history recorded a fast-skipped relinked `playingUri` before its V2 metadata landed
    // (or only has a persisted synthetic fallback record), upgrade via any real cached linked
    // counterpart (preferring the most recently observed link) so TXT/CSV/JSON stay rich.
    let resolvedLinkedFallback = false
    for (const linkedUri of [
      ...getRequestedTrackUris(entry.trackUri),
      ...getPlayingTrackUris(entry.trackUri)
    ]) {
      const rawCounterpart = ownGet(slice.trackMap, linkedUri)
      if (rawCounterpart && !isSyntheticTrack(rawCounterpart)) {
        fallbackHistoryMetadata.delete(entry.trackUri)
        trackMap[entry.trackUri] = rawCounterpart
        if (!Object.hasOwn(trackMap, linkedUri)) {
          trackMap[linkedUri] = rawCounterpart
        }
        includeTrackDeps(rawCounterpart)
        resolvedLinkedFallback = true
        break
      }
    }
    if (resolvedLinkedFallback) {
      continue
    }
    if (rawDirectTrack) {
      fallbackHistoryMetadata.delete(entry.trackUri)
      trackMap[entry.trackUri] = rawDirectTrack
      includeTrackDeps(rawDirectTrack)
      continue
    }
    const fallback = fallbackHistoryMetadata.get(entry.trackUri)
    if (fallback) {
      trackMap[entry.trackUri] = fallback.track
      const existingAlbum = ownGet(albumMap, fallback.album.uri)
      if (!existingAlbum || (!existingAlbum.name && fallback.album.name)) {
        albumMap[fallback.album.uri] = fallback.album
      }
      for (const artist of fallback.artists) {
        if (artist.uri) {
          const existingArtist = ownGet(artistMap, artist.uri)
          if (!existingArtist || (!existingArtist.name && artist.name)) {
            artistMap[artist.uri] = artist
          }
        }
      }
    }
  }

  pruneFallbackHistoryMetadata(slice.history)

  return {
    trackMap,
    albumMap,
    artistMap,
    history: slice.history,
    latestPlaybackId: slice.latestPlaybackId
  }
}

const cancelPendingHistoryWrite = () => {
  if (pendingHistoryTimer !== null) {
    clearTimeout(pendingHistoryTimer)
    pendingHistoryTimer = null
  }
}

const writeHistoryFiles = async (slice: HistorySlice, generation: number) => {
  const writeSeq = ++historyWriteSeq
  try {
    const scoped = buildScopedHistoryPayload(slice)
    const serializedJson = JSON.stringify(scoped, null, 2)
    if (serializedJson === lastWrittenHistoryJson) {
      return
    }

    const jsonWrite = atomicWriteFile(historyJsonOutput, serializedJson)

    const textOutput = scoped.history
      .map((entry) => {
        const track = ownGet(scoped.trackMap, entry.trackUri)
        const artists = track?.artistUris.map((uri) => ownGet(scoped.artistMap, uri))
        if (track && artists) {
          return formatName(track, artists)
        }
        return undefined
      })
      .filter((str): str is string => Boolean(str))
      .join(EOL)
    const txtWrite = atomicWriteFile(historyTxtOutput, textOutput, 'utf-8')

    const csvWrite = (async (): Promise<boolean> => {
      try {
        const csvRows = scoped.history
          .map((entry) => {
            const track = ownGet(scoped.trackMap, entry.trackUri)
            const album = track && ownGet(scoped.albumMap, track.albumUri)
            const artists = track?.artistUris.map((uri) => ownGet(scoped.artistMap, uri))

            if (track && artists) {
              return [
                sanitizeCsvCell(track.name),
                sanitizeCsvCell(formatArtists(artists)),
                sanitizeCsvCell(album?.name ?? ''),
                dayjs(entry.timestamp).format('YYYY-MM-DD HH:mm:ss')
              ]
            }

            return undefined
          })
          .filter((row): row is string[] => Boolean(row))
        const csvOutput = await writeToString(csvRows, {
          headers: ['Track', 'Artists', 'Album', 'Time']
        })
        // Guard against clearHistory() or a newer write completing while writeToString awaited.
        if (generation !== historyGeneration || writeSeq !== historyWriteSeq) {
          return true
        }
        return await atomicWriteFile(historyCsvOutput, csvOutput, 'utf-8')
      } catch (error) {
        logger.error('history', 'Failed to write CSV history file', error)
        return false
      }
    })()

    const results = await Promise.all([jsonWrite, txtWrite, csvWrite])
    if (generation === historyGeneration && writeSeq === historyWriteSeq) {
      if (results.every(Boolean)) {
        lastWrittenHistoryJson = serializedJson
      } else {
        lastWrittenHistoryJson = undefined
      }
    }
    if (
      generation === historyGeneration &&
      writeSeq === historyWriteSeq &&
      results.some((ok) => ok) &&
      applicationStore.getState().userSettings.enableHistory &&
      !applicationStore.getState().hasHistoryFiles
    ) {
      applicationStore.setState({ hasHistoryFiles: true })
    }
  } catch (error) {
    if (generation === historyGeneration && writeSeq === historyWriteSeq) {
      lastWrittenHistoryJson = undefined
    }
    logger.error('history', 'Failed to write history files', error)
  }
}

const getHistorySlice = (state: ApplicationState) => ({
  enableHistory: state.userSettings?.enableHistory,
  trackMap: state.trackMap,
  albumMap: state.albumMap,
  artistMap: state.artistMap,
  history: state.playbackHistory,
  latestPlaybackId: state.latestStoredPlaybackId
})

const startHistoryWrite = (
  slice: HistorySlice,
  generation: number,
  options?: { useLatestSlice?: boolean }
): Promise<void> => {
  const previous = activeHistoryWrite
  const promise = (async () => {
    if (previous) {
      await previous.catch(() => {})
    }
    if (generation !== historyGeneration) {
      return
    }
    const latestState = applicationStore.getState()
    if (options?.useLatestSlice && !latestState.userSettings?.enableHistory) {
      return
    }
    const targetSlice = options?.useLatestSlice ? getHistorySlice(latestState) : slice
    await writeHistoryFiles(targetSlice, generation)
  })().finally(() => {
    if (activeHistoryWrite === promise) {
      activeHistoryWrite = null
    }
  })
  activeHistoryWrite = promise
  return promise
}

const scheduleHistoryWrite = () => {
  if (isClearingHistory) {
    return
  }
  cancelPendingHistoryWrite()
  const gen = historyGeneration
  pendingHistoryTimer = setTimeout(() => {
    pendingHistoryTimer = null
    const state = applicationStore.getState()
    if (gen !== historyGeneration || !state.userSettings?.enableHistory) {
      return
    }
    void startHistoryWrite(getHistorySlice(state), gen, { useLatestSlice: true })
  }, HISTORY_WRITE_DEBOUNCE_MS)
  pendingHistoryTimer.unref?.()
}

export const flushPendingHistoryWrite = async (): Promise<void> => {
  while (pendingHistoryTimer !== null || activeHistoryWrite !== null) {
    if (pendingHistoryTimer !== null) {
      const gen = historyGeneration
      cancelPendingHistoryWrite()
      const state = applicationStore.getState()
      if (gen === historyGeneration && state.userSettings?.enableHistory) {
        await startHistoryWrite(getHistorySlice(state), gen, { useLatestSlice: true })
      }
    } else if (activeHistoryWrite !== null) {
      await activeHistoryWrite
    }
  }
}

export const initializeHistoryFiles = () => {
  const state = applicationStore.getState()
  // Do not overwrite intact .txt/.csv files with empty history when JSON failed to parse at startup.
  if (state.userSettings?.enableHistory && !wasHistoryCorruptOnLoad()) {
    void startHistoryWrite(getHistorySlice(state), historyGeneration)
  }
}

export const clearHistory = async () => {
  historyGeneration += 1
  historyWriteSeq += 1
  cancelPendingHistoryWrite()
  lastWrittenHistoryJson = undefined
  fallbackHistoryMetadata.clear()
  cachedHistoryRef = null
  cachedHistoryTrackUris = new Set()

  // Keep latestStoredPlaybackId synced to the currently-playing track's playbackId
  // so clearing history mid-song does not immediately re-record the current song.
  const currentPlaybackId = applicationStore.getState().currentPlaybackId
  resetPreviousTracker()
  isClearingHistory = true
  try {
    applicationStore.setState({
      playbackHistory: [],
      previous: [],
      latestStoredPlaybackId: currentPlaybackId
    })
  } finally {
    isClearingHistory = false
  }
  cancelPendingHistoryWrite()

  if (!applicationStore.getState().userSettings.enableHistory) {
    await Promise.allSettled([
      atomicDeleteFile(historyJsonOutput),
      atomicDeleteFile(historyTxtOutput),
      atomicDeleteFile(historyCsvOutput)
    ])
    applicationStore.setState({ hasHistoryFiles: detectHasHistoryFiles() })
  } else {
    const state = applicationStore.getState()
    await startHistoryWrite(getHistorySlice(state), historyGeneration)
  }
}

const getUniqueHistoryTrackUris = (history: ApplicationState['playbackHistory']): Set<string> => {
  if (history === cachedHistoryRef) {
    return cachedHistoryTrackUris
  }
  const next = new Set<string>()
  for (const entry of history) {
    next.add(entry.trackUri)
  }
  cachedHistoryRef = history
  cachedHistoryTrackUris = next
  return next
}

const pruneFallbackHistoryMetadata = (
  history: ApplicationState['playbackHistory'],
  trackMap?: ApplicationState['trackMap']
) => {
  if (fallbackHistoryMetadata.size === 0) {
    return
  }
  const activeUris = getUniqueHistoryTrackUris(history)
  for (const trackUri of fallbackHistoryMetadata.keys()) {
    const resolved = trackMap ? ownGet(trackMap, trackUri) : undefined
    if (!activeUris.has(trackUri) || (resolved && !isSyntheticTrack(resolved))) {
      fallbackHistoryMetadata.delete(trackUri)
    }
  }
}

const didTrackMetadataChange = (
  trackUri: string,
  slice: ReturnType<typeof getHistorySlice>,
  prevSlice: ReturnType<typeof getHistorySlice>
): boolean => {
  const currTrack = ownGet(slice.trackMap, trackUri)
  const prevTrack = ownGet(prevSlice.trackMap, trackUri)
  if (currTrack !== prevTrack) {
    return true
  }
  if (currTrack) {
    if (
      ownGet(slice.albumMap, currTrack.albumUri) !== ownGet(prevSlice.albumMap, currTrack.albumUri)
    ) {
      return true
    }
    for (const artistUri of currTrack.artistUris) {
      if (ownGet(slice.artistMap, artistUri) !== ownGet(prevSlice.artistMap, artistUri)) {
        return true
      }
    }
  }
  return false
}

const didReferencedHistoryMetadataChange = (
  slice: ReturnType<typeof getHistorySlice>,
  prevSlice: ReturnType<typeof getHistorySlice>
): boolean => {
  if (
    slice.trackMap === prevSlice.trackMap &&
    slice.albumMap === prevSlice.albumMap &&
    slice.artistMap === prevSlice.artistMap
  ) {
    return false
  }
  const uniqueTrackUris = getUniqueHistoryTrackUris(slice.history)
  for (const trackUri of uniqueTrackUris) {
    if (didTrackMetadataChange(trackUri, slice, prevSlice)) {
      return true
    }
    const currTrack = ownGet(slice.trackMap, trackUri)
    if (
      currTrack?.linkedFromUri &&
      currTrack.linkedFromUri !== trackUri &&
      didTrackMetadataChange(currTrack.linkedFromUri, slice, prevSlice)
    ) {
      return true
    }
    for (const linkedUri of getLinkedTrackUris(trackUri)) {
      if (didTrackMetadataChange(linkedUri, slice, prevSlice)) {
        return true
      }
    }
  }
  return false
}

// Save History Files (debounced so playlist browsing / rapid fetches do not hammer disk)
applicationStore.subscribe(
  (state) => getHistorySlice(state),
  (slice, prevSlice) => {
    if (slice.history !== prevSlice.history) {
      pruneFallbackHistoryMetadata(slice.history, slice.trackMap)
    }
    if (slice.enableHistory) {
      if (
        prevSlice.enableHistory &&
        slice.history === prevSlice.history &&
        slice.latestPlaybackId === prevSlice.latestPlaybackId &&
        !didReferencedHistoryMetadataChange(slice, prevSlice)
      ) {
        return
      }
      scheduleHistoryWrite()
    } else {
      cancelPendingHistoryWrite()
    }
  },
  { equalityFn: shallow }
)

// Add History Entry
applicationStore.subscribe(
  (state) => ({
    enableHistory: state.userSettings.enableHistory,
    latestStoredPlaybackId: state.latestStoredPlaybackId,
    currentPlaybackId: state.currentPlaybackId,
    currentTrackUri: state.currentTrackUri,
    currentTrackProvider: state.currentTrackProvider,
    currentTrackMetadata: state.currentTrackMetadata,
    rawIsTransitionPreview: state.rawIsTransitionPreview
  }),
  (slice) => {
    if (
      slice.currentTrackUri &&
      slice.currentTrackUri.startsWith('spotify:track:') &&
      !isAdItem(slice.currentTrackUri, slice.currentTrackMetadata, slice.currentTrackProvider) &&
      slice.enableHistory &&
      !slice.rawIsTransitionPreview &&
      slice.currentPlaybackId &&
      slice.currentPlaybackId !== slice.latestStoredPlaybackId
    ) {
      // Record the direct playing URI so history aligns with Spotify's Now Playing release
      // (while `buildScopedHistoryPayload` falls back via linked aliases on instant skips).
      const state = applicationStore.getState()
      const trackUri = slice.currentTrackUri
      if (!Object.hasOwn(state.trackMap, trackUri)) {
        const fallback = extractFallbackHistoryMetadata(trackUri, slice.currentTrackMetadata)
        if (fallback) {
          fallbackHistoryMetadata.set(trackUri, fallback)
        }
      }
      applicationStore.setState(
        produce<ApplicationState>((draft) => {
          draft.latestStoredPlaybackId = slice.currentPlaybackId
          draft.playbackHistory.push({
            trackUri,
            timestamp: Date.now()
          })
          if (draft.playbackHistory.length > MAX_HISTORY_ENTRIES) {
            draft.playbackHistory.splice(0, draft.playbackHistory.length - MAX_HISTORY_ENTRIES)
          }
        })
      )
    }
  },
  { equalityFn: shallow }
)
