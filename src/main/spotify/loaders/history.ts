import fs from 'node:fs'
import path from 'node:path'
import { historyCsvOutput, historyJsonOutput, historyTxtOutput } from '../../constants'
import { Album, ApplicationState, Artist, Track } from '@shared/types/state'
import { isSafeSpotifyKey, isSyntheticTrack } from '../image-url'
import { logger } from '../../logger'

export const MAX_HISTORY_ENTRIES = 50_000
const MAX_HISTORY_FILE_BYTES = 100 * 1024 * 1024 // 100 MB
const MAX_CORRUPT_BACKUPS = 3

let historyCorruptOnLoad = false
let backupSeq = 0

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
  if (result.length > MAX_HISTORY_ENTRIES) {
    return result.slice(result.length - MAX_HISTORY_ENTRIES)
  }
  return result
}

const parseBackupSortKey = (name: string, prefix: string): [number, number] | null => {
  if (!name.startsWith(prefix) || !name.endsWith('.bak')) {
    return null
  }
  const body = name.slice(prefix.length, -'.bak'.length)
  const dashIdx = body.indexOf('-')
  if (dashIdx === -1) {
    const ts = Number(body)
    return Number.isFinite(ts) ? [ts, 0] : null
  }
  const ts = Number(body.slice(0, dashIdx))
  const seq = Number(body.slice(dashIdx + 1))
  return Number.isFinite(ts) && Number.isFinite(seq) ? [ts, seq] : null
}

const compareBackupNames =
  (prefix: string) =>
  (a: string, b: string): number => {
    const ka = parseBackupSortKey(a, prefix)
    const kb = parseBackupSortKey(b, prefix)
    if (ka && kb) {
      return ka[0] !== kb[0] ? ka[0] - kb[0] : ka[1] - kb[1]
    }
    return a < b ? -1 : a > b ? 1 : 0
  }

const resolveUniqueBackupPath = (filePath: string, marker: string, ts: number): string => {
  let backupPath = `${filePath}.${marker}.${ts}.bak`
  if (typeof fs.existsSync === 'function') {
    while (fs.existsSync(backupPath)) {
      backupPath = `${filePath}.${marker}.${ts}-${++backupSeq}.bak`
    }
  }
  return backupPath
}

const pruneOldBackups = (filePath: string, marker: string) => {
  try {
    if (typeof fs.readdirSync !== 'function' || typeof fs.unlinkSync !== 'function') {
      return
    }
    const dir = path.dirname(filePath)
    const prefix = `${path.basename(filePath)}.${marker}.`
    const backups = fs
      .readdirSync(dir)
      .filter(
        (name) => typeof name === 'string' && name.startsWith(prefix) && name.endsWith('.bak')
      )
      .sort(compareBackupNames(prefix))
    while (backups.length > MAX_CORRUPT_BACKUPS) {
      const oldest = backups.shift()
      if (oldest) {
        try {
          fs.unlinkSync(path.join(dir, oldest))
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  } catch {
    // Best-effort cleanup.
  }
}

const backupIntactHistoryExports = (ts: number) => {
  if (typeof fs.copyFileSync !== 'function') {
    return
  }
  for (const filePath of [historyTxtOutput, historyCsvOutput]) {
    try {
      const backupPath = resolveUniqueBackupPath(filePath, 'corrupt-recovery', ts)
      fs.copyFileSync(filePath, backupPath)
      pruneOldBackups(filePath, 'corrupt-recovery')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        logger.warn('history', `Failed to back up intact history export ${filePath}`, error)
      }
    }
  }
}

const backupCorruptHistoryFile = () => {
  const ts = Date.now()
  try {
    const backupPath = resolveUniqueBackupPath(historyJsonOutput, 'corrupt', ts)

    let moved = false
    if (typeof fs.renameSync === 'function') {
      try {
        fs.renameSync(historyJsonOutput, backupPath)
        moved = true
      } catch {
        // Fall back to copy + unlink below.
      }
    }
    if (!moved && typeof fs.copyFileSync === 'function') {
      fs.copyFileSync(historyJsonOutput, backupPath)
      if (typeof fs.unlinkSync === 'function') {
        try {
          fs.unlinkSync(historyJsonOutput)
        } catch {
          // Ignore unlink failure if copy succeeded.
        }
      }
    }
    pruneOldBackups(historyJsonOutput, 'corrupt')
  } catch (backupError) {
    logger.warn('history', 'Failed to back up corrupt Spotilocal_History.json', backupError)
  }
  // Preserve intact .txt/.csv exports immediately at quarantine time so a restart without
  // playing a new track cannot wipe them on the next launch when JSON is missing (ENOENT).
  backupIntactHistoryExports(ts)
}

const isStructurallyValidHistoryJson = (parsed: unknown): parsed is Partial<HistoryJson> => {
  if (!isPlainRecord(parsed)) {
    return false
  }
  if (!Array.isArray(parsed.history)) {
    return false
  }
  if ('trackMap' in parsed && !isPlainRecord(parsed.trackMap)) {
    return false
  }
  if ('albumMap' in parsed && !isPlainRecord(parsed.albumMap)) {
    return false
  }
  if ('artistMap' in parsed && !isPlainRecord(parsed.artistMap)) {
    return false
  }
  return true
}

export const loadHistoryJson = (): HistoryJson | null => {
  historyCorruptOnLoad = false
  let jsonString: string
  try {
    if (typeof fs.statSync === 'function') {
      const stat = fs.statSync(historyJsonOutput)
      if (stat && typeof stat.size === 'number' && stat.size > MAX_HISTORY_FILE_BYTES) {
        historyCorruptOnLoad = true
        logger.error(
          'history',
          `Spotilocal_History.json exceeds ${MAX_HISTORY_FILE_BYTES} bytes (${stat.size} bytes); backing up file`
        )
        backupCorruptHistoryFile()
        return null
      }
    }
    jsonString = fs.readFileSync(historyJsonOutput, 'utf-8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code
    if (code && code !== 'ENOENT') {
      logger.error('history', 'Failed to read Spotilocal_History.json', error)
    }
    return null
  }

  try {
    const parsed: unknown = JSON.parse(jsonString)
    if (!isStructurallyValidHistoryJson(parsed)) {
      historyCorruptOnLoad = true
      logger.error('history', 'Spotilocal_History.json has invalid structure; backing up file')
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
