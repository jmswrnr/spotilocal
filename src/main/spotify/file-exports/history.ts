import { applicationStore, detectHasHistoryFiles } from '../../state'
import { shallow } from 'zustand/shallow'
import { Album, ApplicationState, Artist, Track } from '@shared/types/state'
import { produce } from 'immer'
import { writeToString } from '@fast-csv/format'
import { historyCsvOutput, historyJsonOutput, historyTxtOutput } from '../../constants'
import { HistoryJson, wasHistoryCorruptOnLoad } from '../loaders/history'
import dayjs from 'dayjs'
import { EOL } from 'node:os'
import { formatArtists, formatName } from '@shared/utils'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'
import { logger } from '../../logger'
import { clearRecentTracksFile } from '../loaders/recent-tracks'
import { isAdItem, resetPreviousTracker } from '../resolver'

const HISTORY_WRITE_DEBOUNCE_MS = 250
const MAX_HISTORY_ENTRIES = 50_000
const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r\n]/

let pendingHistoryTimer: ReturnType<typeof setTimeout> | null = null
let lastWrittenHistoryJson: string | undefined
let historyGeneration = 0
let historyWriteSeq = 0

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

  for (const entry of slice.history) {
    const track = ownGet(slice.trackMap, entry.trackUri)
    if (!track) {
      continue
    }
    trackMap[entry.trackUri] = track
    if (track.uri !== entry.trackUri) {
      trackMap[track.uri] = track
    }
    const album = ownGet(slice.albumMap, track.albumUri)
    if (album) {
      albumMap[track.albumUri] = album
    }
    for (const artistUri of track.artistUris) {
      const artist = ownGet(slice.artistMap, artistUri)
      if (artist) {
        artistMap[artistUri] = artist
      }
    }
  }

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

const writeHistoryFiles = async (
  slice: {
    trackMap: ApplicationState['trackMap']
    albumMap: ApplicationState['albumMap']
    artistMap: ApplicationState['artistMap']
    history: ApplicationState['playbackHistory']
    latestPlaybackId?: string
  },
  generation: number
) => {
  const writeSeq = ++historyWriteSeq
  try {
    const scoped = buildScopedHistoryPayload(slice)
    const serializedJson = JSON.stringify(scoped, null, 2)
    if (serializedJson === lastWrittenHistoryJson) {
      return
    }
    lastWrittenHistoryJson = serializedJson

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

            if (track && album && artists) {
              return [
                sanitizeCsvCell(track.name),
                sanitizeCsvCell(formatArtists(artists)),
                sanitizeCsvCell(album.name),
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
    if (
      results.some((ok) => !ok) &&
      generation === historyGeneration &&
      lastWrittenHistoryJson === serializedJson
    ) {
      lastWrittenHistoryJson = undefined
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
    if (generation === historyGeneration) {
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

const scheduleHistoryWrite = () => {
  cancelPendingHistoryWrite()
  const gen = historyGeneration
  pendingHistoryTimer = setTimeout(() => {
    pendingHistoryTimer = null
    const state = applicationStore.getState()
    if (gen !== historyGeneration || !state.userSettings?.enableHistory) {
      return
    }
    void writeHistoryFiles(getHistorySlice(state), gen)
  }, HISTORY_WRITE_DEBOUNCE_MS)
  pendingHistoryTimer.unref?.()
}

export const flushPendingHistoryWrite = async (): Promise<void> => {
  if (pendingHistoryTimer === null) {
    return
  }
  const gen = historyGeneration
  cancelPendingHistoryWrite()
  const state = applicationStore.getState()
  if (gen !== historyGeneration || !state.userSettings?.enableHistory) {
    return
  }
  await writeHistoryFiles(getHistorySlice(state), gen)
}

export const initializeHistoryFiles = () => {
  const state = applicationStore.getState()
  // Do not overwrite intact .txt/.csv files with empty history when JSON failed to parse at startup.
  if (state.userSettings?.enableHistory && !wasHistoryCorruptOnLoad()) {
    void writeHistoryFiles(getHistorySlice(state), historyGeneration)
  }
}

export const clearHistory = async () => {
  historyGeneration += 1
  historyWriteSeq += 1
  cancelPendingHistoryWrite()
  lastWrittenHistoryJson = undefined

  // Keep latestStoredPlaybackId synced to the currently-playing track's playbackId
  // so clearing history mid-song does not immediately re-record the current song.
  const currentPlaybackId = applicationStore.getState().currentPlaybackId
  resetPreviousTracker()
  applicationStore.setState({
    playbackHistory: [],
    previous: [],
    latestStoredPlaybackId: currentPlaybackId
  })

  await clearRecentTracksFile()

  if (!applicationStore.getState().userSettings.enableHistory) {
    await Promise.allSettled([
      atomicDeleteFile(historyJsonOutput),
      atomicDeleteFile(historyTxtOutput),
      atomicDeleteFile(historyCsvOutput)
    ])
    applicationStore.setState({ hasHistoryFiles: detectHasHistoryFiles() })
  } else {
    const state = applicationStore.getState()
    await writeHistoryFiles(getHistorySlice(state), historyGeneration)
  }
}

const didReferencedHistoryMetadataChange = (
  slice: ReturnType<typeof getHistorySlice>,
  prevSlice: ReturnType<typeof getHistorySlice>
): boolean => {
  for (const entry of slice.history) {
    const currTrack = ownGet(slice.trackMap, entry.trackUri)
    const prevTrack = ownGet(prevSlice.trackMap, entry.trackUri)
    if (currTrack !== prevTrack) {
      return true
    }
    if (currTrack) {
      if (
        ownGet(slice.albumMap, currTrack.albumUri) !==
        ownGet(prevSlice.albumMap, currTrack.albumUri)
      ) {
        return true
      }
      for (const artistUri of currTrack.artistUris) {
        if (ownGet(slice.artistMap, artistUri) !== ownGet(prevSlice.artistMap, artistUri)) {
          return true
        }
      }
    }
  }
  return false
}

// Save History Files (debounced so playlist browsing / rapid fetches do not hammer disk)
applicationStore.subscribe(
  (state) => getHistorySlice(state),
  (slice, prevSlice) => {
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
    isTransitionPreview: state.isTransitionPreview
  }),
  (slice) => {
    if (
      slice.currentTrackUri &&
      slice.currentTrackUri.startsWith('spotify:track:') &&
      !isAdItem(slice.currentTrackUri, slice.currentTrackMetadata, slice.currentTrackProvider) &&
      slice.enableHistory &&
      !slice.isTransitionPreview &&
      slice.currentPlaybackId &&
      slice.currentPlaybackId !== slice.latestStoredPlaybackId
    ) {
      // Prefer canonical requested_uri when the playing track is relinked in trackMap.
      const state = applicationStore.getState()
      const requestedUri = slice.currentTrackMetadata?.requested_uri
      const trackUri =
        !Object.hasOwn(state.trackMap, slice.currentTrackUri) &&
        requestedUri &&
        Object.hasOwn(state.trackMap, requestedUri)
          ? requestedUri
          : slice.currentTrackUri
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
