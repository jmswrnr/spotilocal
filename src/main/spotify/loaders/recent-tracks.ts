import fs from 'node:fs'
import { Artist, Images, SpotilocalAlbum, SpotilocalHistoryItem } from '@shared/types/state'
import { recentTracksCachePath } from '../../constants'
import { atomicDeleteFile, atomicWriteFile } from '../file-exports/atomic-write'
import { isSafeHttpsUrl, isSafeSpotifyKey, spotifyImageToUrl } from '../image-url'

export const PREVIOUS_LIMIT = 20
const SAVE_DEBOUNCE_MS = 500

type RecentTracksFile = {
  version: 2
  items: SpotilocalHistoryItem[]
}

let pendingTimer: ReturnType<typeof setTimeout> | null = null
let pendingSnapshot: SpotilocalHistoryItem[] | null = null

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const sanitizeImages = (raw: unknown): Images | null => {
  if (!isPlainRecord(raw)) {
    return null
  }
  const small = typeof raw.small === 'string' ? spotifyImageToUrl(raw.small) : null
  const medium = typeof raw.medium === 'string' ? spotifyImageToUrl(raw.medium) : null
  const large = typeof raw.large === 'string' ? spotifyImageToUrl(raw.large) : null
  if (!small && !medium && !large) {
    return null
  }
  return {
    small: small || medium || large,
    medium: medium || large || small,
    large: large || medium || small
  }
}

const sanitizeAlbum = (raw: unknown): SpotilocalAlbum | null => {
  if (!isPlainRecord(raw) || typeof raw.name !== 'string') {
    return null
  }
  const uri = typeof raw.uri === 'string' && isSafeSpotifyKey(raw.uri) ? raw.uri : null
  return {
    uri,
    name: raw.name,
    images: sanitizeImages(raw.images)
  }
}

const sanitizeArtists = (raw: unknown): Artist[] => {
  if (!Array.isArray(raw)) {
    return []
  }
  const result: Artist[] = []
  for (const entry of raw) {
    if (!isPlainRecord(entry) || typeof entry.name !== 'string' || entry.name.length === 0) {
      continue
    }
    const uri = typeof entry.uri === 'string' && isSafeSpotifyKey(entry.uri) ? entry.uri : null
    result.push({ uri, name: entry.name })
  }
  return result
}

const sanitizeRecentTrackItem = (raw: unknown): SpotilocalHistoryItem | null => {
  if (!isPlainRecord(raw)) {
    return null
  }
  const type = raw.type
  if (type !== 'track' && type !== 'episode' && type !== 'chapter' && type !== 'unknown') {
    return null
  }
  if (
    !isSafeSpotifyKey(raw.uri) ||
    typeof raw.name !== 'string' ||
    raw.name.length === 0 ||
    typeof raw.isLocal !== 'boolean' ||
    !Array.isArray(raw.artists)
  ) {
    return null
  }
  const canvas = isSafeHttpsUrl(raw.canvas) ? raw.canvas : null
  return {
    type,
    uri: raw.uri,
    name: raw.name,
    isLocal: raw.isLocal,
    isExplicit: typeof raw.isExplicit === 'boolean' ? raw.isExplicit : null,
    canvas,
    images: sanitizeImages(raw.images),
    album: sanitizeAlbum(raw.album),
    artists: sanitizeArtists(raw.artists)
  }
}

export const loadRecentTracks = (): SpotilocalHistoryItem[] => {
  try {
    const raw = fs.readFileSync(recentTracksCachePath, 'utf-8')
    const parsed = JSON.parse(raw) as Partial<RecentTracksFile>
    if (parsed?.version !== 2 || !Array.isArray(parsed.items)) {
      return []
    }
    const items: SpotilocalHistoryItem[] = []
    for (const candidate of parsed.items) {
      const sanitized = sanitizeRecentTrackItem(candidate)
      if (sanitized) {
        items.push(sanitized)
        if (items.length >= PREVIOUS_LIMIT) {
          break
        }
      }
    }
    return items
  } catch {
    return []
  }
}

export const cancelPendingRecentTracksSave = () => {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer)
    pendingTimer = null
  }
  pendingSnapshot = null
}

const writeRecentTracksSnapshot = async (snapshot: SpotilocalHistoryItem[]) => {
  const payload: RecentTracksFile = {
    version: 2,
    items: snapshot
  }
  await atomicWriteFile(recentTracksCachePath, JSON.stringify(payload, null, 2), 'utf-8')
}

export const flushPendingRecentTracksSave = async (): Promise<void> => {
  if (pendingTimer === null || pendingSnapshot === null) {
    return
  }
  const snapshot = pendingSnapshot
  cancelPendingRecentTracksSave()
  await writeRecentTracksSnapshot(snapshot)
}

export const scheduleSaveRecentTracks = (items: SpotilocalHistoryItem[]) => {
  cancelPendingRecentTracksSave()
  pendingSnapshot = items.slice(0, PREVIOUS_LIMIT)
  pendingTimer = setTimeout(() => {
    const snapshot = pendingSnapshot
    pendingTimer = null
    pendingSnapshot = null
    if (snapshot) {
      void writeRecentTracksSnapshot(snapshot)
    }
  }, SAVE_DEBOUNCE_MS)
  pendingTimer.unref?.()
}

export const clearRecentTracksFile = async () => {
  cancelPendingRecentTracksSave()
  await atomicDeleteFile(recentTracksCachePath)
}
