import { produce } from 'immer'
import { applicationStore } from '../state'
import {
  Album,
  ApplicationState,
  ContextTrack,
  DEFAULT_PLAYBACK_RESTRICTIONS,
  EpisodeRecord,
  Images,
  SpotilocalAuthor,
  SpotilocalCanvasType,
  SpotilocalConnectDevice,
  SpotilocalContext,
  SpotilocalContextType,
  SpotilocalDevice,
  SpotilocalRepeatMode,
  SpotilocalShuffleMode,
  SpotifyPlayerRestrictions,
  Track
} from '@shared/types/state'
import { isSafeHttpsUrl, isSafeSpotifyKey, isSyntheticTrack, spotifyImageToUrl } from './image-url'
import { extendedMetadataCache } from './extended-metadata'
import { spotifySession } from './session'

type UnknownRecord = Record<string, unknown>

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

const isRecord = (value: unknown): value is UnknownRecord =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const sanitizeStringRecord = (raw: unknown): Record<string, string> | undefined => {
  if (!isRecord(raw)) {
    return undefined
  }
  const out: Record<string, string> = {}
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      continue
    }
    const value = raw[key]
    if (typeof value === 'string') {
      out[key] = value
    }
  }
  return out
}

export type TrackDataV1 = {
  uri: string
  name: string
  duration_ms?: number
  explicit?: boolean
  album?: {
    uri: string
    name: string
    images?: {
      width: number
      height: number
      url: string
    }[]
  }
  artists?: {
    uri: string
    name: string
  }[]
  linked_from?: {
    uri: string
  }
}

type TrackDataV2 = {
  __typename?: string
  uri: string
  name: string
  duration?: {
    totalMilliseconds?: number
  }
  contentRating?: {
    label?: string
  }
  albumOfTrack?: {
    uri: string
    name: string
    coverArt?: {
      sources?: {
        url: string
        width: number
        height: number
      }[]
    }
  }
  artists?: {
    items?: {
      uri: string
      profile?: {
        name: string
      }
    }[]
  }
}

export type CanvasData = {
  __typename?: 'Track'
  uri: string
  canvas: {
    fileId?: string
    type: string
    uri?: string
    url: string
  } | null
}

const SPOTIFY_DJ_PLAYLIST_URI = 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq'
const USER_COLLECTION_YOUR_EPISODES_RE = /^spotify:user:[^:\s]+:collection:your-episodes$/i
const USER_COLLECTION_LIKED_RE = /^spotify:user:[^:\s]+:collection(?::tracks)?$/i
const USER_COLLECTION_OTHER_RE = /^spotify:user:[^:\s]+:collection:/i
const USER_LOCAL_RE = /^spotify:user:[^:\s]+:local$/i
const USER_PLAYLIST_RE = /^spotify:user:[^:\s]+:playlist:[A-Za-z0-9]+$/i

const classifyContextType = (uri: string): SpotilocalContextType => {
  if (uri === SPOTIFY_DJ_PLAYLIST_URI || uri.startsWith('spotify:dj:')) {
    return 'dj'
  }
  if (uri === 'spotify:collection:your-episodes' || USER_COLLECTION_YOUR_EPISODES_RE.test(uri)) {
    return 'your_episodes'
  }
  if (uri === 'spotify:collection:tracks' || USER_COLLECTION_LIKED_RE.test(uri)) {
    return 'liked_songs'
  }
  if (
    uri === 'spotify:local-files' ||
    USER_LOCAL_RE.test(uri) ||
    uri.startsWith('spotify:local:')
  ) {
    return 'local_files'
  }
  if (uri.startsWith('spotify:playlist:') || USER_PLAYLIST_RE.test(uri)) {
    return 'playlist'
  }
  if (uri.startsWith('spotify:album:')) return 'album'
  if (uri.startsWith('spotify:artist:')) return 'artist'
  if (uri.startsWith('spotify:show:')) return 'show'
  if (uri.startsWith('spotify:audiobook:')) return 'audiobook'
  if (uri.startsWith('spotify:station:')) return 'station'
  if (uri.startsWith('spotify:search:')) return 'search'
  if (uri.startsWith('spotify:genre:') || uri.startsWith('spotify:section:')) return 'genre'
  if (uri.startsWith('spotify:collection:') || USER_COLLECTION_OTHER_RE.test(uri)) {
    return 'collection'
  }
  if (uri.startsWith('spotify:track:')) return 'track'
  if (uri.startsWith('spotify:episode:')) return 'episode'
  return 'unknown'
}

const isAutoplayMeta = (meta: UnknownRecord): boolean =>
  meta['autoplay.is_autoplay'] === 'true' || meta.autoplay === 'true' || meta.is_autoplay === 'true'

const parseContext = (
  player_state: UnknownRecord,
  trackRecord: UnknownRecord | undefined,
  prevContext: SpotilocalContext | null
): SpotilocalContext | null => {
  const uri = isSafeSpotifyKey(player_state.context_uri) ? player_state.context_uri : ''
  if (!uri) {
    return null
  }
  const meta = sanitizeStringRecord(player_state.context_metadata) ?? {}
  const name =
    (typeof meta.context_description === 'string' && meta.context_description) ||
    (typeof meta.title === 'string' && meta.title) ||
    null
  const trackProvider = typeof trackRecord?.provider === 'string' ? trackRecord.provider : undefined
  const isAutoplay = trackRecord
    ? trackProvider === 'autoplay' || isAutoplayMeta(meta)
    : prevContext?.uri === uri
      ? prevContext.isAutoplay
      : isAutoplayMeta(meta)
  return {
    type: classifyContextType(uri),
    uri,
    name,
    isAutoplay
  }
}

const contextEqual = (a: SpotilocalContext | null, b: SpotilocalContext | null): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return a.type === b.type && a.uri === b.uri && a.name === b.name && a.isAutoplay === b.isAutoplay
}

const parseShuffleMode = (
  options: UnknownRecord,
  contextMeta?: UnknownRecord
): SpotilocalShuffleMode => {
  if (!options.shuffling_context) {
    return 'off'
  }
  const modes = isRecord(options.modes) ? options.modes : undefined
  const enhancement =
    (typeof modes?.context_enhancement === 'string' && modes.context_enhancement) ||
    (typeof options.context_enhancement === 'string' && options.context_enhancement) ||
    (typeof contextMeta?.context_enhancement === 'string' && contextMeta.context_enhancement) ||
    ''
  if (enhancement.trim().toUpperCase() === 'RECOMMENDATION') {
    return 'smart'
  }
  return 'on'
}

const parseRepeatMode = (options: UnknownRecord): SpotilocalRepeatMode => {
  if (options.repeating_track) return 'track'
  if (options.repeating_context) return 'context'
  return 'off'
}

const EXPLICIT_CONTENT_RATING_LABELS = new Set([
  'EXPLICIT',
  'NINETEEN_PLUS',
  'EIGHTEEN_PLUS',
  'SPOTIFY_18_PLUS',
  'SPOTIFY_EIGHTEEN_PLUS'
])

export const parseV2ContentRatingExplicit = (label: unknown): boolean | undefined => {
  if (typeof label !== 'string') {
    return undefined
  }
  const normalized = label.trim().toUpperCase()
  if (EXPLICIT_CONTENT_RATING_LABELS.has(normalized)) {
    return true
  }
  if (normalized === 'NONE') {
    return false
  }
  return undefined
}

const convertTrackDataV2ToTrackDataV1 = (track: TrackDataV2): TrackDataV1 => {
  const sources = Array.isArray(track.albumOfTrack?.coverArt?.sources)
    ? track.albumOfTrack!.coverArt!.sources
    : []
  const artistItems = Array.isArray(track.artists?.items) ? track.artists!.items : []

  return {
    uri: track.uri,
    name: typeof track.name === 'string' ? track.name : '',
    duration_ms:
      typeof track.duration?.totalMilliseconds === 'number' &&
      Number.isFinite(track.duration.totalMilliseconds) &&
      track.duration.totalMilliseconds > 0
        ? Math.round(track.duration.totalMilliseconds)
        : undefined,
    explicit: parseV2ContentRatingExplicit(track.contentRating?.label),
    album: track.albumOfTrack?.uri
      ? {
          uri: track.albumOfTrack.uri,
          name: typeof track.albumOfTrack.name === 'string' ? track.albumOfTrack.name : '',
          images: sources
            .filter(
              (source) =>
                Boolean(source) &&
                typeof source.url === 'string' &&
                typeof source.width === 'number' &&
                Number.isFinite(source.width)
            )
            .map((source) => ({
              width: source.width,
              height: source.height,
              url: source.url
            }))
        }
      : undefined,
    artists: artistItems
      .filter((artist) => Boolean(artist?.uri && artist?.profile?.name))
      .map((artist) => ({
        uri: artist.uri,
        name: artist.profile!.name
      }))
  }
}

export const handleSpotifyTrackDataV2 = (tracks: TrackDataV2[] | undefined) => {
  if (!tracks || !Array.isArray(tracks)) {
    return
  }
  const trackDataV1 = tracks
    .filter((track): track is TrackDataV2 => isRecord(track) && isSafeSpotifyKey(track.uri))
    .map((track) => convertTrackDataV2ToTrackDataV1(track))
  handleSpotifyTrackDataV1(trackDataV1)
}

const trackEqual = (a: Track | undefined, b: Track): boolean =>
  Boolean(
    a &&
    a.uri === b.uri &&
    a.albumUri === b.albumUri &&
    a.name === b.name &&
    a.explicit === b.explicit &&
    a.linkedFromUri === b.linkedFromUri &&
    a.artistUris.length === b.artistUris.length &&
    a.artistUris.every((u, i) => u === b.artistUris[i])
  )

const imagesEqual = (a: Images | undefined, b: Images): boolean =>
  Boolean(a && a.small === b.small && a.medium === b.medium && a.large === b.large)

const MAX_TRACK_CACHE = 2_000
const MAX_ALBUM_CACHE = 2_000
const MAX_ARTIST_CACHE = 4_000
const MAX_EPISODE_CACHE = 1_000
const MAX_IMAGE_CACHE = 2_000
const MAX_CANVAS_CACHE = 1_000
const MAX_DURATION_CACHE = 4_000
const CACHE_PRUNE_HYSTERESIS = 250

// Bounded in-memory duration map for queue crossfade startsAtMs and item durationMs. Cleared on logout.
const trackDurationMap = new Map<string, number>()

let trackPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
let albumPruneAt = MAX_ALBUM_CACHE + CACHE_PRUNE_HYSTERESIS
let artistPruneAt = MAX_ARTIST_CACHE + CACHE_PRUNE_HYSTERESIS
let linkMapPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
let lastPrunedHistoryLen = 0

const syncHistoryPruneThresholds = (historyLen: number): void => {
  if (historyLen < lastPrunedHistoryLen) {
    trackPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
    albumPruneAt = MAX_ALBUM_CACHE + CACHE_PRUNE_HYSTERESIS
    artistPruneAt = MAX_ARTIST_CACHE + CACHE_PRUNE_HYSTERESIS
    linkMapPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
  }
  lastPrunedHistoryLen = historyLen
}

const resetPruneThresholds = (): void => {
  trackPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
  albumPruneAt = MAX_ALBUM_CACHE + CACHE_PRUNE_HYSTERESIS
  artistPruneAt = MAX_ARTIST_CACHE + CACHE_PRUNE_HYSTERESIS
  linkMapPruneAt = MAX_TRACK_CACHE + CACHE_PRUNE_HYSTERESIS
  lastPrunedHistoryLen = 0
}

const collectActivePlaybackPinRoots = (state: ApplicationState): Set<string> => {
  const roots = new Set<string>()
  if (state.currentTrackUri) roots.add(state.currentTrackUri)
  const reqUri = state.currentTrackMetadata?.requested_uri
  if (typeof reqUri === 'string' && reqUri.length > 0) {
    roots.add(reqUri)
  }
  if (state.current) {
    if (state.current.type !== 'ad') {
      roots.add(state.current.uri)
    } else if (state.current.uri) {
      roots.add(state.current.uri)
    }
  }
  if (state.queueNextTracks) {
    for (const item of state.queueNextTracks) {
      if (item?.uri) roots.add(item.uri)
      const nextReq = item?.metadata?.requested_uri
      if (typeof nextReq === 'string' && nextReq.length > 0) {
        roots.add(nextReq)
      }
    }
  }
  for (const item of state.previous) {
    roots.add(item.uri)
  }
  if (activeTransitionRawTrackUris) {
    if (activeTransitionRawTrackUris.fromExposedUri) {
      roots.add(activeTransitionRawTrackUris.fromExposedUri)
    }
    if (activeTransitionRawTrackUris.fromRawTrackUri) {
      roots.add(activeTransitionRawTrackUris.fromRawTrackUri)
    }
    if (activeTransitionRawTrackUris.toExposedUri) {
      roots.add(activeTransitionRawTrackUris.toExposedUri)
    }
    if (activeTransitionRawTrackUris.toRawTrackUri) {
      roots.add(activeTransitionRawTrackUris.toRawTrackUri)
    }
  }
  return roots
}

const collectActiveDurationPins = (
  state: ApplicationState = applicationStore.getState()
): Set<string> => {
  const roots = collectActivePlaybackPinRoots(state)
  const pinned = new Set<string>()
  const visit = (uri: string | undefined) => {
    if (!uri || pinned.has(uri)) return
    pinned.add(uri)
    const track = Object.hasOwn(state.trackMap, uri) ? state.trackMap[uri] : undefined
    if (track) {
      visit(track.uri)
      visit(track.linkedFromUri)
    }
    for (const linkedUri of getLinkedTrackUris(uri)) {
      visit(linkedUri)
    }
  }
  for (const uri of roots) {
    visit(uri)
  }
  return pinned
}

export const recordTrackDuration = (
  uri: string | undefined,
  durationMs: unknown,
  state: ApplicationState = applicationStore.getState()
): void => {
  if (!isSafeSpotifyKey(uri)) {
    return
  }
  const parsed =
    typeof durationMs === 'number'
      ? durationMs
      : typeof durationMs === 'string' && durationMs.trim() !== ''
        ? Number(durationMs)
        : Number.NaN
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return
  }
  const rounded = Math.round(parsed)
  if (trackDurationMap.get(uri) === rounded) {
    // Refresh insertion recency so active tracks are not left at the FIFO head for eviction.
    trackDurationMap.delete(uri)
    trackDurationMap.set(uri, rounded)
    return
  }
  trackDurationMap.delete(uri)
  trackDurationMap.set(uri, rounded)
  if (trackDurationMap.size > MAX_DURATION_CACHE + CACHE_PRUNE_HYSTERESIS) {
    const pinned = collectActiveDurationPins(state)
    let remaining = trackDurationMap.size
    for (const key of trackDurationMap.keys()) {
      if (remaining <= MAX_DURATION_CACHE) break
      if (pinned.has(key)) continue
      trackDurationMap.delete(key)
      remaining -= 1
    }
  }
}

export const getTrackDurationMs = (uri: string | undefined): number | null => {
  if (!uri) return null
  return trackDurationMap.get(uri) ?? null
}

// Tracks many-to-many (playingUri <-> requested_uri) relink pairs observed in `player_state`
// so V2 GraphQL track responses (which lack `linked_from`) still record `linkedFromUri` for
// history deduping and late Canvas / explicit enrichment even when multiple releases relink
// to the same playable URI.
const requestedUrisByPlayingUri = new Map<string, Set<string>>()
const playingUrisByRequestedUri = new Map<string, Set<string>>()
// Tracks keys explicitly aliased by V1 `linked_from` in the current session so later V2
// responses for the old URI do not clobber live V1 aliases, while history-hydrated or
// V2-inferred fallback aliases can still be upgraded by fresh V2 metadata with live artwork.
const explicitV1AliasUris = new Set<string>()

const collectActiveLinkPins = (
  state: ApplicationState = applicationStore.getState()
): Set<string> => {
  const pinned = collectActivePlaybackPinRoots(state)
  for (const entry of state.playbackHistory) {
    pinned.add(entry.trackUri)
  }
  return pinned
}

const pruneLinkMaps = (state: ApplicationState = applicationStore.getState()): void => {
  const historyLen = state.playbackHistory.length
  syncHistoryPruneThresholds(historyLen)
  if (requestedUrisByPlayingUri.size <= linkMapPruneAt) {
    return
  }
  const pinned = collectActiveLinkPins(state)
  let remaining = requestedUrisByPlayingUri.size
  for (const [playingUri, requestedSet] of requestedUrisByPlayingUri) {
    if (remaining <= MAX_TRACK_CACHE) {
      break
    }
    let isPinned = pinned.has(playingUri)
    if (!isPinned) {
      for (const reqUri of requestedSet) {
        if (pinned.has(reqUri)) {
          isPinned = true
          break
        }
      }
    }
    if (isPinned) {
      continue
    }
    requestedUrisByPlayingUri.delete(playingUri)
    for (const reqUri of requestedSet) {
      const playingSet = playingUrisByRequestedUri.get(reqUri)
      if (playingSet) {
        playingSet.delete(playingUri)
        if (playingSet.size === 0) {
          playingUrisByRequestedUri.delete(reqUri)
        }
      }
    }
    remaining -= 1
  }
  linkMapPruneAt =
    Math.max(MAX_TRACK_CACHE, requestedUrisByPlayingUri.size) + CACHE_PRUNE_HYSTERESIS
}

const recordTrackLinkAlias = (
  playingUri: string,
  requestedUri: string,
  options?: { state?: ApplicationState; skipPrune?: boolean }
): void => {
  if (
    !isSafeSpotifyKey(playingUri) ||
    !isSafeSpotifyKey(requestedUri) ||
    !playingUri.startsWith('spotify:track:') ||
    !requestedUri.startsWith('spotify:track:') ||
    playingUri === requestedUri
  ) {
    return
  }
  let requestedSet = requestedUrisByPlayingUri.get(playingUri)
  if (requestedSet) {
    // Refresh recency in insertion order so recently used links are not evicted first.
    requestedUrisByPlayingUri.delete(playingUri)
    requestedSet.delete(requestedUri)
    requestedSet.add(requestedUri)
  } else {
    requestedSet = new Set<string>([requestedUri])
  }
  requestedUrisByPlayingUri.set(playingUri, requestedSet)

  let playingSet = playingUrisByRequestedUri.get(requestedUri)
  if (playingSet) {
    playingUrisByRequestedUri.delete(requestedUri)
    playingSet.delete(playingUri)
    playingSet.add(playingUri)
  } else {
    playingSet = new Set<string>([playingUri])
  }
  playingUrisByRequestedUri.set(requestedUri, playingSet)
  if (!options?.skipPrune) {
    pruneLinkMaps(options?.state)
  }
}

const getMostRecentRequestedUri = (playingUri: string): string | undefined => {
  const requestedSet = requestedUrisByPlayingUri.get(playingUri)
  if (!requestedSet || requestedSet.size === 0) {
    return undefined
  }
  let latest: string | undefined
  for (const uri of requestedSet) {
    latest = uri
  }
  return latest
}

export const getLinkedTrackUris = (uri: string): string[] => {
  const linked = new Set<string>()
  const requestedSet = requestedUrisByPlayingUri.get(uri)
  if (requestedSet) {
    for (const reqUri of requestedSet) {
      linked.add(reqUri)
    }
  }
  const playingSet = playingUrisByRequestedUri.get(uri)
  if (playingSet) {
    for (const playingUri of playingSet) {
      linked.add(playingUri)
    }
  }
  return Array.from(linked)
}

/**
 * Directional lookup: given an exposed (`requested_uri`) track URI, returns the associated
 * playing track URIs (most-recently-observed first).
 */
export const getPlayingTrackUris = (exposedUri: string): string[] => {
  const playingSet = playingUrisByRequestedUri.get(exposedUri)
  if (!playingSet || playingSet.size === 0) {
    return []
  }
  return Array.from(playingSet).reverse()
}

/**
 * Directional lookup: given a playing track URI, returns the associated
 * `requested_uri` track URIs (most-recently-observed first).
 */
export const getRequestedTrackUris = (playingUri: string): string[] => {
  const requestedSet = requestedUrisByPlayingUri.get(playingUri)
  if (!requestedSet || requestedSet.size === 0) {
    return []
  }
  return Array.from(requestedSet).reverse()
}

/**
 * True when `trackMap[uri]` was populated from an explicit legacy V1 `linked_from` payload
 * (as opposed to a V2/history-inferred fallback alias).
 */
export const isExplicitV1AliasUri = (uri: string): boolean => explicitV1AliasUris.has(uri)

export type ActiveTransitionRawTrackUris = {
  fromExposedUri?: string
  fromRawTrackUri?: string
  toExposedUri?: string
  toRawTrackUri?: string
}

let activeTransitionRawTrackUris: ActiveTransitionRawTrackUris | null = null

export const setActiveTransitionRawTrackUris = (
  uris: ActiveTransitionRawTrackUris | null
): void => {
  activeTransitionRawTrackUris = uris
}

export const getActiveTransitionRawTrackUris = (): ActiveTransitionRawTrackUris | null =>
  activeTransitionRawTrackUris

export const clearTrackLinkAliases = (retainedTrackMap?: ApplicationState['trackMap']): void => {
  requestedUrisByPlayingUri.clear()
  playingUrisByRequestedUri.clear()
  explicitV1AliasUris.clear()
  trackDurationMap.clear()
  activeTransitionRawTrackUris = null
  resetPruneThresholds()
  if (retainedTrackMap) {
    const seenPairs = new Set<string>()
    for (const track of Object.values(retainedTrackMap)) {
      if (track && track.linkedFromUri && track.linkedFromUri !== track.uri) {
        const pairKey = `${track.uri}\0${track.linkedFromUri}`
        if (seenPairs.has(pairKey)) {
          continue
        }
        seenPairs.add(pairKey)
        recordTrackLinkAlias(track.uri, track.linkedFromUri, { skipPrune: true })
      }
    }
    pruneLinkMaps()
  }
}

clearTrackLinkAliases(applicationStore.getState().trackMap)

const pruneRecord = <T>(
  record: Record<string, T>,
  maxEntries: number,
  pinned: Set<string>,
  threshold = maxEntries + CACHE_PRUNE_HYSTERESIS
): number => {
  const keys = Object.keys(record)
  if (keys.length <= threshold) {
    return keys.length
  }
  let remaining = keys.length
  for (const key of keys) {
    if (remaining <= maxEntries) {
      break
    }
    if (pinned.has(key)) {
      continue
    }
    delete record[key]
    remaining -= 1
  }
  return remaining
}

type CachePruneScopes = {
  tracks?: boolean
  albums?: boolean
  artists?: boolean
  episodes?: boolean
  images?: boolean
  canvas?: boolean
}

const pruneMetadataCaches = (
  state: ApplicationState,
  scopes: CachePruneScopes = {
    tracks: true,
    albums: true,
    artists: true,
    episodes: true,
    images: true,
    canvas: true
  }
): void => {
  syncHistoryPruneThresholds(state.playbackHistory.length)

  const needsTrackPrune = Boolean(
    scopes.tracks && Object.keys(state.trackMap).length > trackPruneAt
  )
  const needsAlbumPrune = Boolean(
    scopes.albums && Object.keys(state.albumMap).length > albumPruneAt
  )
  const needsArtistPrune = Boolean(
    scopes.artists && Object.keys(state.artistMap).length > artistPruneAt
  )
  const needsEpisodePrune = Boolean(
    scopes.episodes &&
    Object.keys(state.episodeMap).length > MAX_EPISODE_CACHE + CACHE_PRUNE_HYSTERESIS
  )
  const needsImagePrune = Boolean(
    scopes.images &&
    Object.keys(state.imageUriUrlMap).length > MAX_IMAGE_CACHE + CACHE_PRUNE_HYSTERESIS
  )
  const needsCanvasPrune = Boolean(
    scopes.canvas && Object.keys(state.canvasMap).length > MAX_CANVAS_CACHE + CACHE_PRUNE_HYSTERESIS
  )

  if (
    !needsTrackPrune &&
    !needsAlbumPrune &&
    !needsArtistPrune &&
    !needsEpisodePrune &&
    !needsImagePrune &&
    !needsCanvasPrune
  ) {
    return
  }

  const pinnedPlaybackTracks = new Set<string>()
  const pinnedPlaybackImages = new Set<string>()
  const pinnedTracks = new Set<string>()
  const pinnedAlbums = new Set<string>()
  const pinnedArtists = new Set<string>()

  const visitedPlayback = new Set<string>()
  const pinPlaybackUri = (uri: string | undefined) => {
    if (!uri || visitedPlayback.has(uri)) return
    visitedPlayback.add(uri)
    pinnedPlaybackTracks.add(uri)
    pinnedPlaybackImages.add(uri)
    pinnedTracks.add(uri)
    const track = Object.hasOwn(state.trackMap, uri) ? state.trackMap[uri] : undefined
    if (track) {
      pinnedPlaybackTracks.add(track.uri)
      pinnedPlaybackImages.add(track.uri)
      pinnedTracks.add(track.uri)
      pinnedAlbums.add(track.albumUri)
      pinnedPlaybackImages.add(track.albumUri)
      for (const artistUri of track.artistUris) {
        pinnedArtists.add(artistUri)
      }
      if (track.linkedFromUri) {
        pinPlaybackUri(track.linkedFromUri)
      }
      if (track.uri !== uri) {
        pinPlaybackUri(track.uri)
      }
    }
    const ep = Object.hasOwn(state.episodeMap, uri) ? state.episodeMap[uri] : undefined
    if (ep?.containerUri) {
      pinnedPlaybackImages.add(ep.containerUri)
    }
    for (const linkedUri of getLinkedTrackUris(uri)) {
      pinPlaybackUri(linkedUri)
    }
  }

  for (const rootUri of collectActivePlaybackPinRoots(state)) {
    pinPlaybackUri(rootUri)
  }
  if (state.current && state.current.type === 'track' && state.current.album?.uri) {
    pinnedPlaybackImages.add(state.current.album.uri)
  }
  for (const prevItem of state.previous) {
    if (prevItem.type === 'track' && prevItem.album?.uri) {
      pinnedPlaybackImages.add(prevItem.album.uri)
    }
  }

  // Only walk playbackHistory (up to 50k entries) when pruning history-backed maps
  // (trackMap, albumMap, artistMap) — never pin imageUriUrlMap, canvasMap, or episodeMap to history.
  if (needsTrackPrune || needsAlbumPrune || needsArtistPrune) {
    const visitedHistory = new Set<string>(visitedPlayback)
    const pinHistoryUri = (uri: string | undefined) => {
      if (!uri || visitedHistory.has(uri)) return
      visitedHistory.add(uri)
      pinnedTracks.add(uri)
      const track = Object.hasOwn(state.trackMap, uri) ? state.trackMap[uri] : undefined
      if (track) {
        pinnedTracks.add(track.uri)
        pinnedAlbums.add(track.albumUri)
        for (const artistUri of track.artistUris) {
          pinnedArtists.add(artistUri)
        }
        if (track.linkedFromUri) {
          pinHistoryUri(track.linkedFromUri)
        }
        if (track.uri !== uri) {
          pinHistoryUri(track.uri)
        }
      }
      for (const linkedUri of getLinkedTrackUris(uri)) {
        pinHistoryUri(linkedUri)
      }
    }

    for (const entry of state.playbackHistory) {
      pinHistoryUri(entry.trackUri)
    }
  }

  if (needsTrackPrune) {
    const remainingTracks = pruneRecord(state.trackMap, MAX_TRACK_CACHE, pinnedTracks, trackPruneAt)
    trackPruneAt = Math.max(MAX_TRACK_CACHE, remainingTracks) + CACHE_PRUNE_HYSTERESIS
    for (const uri of explicitV1AliasUris) {
      if (!Object.hasOwn(state.trackMap, uri)) {
        explicitV1AliasUris.delete(uri)
      }
    }
  }
  if (needsAlbumPrune) {
    const remainingAlbums = pruneRecord(state.albumMap, MAX_ALBUM_CACHE, pinnedAlbums, albumPruneAt)
    albumPruneAt = Math.max(MAX_ALBUM_CACHE, remainingAlbums) + CACHE_PRUNE_HYSTERESIS
  }
  if (needsArtistPrune) {
    const remainingArtists = pruneRecord(
      state.artistMap,
      MAX_ARTIST_CACHE,
      pinnedArtists,
      artistPruneAt
    )
    artistPruneAt = Math.max(MAX_ARTIST_CACHE, remainingArtists) + CACHE_PRUNE_HYSTERESIS
  }
  if (needsEpisodePrune) {
    pruneRecord(state.episodeMap, MAX_EPISODE_CACHE, pinnedPlaybackTracks)
  }
  if (needsImagePrune) {
    pruneRecord(state.imageUriUrlMap, MAX_IMAGE_CACHE, pinnedPlaybackImages)
  }
  if (needsCanvasPrune) {
    pruneRecord(state.canvasMap, MAX_CANVAS_CACHE, pinnedPlaybackTracks)
  }
}

export const handleSpotifyTrackDataV1 = (tracks: TrackDataV1[] | undefined) => {
  if (!tracks || !Array.isArray(tracks)) {
    return
  }
  applicationStore.setState(
    produce<ApplicationState>((state) => {
      for (const track of tracks) {
        if (
          track &&
          isSafeSpotifyKey(track.uri) &&
          typeof track.name === 'string' &&
          track.name.length > 0 &&
          isSafeSpotifyKey(track.album?.uri) &&
          Array.isArray(track.artists)
        ) {
          const validArtists = track.artists.filter(
            (artist): artist is { uri: string; name: string } =>
              Boolean(artist) && isSafeSpotifyKey(artist.uri) && typeof artist.name === 'string'
          )
          const existingAtUri = Object.hasOwn(state.trackMap, track.uri)
            ? state.trackMap[track.uri]
            : undefined
          // Distinguish a direct record for this URI from an alias pointing elsewhere so a later
          // V2 response for the old URI cannot inherit the relinked track's fields or create a
          // self-link (`linkedFromUri === uri`). Only block replacing an explicit in-session V1
          // `linked_from` alias whose target still has live artwork (or when incoming lacks art);
          // allow fresh V2 metadata with live artwork to replace history-hydrated or V2-inferred
          // fallback aliases.
          const existing = existingAtUri?.uri === track.uri ? existingAtUri : undefined
          const existingAlias =
            existingAtUri && existingAtUri.uri !== track.uri && !isSyntheticTrack(existingAtUri)
              ? existingAtUri
              : undefined
          const incomingHasAlbumImages = Boolean(
            Array.isArray(track.album?.images) &&
            track.album!.images.some(
              (img) =>
                Boolean(img) &&
                typeof img.width === 'number' &&
                Number.isFinite(img.width) &&
                typeof img.url === 'string' &&
                Boolean(spotifyImageToUrl(img.url))
            )
          )
          const aliasHasLiveArtwork = Boolean(
            existingAlias && Object.hasOwn(state.imageUriUrlMap, existingAlias.albumUri)
          )
          const preserveExistingV1Alias = Boolean(
            existingAlias &&
            explicitV1AliasUris.has(track.uri) &&
            (aliasHasLiveArtwork || !incomingHasAlbumImages)
          )

          const cleanTrack: Track = {
            uri: track.uri,
            albumUri: track.album!.uri,
            artistUris: validArtists.map((artist) => artist.uri),
            name: track.name
          }

          if (typeof track.explicit === 'boolean') {
            cleanTrack.explicit = track.explicit
          } else if (typeof existing?.explicit === 'boolean') {
            cleanTrack.explicit = existing.explicit
          }

          const explicitLinkedFromUri =
            isSafeSpotifyKey(track.linked_from?.uri) && track.linked_from!.uri !== track.uri
              ? track.linked_from!.uri
              : undefined
          const existingLinkedFromUri =
            existing?.linkedFromUri && existing.linkedFromUri !== track.uri
              ? existing.linkedFromUri
              : undefined
          const inferredLinkedFromUri = getMostRecentRequestedUri(track.uri)
          const linkedFromUri =
            explicitLinkedFromUri ??
            existingLinkedFromUri ??
            (inferredLinkedFromUri && inferredLinkedFromUri !== track.uri
              ? inferredLinkedFromUri
              : undefined)
          if (typeof track.duration_ms === 'number' && track.duration_ms > 0) {
            recordTrackDuration(track.uri, track.duration_ms, state)
          }
          if (linkedFromUri) {
            cleanTrack.linkedFromUri = linkedFromUri
            recordTrackLinkAlias(cleanTrack.uri, linkedFromUri, { state })
            if (typeof track.duration_ms === 'number' && track.duration_ms > 0) {
              recordTrackDuration(linkedFromUri, track.duration_ms, state)
            }
          }

          if (!preserveExistingV1Alias || explicitLinkedFromUri) {
            explicitV1AliasUris.delete(cleanTrack.uri)
            if (!trackEqual(existingAtUri, cleanTrack)) {
              state.trackMap[cleanTrack.uri] = cleanTrack
            }
          }

          for (const artist of validArtists) {
            const existingArtist = Object.hasOwn(state.artistMap, artist.uri)
              ? state.artistMap[artist.uri]
              : undefined
            if (!existingArtist || existingArtist.name !== artist.name) {
              state.artistMap[artist.uri] = {
                name: artist.name,
                uri: artist.uri
              }
            }
          }

          if (explicitLinkedFromUri && explicitLinkedFromUri !== cleanTrack.uri) {
            const existingLinked = Object.hasOwn(state.trackMap, explicitLinkedFromUri)
              ? state.trackMap[explicitLinkedFromUri]
              : undefined
            explicitV1AliasUris.add(explicitLinkedFromUri)
            if (!trackEqual(existingLinked, cleanTrack)) {
              state.trackMap[explicitLinkedFromUri] = cleanTrack
            }
          } else {
            // For V2 `player_state`-inferred links, populate any missing/synthetic requested_uri
            // entry (across all linked releases) so cold-start history entries are un-orphaned
            // without clobbering existing real V2 metadata for `requested_uri`.
            const inferredRequestedSet = requestedUrisByPlayingUri.get(cleanTrack.uri)
            if (inferredRequestedSet) {
              for (const reqUri of inferredRequestedSet) {
                if (reqUri === cleanTrack.uri) continue
                const existingLinked = Object.hasOwn(state.trackMap, reqUri)
                  ? state.trackMap[reqUri]
                  : undefined
                if (!existingLinked || isSyntheticTrack(existingLinked)) {
                  const aliasedTrack: Track =
                    cleanTrack.linkedFromUri === reqUri
                      ? cleanTrack
                      : { ...cleanTrack, linkedFromUri: reqUri }
                  if (!trackEqual(existingLinked, aliasedTrack)) {
                    state.trackMap[reqUri] = aliasedTrack
                  }
                }
              }
            }
          }
        }

        if (track?.album && isSafeSpotifyKey(track.album.uri)) {
          const albumName = typeof track.album.name === 'string' ? track.album.name : ''
          const existingAlbum = Object.hasOwn(state.albumMap, track.album.uri)
            ? state.albumMap[track.album.uri]
            : undefined
          const nextAlbumName = albumName || existingAlbum?.name || ''
          if (!existingAlbum || existingAlbum.name !== nextAlbumName) {
            const cleanAlbum: Album = {
              uri: track.album.uri,
              name: nextAlbumName
            }
            state.albumMap[cleanAlbum.uri] = cleanAlbum
          }

          const sortedImages = Array.isArray(track.album.images)
            ? track.album.images
                .filter(
                  (img) =>
                    Boolean(img) &&
                    typeof img.width === 'number' &&
                    Number.isFinite(img.width) &&
                    typeof img.url === 'string'
                )
                .map((img) => ({ width: img.width, url: spotifyImageToUrl(img.url) }))
                .filter((img): img is { width: number; url: string } => Boolean(img.url))
                .sort((a, b) => a.width - b.width)
            : []

          const small = sortedImages.at(0)?.url ?? null
          const medium = sortedImages.at(1)?.url ?? null
          const large = sortedImages.at(-1)?.url ?? null

          if (small || medium || large) {
            const nextImages: Images = {
              small: small || medium || large,
              medium: medium || large || small,
              large: large || medium || small
            }
            const existingImages = Object.hasOwn(state.imageUriUrlMap, track.album.uri)
              ? state.imageUriUrlMap[track.album.uri]
              : undefined
            if (!imagesEqual(existingImages, nextImages)) {
              state.imageUriUrlMap[track.album.uri] = nextImages
            }
          }
        }
      }
      pruneMetadataCaches(state, { tracks: true, albums: true, artists: true, images: true })
    })
  )
}

export const parseCoverArtSources = (sources: unknown): Images | null => {
  if (!Array.isArray(sources)) {
    return null
  }
  const sorted = sources
    .filter(
      (img): img is { width: number; url: string } =>
        isRecord(img) &&
        typeof img.width === 'number' &&
        Number.isFinite(img.width) &&
        typeof img.url === 'string'
    )
    .map((img) => ({ width: img.width, url: spotifyImageToUrl(img.url) }))
    .filter((img): img is { width: number; url: string } => Boolean(img.url))
    .sort((a, b) => a.width - b.width)
  const small = sorted.at(0)?.url ?? null
  const medium = sorted.at(1)?.url ?? null
  const large = sorted.at(-1)?.url ?? null
  if (!small && !medium && !large) {
    return null
  }
  return {
    small: small || medium || large,
    medium: medium || large || small,
    large: large || medium || small
  }
}

const optionalImagesEqual = (
  a: Images | null | undefined,
  b: Images | null | undefined
): boolean => {
  if (!a && !b) return true
  if (!a || !b) return false
  return imagesEqual(a, b)
}

const episodeEqual = (a: EpisodeRecord | undefined, b: EpisodeRecord): boolean =>
  Boolean(
    a &&
    a.uri === b.uri &&
    a.type === b.type &&
    a.name === b.name &&
    a.durationMs === b.durationMs &&
    a.explicit === b.explicit &&
    a.containerUri === b.containerUri &&
    a.containerName === b.containerName &&
    a.publisher === b.publisher &&
    a.authors.length === b.authors.length &&
    a.authors.every(
      (au, idx) => au.uri === b.authors[idx]?.uri && au.name === b.authors[idx]?.name
    ) &&
    optionalImagesEqual(a.images, b.images) &&
    optionalImagesEqual(a.containerImages, b.containerImages)
  )

export const handleSpotifyEpisodeDataV2 = (episodes: unknown[] | undefined) => {
  if (!episodes || !Array.isArray(episodes)) {
    return
  }
  applicationStore.setState(
    produce<ApplicationState>((state) => {
      for (const rawEntry of episodes) {
        if (!isRecord(rawEntry)) continue
        const entry =
          (isRecord(rawEntry.episodeUnion) ? rawEntry.episodeUnion : undefined) ??
          (isRecord(rawEntry.data) ? rawEntry.data : undefined) ??
          rawEntry
        const uri = entry.uri
        const name = entry.name
        if (!isSafeSpotifyKey(uri) || typeof name !== 'string' || !name.trim()) {
          continue
        }
        const durationObj = isRecord(entry.duration) ? entry.duration : undefined
        const rawDur = durationObj?.totalMilliseconds
        const durationMs =
          typeof rawDur === 'number' && Number.isFinite(rawDur) && rawDur > 0
            ? Math.round(rawDur)
            : undefined
        if (durationMs !== undefined) {
          recordTrackDuration(uri, durationMs, state)
        }
        const contentRating = isRecord(entry.contentRating) ? entry.contentRating : undefined
        const explicit = parseV2ContentRatingExplicit(contentRating?.label)
        const coverArt = isRecord(entry.coverArt) ? entry.coverArt : undefined
        const images = parseCoverArtSources(coverArt?.sources)

        const podcastV2 = isRecord(entry.podcastV2) ? entry.podcastV2 : undefined
        const container =
          (isRecord(podcastV2?.data) ? podcastV2!.data : undefined) ??
          (isRecord(entry.audiobookV2) && isRecord(entry.audiobookV2.data)
            ? entry.audiobookV2.data
            : undefined)
        const containerTypeName =
          typeof container?.__typename === 'string' ? container.__typename : ''
        const entryTypeName = typeof entry.__typename === 'string' ? entry.__typename : ''
        const isChapter =
          uri.startsWith('spotify:chapter:') ||
          entryTypeName.toLowerCase() === 'chapter' ||
          containerTypeName.toLowerCase() === 'audiobook'

        const containerUri = isSafeSpotifyKey(container?.uri) ? container.uri : null
        const containerName = typeof container?.name === 'string' ? container.name : ''
        const publisherObj = isRecord(container?.publisher) ? container.publisher : undefined
        const publisher =
          typeof publisherObj?.name === 'string' && publisherObj.name ? publisherObj.name : null
        const rawAuthors = Array.isArray(container?.authors) ? container.authors : []
        const authors: SpotilocalAuthor[] = rawAuthors
          .filter(
            (a): a is UnknownRecord =>
              isRecord(a) && typeof a.name === 'string' && a.name.trim().length > 0
          )
          .map((a) => ({
            uri: isSafeSpotifyKey(a.uri) ? a.uri : null,
            name: (a.name as string).trim()
          }))
        const containerCover = isRecord(container?.coverArt) ? container.coverArt : undefined
        const containerImages = parseCoverArtSources(containerCover?.sources)

        const record: EpisodeRecord = {
          uri,
          type: isChapter ? 'chapter' : 'episode',
          name: name.trim(),
          durationMs,
          explicit,
          images,
          containerUri,
          containerName,
          publisher,
          authors,
          containerImages
        }
        const existing = Object.hasOwn(state.episodeMap, uri) ? state.episodeMap[uri] : undefined
        if (!episodeEqual(existing, record)) {
          state.episodeMap[uri] = record
        }
        if (images) {
          const existingImg = Object.hasOwn(state.imageUriUrlMap, uri)
            ? state.imageUriUrlMap[uri]
            : undefined
          if (!imagesEqual(existingImg, images)) {
            state.imageUriUrlMap[uri] = images
          }
        }
      }
      pruneMetadataCaches(state, { episodes: true, images: true })
    })
  )
}

const ALLOWED_CANVAS_TYPES: Record<string, SpotilocalCanvasType> = {
  VIDEO: 'video',
  VIDEO_LOOPING: 'video_looping',
  VIDEO_LOOPING_RANDOM: 'video_looping_random'
}

export const handleSpotifyCanvasData = (data: CanvasData) => {
  if (!data || !isSafeSpotifyKey(data.uri)) {
    return
  }

  if (data.canvas === null) {
    extendedMetadataCache.setPassiveCanvas(data.uri, null)
    return
  }

  const canvas = data.canvas
  if (
    !canvas ||
    typeof canvas.type !== 'string' ||
    !Object.hasOwn(ALLOWED_CANVAS_TYPES, canvas.type) ||
    !isSafeHttpsUrl(canvas.url)
  ) {
    return
  }

  const normalizedCanvasType = ALLOWED_CANVAS_TYPES[canvas.type]
  extendedMetadataCache.setPassiveCanvas(data.uri, {
    url: canvas.url,
    poster: null,
    type: normalizedCanvasType,
    artist: null,
    uploadedBy: null
  })

  const fileId = typeof canvas.fileId === 'string' ? canvas.fileId : ''
  const canvasUri = typeof canvas.uri === 'string' ? canvas.uri : ''
  const currentMap = applicationStore.getState().canvasMap
  const existing = Object.hasOwn(currentMap, data.uri) ? currentMap[data.uri] : undefined
  if (
    existing &&
    existing.url === canvas.url &&
    existing.uri === canvasUri &&
    existing.fileId === fileId &&
    existing.type === canvas.type
  ) {
    return
  }

  applicationStore.setState(
    produce<ApplicationState>((state) => {
      state.canvasMap[data.uri] = {
        fileId,
        type: canvas.type,
        uri: canvasUri,
        url: canvas.url
      }
      pruneMetadataCaches(state, { canvas: true })
    })
  )
}

const MAX_SPOTIFY_VOLUME = 65_535
const VALID_CONNECT_DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

const sanitizeActiveDeviceId = (raw: unknown): string | null => {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    FORBIDDEN_OBJECT_KEYS.has(trimmed) ||
    trimmed.toLowerCase().startsWith('hobs_') ||
    !VALID_CONNECT_DEVICE_ID_RE.test(trimmed)
  ) {
    return null
  }
  return trimmed
}

const sanitizeAliasId = (raw: unknown): string | null => {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw !== 0) {
    return String(Math.trunc(raw))
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed && trimmed !== '0') {
      return trimmed
    }
  }
  return null
}

const hasNonEmptyReasons = (value: unknown): boolean =>
  Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim().length > 0)

const parseSmartShuffleDisallowed = (restrictions: UnknownRecord): boolean => {
  const containers = [restrictions.disallow_setting_modes, restrictions.mode_restrictions]
  for (const container of containers) {
    if (!isRecord(container)) {
      continue
    }
    const enhancement = container.context_enhancement
    if (!isRecord(enhancement)) {
      continue
    }
    const values = isRecord(enhancement.values) ? enhancement.values : enhancement
    const rec = values.RECOMMENDATION
    if (isRecord(rec) && hasNonEmptyReasons(rec.reasons)) {
      return true
    }
  }
  return false
}

const restrictionsEqual = (
  a: SpotifyPlayerRestrictions | undefined,
  b: SpotifyPlayerRestrictions
): boolean =>
  Boolean(
    a &&
    a.disallowSeeking === b.disallowSeeking &&
    a.disallowTogglingShuffle === b.disallowTogglingShuffle &&
    a.disallowSmartShuffle === b.disallowSmartShuffle &&
    a.disallowTogglingRepeatContext === b.disallowTogglingRepeatContext &&
    a.disallowTogglingRepeatTrack === b.disallowTogglingRepeatTrack &&
    a.disallowAddToQueue === b.disallowAddToQueue &&
    a.disallowSetQueue === b.disallowSetQueue
  )

const parsePlayerRestrictions = (raw: unknown): SpotifyPlayerRestrictions => {
  const r = isRecord(raw) ? raw : {}
  const parsed: SpotifyPlayerRestrictions = {
    disallowSeeking: hasNonEmptyReasons(r.disallow_seeking_reasons),
    disallowTogglingShuffle: hasNonEmptyReasons(r.disallow_toggling_shuffle_reasons),
    disallowSmartShuffle: parseSmartShuffleDisallowed(r),
    disallowTogglingRepeatContext: hasNonEmptyReasons(r.disallow_toggling_repeat_context_reasons),
    disallowTogglingRepeatTrack: hasNonEmptyReasons(r.disallow_toggling_repeat_track_reasons),
    disallowAddToQueue: hasNonEmptyReasons(r.disallow_add_to_queue_reasons),
    disallowSetQueue: hasNonEmptyReasons(r.disallow_set_queue_reasons)
  }
  return restrictionsEqual(DEFAULT_PLAYBACK_RESTRICTIONS, parsed)
    ? DEFAULT_PLAYBACK_RESTRICTIONS
    : parsed
}

const sanitizeContextTrackList = (raw: unknown[]): ContextTrack[] => {
  const sanitized: ContextTrack[] = []
  for (const rawItem of raw) {
    if (!isRecord(rawItem) || !isSafeSpotifyKey(rawItem.uri)) {
      continue
    }
    const sanitizedItem: ContextTrack = {
      uri: rawItem.uri
    }
    if (typeof rawItem.uid === 'string' && rawItem.uid.length > 0) {
      sanitizedItem.uid = rawItem.uid
    }
    if (typeof rawItem.provider === 'string' && rawItem.provider.length > 0) {
      sanitizedItem.provider = rawItem.provider
    }
    if (Array.isArray(rawItem.removed)) {
      const removed = rawItem.removed.filter(
        (entry): entry is string => typeof entry === 'string' && entry.length > 0
      )
      if (removed.length > 0) {
        sanitizedItem.removed = removed
      }
    }
    const itemMeta = sanitizeStringRecord(rawItem.metadata)
    if (itemMeta !== undefined) {
      sanitizedItem.metadata = itemMeta
    }
    sanitized.push(sanitizedItem)
  }
  return sanitized
}

const parseActiveDeviceTarget = (
  cluster: unknown
): {
  activeDeviceId: string | null
  activeDeviceAliasId: string | null
  hasActiveIdInfo: boolean
} => {
  if (!isRecord(cluster)) {
    return { activeDeviceId: null, activeDeviceAliasId: null, hasActiveIdInfo: false }
  }
  const hasActiveField = 'active_device_id' in cluster
  const hasDevicesMap = isRecord(cluster.devices)
  const rawActiveId = sanitizeActiveDeviceId(cluster.active_device_id)
  if (!rawActiveId) {
    // Only clear activeDeviceId when cluster explicitly reports device fields or empty active_device_id.
    return {
      activeDeviceId: null,
      activeDeviceAliasId: null,
      hasActiveIdInfo: hasActiveField || hasDevicesMap
    }
  }
  if (hasDevicesMap) {
    const devices = cluster.devices as UnknownRecord
    if (!Object.hasOwn(devices, rawActiveId)) {
      return { activeDeviceId: null, activeDeviceAliasId: null, hasActiveIdInfo: true }
    }
    const active = devices[rawActiveId]
    const aliasId = isRecord(active) ? sanitizeAliasId(active.selected_alias_id) : null
    return { activeDeviceId: rawActiveId, activeDeviceAliasId: aliasId, hasActiveIdInfo: true }
  }
  // Partial cluster with active_device_id but no devices map: keep activeDeviceId, preserve alias.
  return { activeDeviceId: rawActiveId, activeDeviceAliasId: null, hasActiveIdInfo: true }
}

const hasClusterDeviceFields = (cluster: unknown): cluster is UnknownRecord =>
  isRecord(cluster) &&
  ('active_device_id' in cluster ||
    'devices' in cluster ||
    'server_timestamp_ms' in cluster ||
    'not_playing_since_timestamp' in cluster)

const parseDeviceBase = (
  rawDevice: unknown
): {
  device: SpotilocalDevice
  isRestricted: boolean
  aliasId: string | null
  isHiddenOrObserver: boolean
} | null => {
  if (!isRecord(rawDevice) || typeof rawDevice.name !== 'string' || !rawDevice.name) {
    return null
  }
  const capabilities = isRecord(rawDevice.capabilities) ? rawDevice.capabilities : undefined
  const type =
    typeof rawDevice.device_type === 'string' && rawDevice.device_type
      ? rawDevice.device_type.toLowerCase()
      : 'unknown'
  const isHiddenOrObserver =
    type === 'observer' ||
    capabilities?.hidden === true ||
    capabilities?.is_observable === false ||
    capabilities?.can_be_player === false
  const volumeDisabled = capabilities?.disable_volume === true
  const hasVolumeSteps =
    typeof capabilities?.volume_steps === 'number' && capabilities.volume_steps > 0
  // Proto3 JSON may omit `volume: 0` when muted on a volume-capable device.
  const rawVolume =
    typeof rawDevice.volume === 'number' && Number.isFinite(rawDevice.volume)
      ? rawDevice.volume
      : !volumeDisabled && hasVolumeSteps
        ? 0
        : null
  const supportsVolume = !volumeDisabled && rawVolume !== null
  const volume =
    supportsVolume && rawVolume !== null
      ? Math.round(Math.min(1, Math.max(0, rawVolume / MAX_SPOTIFY_VOLUME)) * 10_000) / 10_000
      : null
  const isRestricted =
    rawDevice.is_restricted === true ||
    rawDevice.can_play === false ||
    capabilities?.is_controllable === false ||
    capabilities?.restrict_to_local === true ||
    capabilities?.connect_disabled === true ||
    capabilities?.disable_connect === true
  const aliasId = sanitizeAliasId(rawDevice.selected_alias_id)
  return {
    device: {
      name: rawDevice.name,
      type,
      volume,
      supportsVolume,
      isRestricted
    },
    isRestricted,
    aliasId,
    isHiddenOrObserver
  }
}

const parseActiveDevice = (cluster: unknown): SpotilocalDevice | null => {
  if (!isRecord(cluster)) {
    return null
  }
  const activeId = sanitizeActiveDeviceId(cluster.active_device_id)
  const devices = cluster.devices
  if (!activeId || !isRecord(devices) || !Object.hasOwn(devices, activeId)) {
    return null
  }
  if (spotifySession.matchAndPromoteLocalDeviceId(activeId)) {
    return null
  }
  return parseDeviceBase(devices[activeId])?.device ?? null
}

const sortConnectDevices = (devices: SpotilocalConnectDevice[]): SpotilocalConnectDevice[] =>
  devices.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1
    const nameCmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
    if (nameCmp !== 0) return nameCmp
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })

const parseConnectDevices = (
  cluster: unknown,
  activeDeviceId: string | null,
  prevDevices: readonly SpotilocalConnectDevice[],
  prevAliasMap: Record<string, string>
): {
  hasDeviceListInfo: boolean
  devices: SpotilocalConnectDevice[]
  aliasMap: Record<string, string>
} => {
  if (!isRecord(cluster)) {
    return { hasDeviceListInfo: false, devices: [...prevDevices], aliasMap: prevAliasMap }
  }
  if (isRecord(cluster.devices)) {
    const rawDevices = cluster.devices as UnknownRecord
    const devices: SpotilocalConnectDevice[] = []
    const aliasMap: Record<string, string> = {}
    for (const rawId of Object.keys(rawDevices)) {
      const id = sanitizeActiveDeviceId(rawId)
      if (!id || id !== rawId) {
        continue
      }
      const parsed = parseDeviceBase(rawDevices[rawId])
      if (!parsed) {
        continue
      }
      if (parsed.aliasId !== null) {
        aliasMap[id] = parsed.aliasId
      }
      const isLocal = spotifySession.matchAndPromoteLocalDeviceId(id)
      if (parsed.isHiddenOrObserver || isLocal) {
        continue
      }
      devices.push({
        id,
        ...parsed.device,
        isActive: activeDeviceId !== null && id === activeDeviceId,
        isRestricted: parsed.isRestricted
      })
    }
    return {
      hasDeviceListInfo: true,
      devices: sortConnectDevices(devices),
      aliasMap
    }
  }
  if ('active_device_id' in cluster) {
    const updated = prevDevices
      .filter((d) => !spotifySession.matchAndPromoteLocalDeviceId(d.id))
      .map((d) => {
        const nextActive = activeDeviceId !== null && d.id === activeDeviceId
        return d.isActive === nextActive ? d : { ...d, isActive: nextActive }
      })
    return {
      hasDeviceListInfo: true,
      devices: sortConnectDevices(updated),
      aliasMap: prevAliasMap
    }
  }
  return { hasDeviceListInfo: false, devices: [...prevDevices], aliasMap: prevAliasMap }
}

const deviceEqual = (a: SpotilocalDevice | null, b: SpotilocalDevice | null): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.name === b.name &&
    a.type === b.type &&
    a.volume === b.volume &&
    a.supportsVolume === b.supportsVolume &&
    a.isRestricted === b.isRestricted
  )
}

const connectDeviceEqual = (a: SpotilocalConnectDevice, b: SpotilocalConnectDevice): boolean =>
  a.id === b.id &&
  a.name === b.name &&
  a.type === b.type &&
  a.volume === b.volume &&
  a.supportsVolume === b.supportsVolume &&
  a.isActive === b.isActive &&
  a.isRestricted === b.isRestricted

const connectDevicesEqual = (
  a: readonly SpotilocalConnectDevice[],
  b: readonly SpotilocalConnectDevice[]
): boolean =>
  a === b || (a.length === b.length && a.every((item, idx) => connectDeviceEqual(item, b[idx])))

const stringRecordEqual = (a: Record<string, string>, b: Record<string, string>): boolean => {
  if (a === b) return true
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysB) {
    if (!Object.hasOwn(a, key) || a[key] !== b[key]) {
      return false
    }
  }
  return true
}

spotifySession.subscribeLocalDeviceId(() => {
  if (!spotifySession.hasLocalDeviceIdentity()) {
    return
  }
  const state = applicationStore.getState()
  const patch: Partial<ApplicationState> = {}
  if (state.connectDevices.length > 0) {
    const filtered = state.connectDevices.filter(
      (d) => !spotifySession.matchAndPromoteLocalDeviceId(d.id)
    )
    if (filtered.length !== state.connectDevices.length) {
      patch.connectDevices = filtered
    }
  }
  if (
    state.device !== null &&
    state.activeDeviceId &&
    spotifySession.matchAndPromoteLocalDeviceId(state.activeDeviceId)
  ) {
    patch.device = null
  }
  if (Object.keys(patch).length > 0) {
    applicationStore.setState(patch)
  }
})

const parseSafeInt = (value: unknown): number => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : Number.NaN
  }
  if (typeof value === 'string') {
    return Number.parseInt(value, 10)
  }
  return Number.NaN
}

const parseClusterTimestamp = (cluster: unknown): number => {
  if (!isRecord(cluster)) {
    return NaN
  }
  const rawClusterTs = cluster.timestamp ?? cluster.server_timestamp_ms
  const parsed = parseSafeInt(rawClusterTs)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN
}

const computeClusterDevicePatch = (
  cluster: UnknownRecord,
  state: Pick<
    ApplicationState,
    'device' | 'activeDeviceId' | 'activeDeviceAliasId' | 'connectDevices' | 'connectDeviceAliasMap'
  >
): Partial<
  Pick<
    ApplicationState,
    'device' | 'activeDeviceId' | 'activeDeviceAliasId' | 'connectDevices' | 'connectDeviceAliasMap'
  >
> => {
  const hasDevicesMap = isRecord(cluster.devices)
  const nextTarget = parseActiveDeviceTarget(cluster)
  const effectiveActiveId = nextTarget.hasActiveIdInfo
    ? nextTarget.activeDeviceId
    : state.activeDeviceId
  const nextConnect = parseConnectDevices(
    cluster,
    effectiveActiveId,
    state.connectDevices,
    state.connectDeviceAliasMap
  )

  let nextDevice = state.device
  let hasDeviceUpdate = false
  if (hasDevicesMap) {
    nextDevice = parseActiveDevice(cluster)
    hasDeviceUpdate = true
  } else if (nextTarget.hasActiveIdInfo) {
    hasDeviceUpdate = true
    if (effectiveActiveId === null) {
      nextDevice = null
    } else {
      const matched = nextConnect.devices.find((d) => d.id === effectiveActiveId)
      if (matched) {
        nextDevice = {
          name: matched.name,
          type: matched.type,
          volume: matched.volume,
          supportsVolume: matched.supportsVolume,
          isRestricted: matched.isRestricted
        }
      } else if (effectiveActiveId !== state.activeDeviceId) {
        nextDevice = null
      }
    }
  }

  let nextActiveAliasId = state.activeDeviceAliasId ?? null
  let hasActiveAliasUpdate = false
  if (nextTarget.hasActiveIdInfo) {
    hasActiveAliasUpdate = true
    if (hasDevicesMap || nextTarget.activeDeviceId === null) {
      nextActiveAliasId = nextTarget.activeDeviceAliasId
    } else if (Object.hasOwn(nextConnect.aliasMap, nextTarget.activeDeviceId)) {
      nextActiveAliasId = nextConnect.aliasMap[nextTarget.activeDeviceId]
    } else if (nextTarget.activeDeviceId !== state.activeDeviceId) {
      nextActiveAliasId = null
    }
  }

  const patch: Partial<
    Pick<
      ApplicationState,
      | 'device'
      | 'activeDeviceId'
      | 'activeDeviceAliasId'
      | 'connectDevices'
      | 'connectDeviceAliasMap'
    >
  > = {}
  if (hasDeviceUpdate && !deviceEqual(state.device, nextDevice)) {
    patch.device = nextDevice
  }
  if (nextTarget.hasActiveIdInfo && state.activeDeviceId !== nextTarget.activeDeviceId) {
    patch.activeDeviceId = nextTarget.activeDeviceId
  }
  if (hasActiveAliasUpdate && (state.activeDeviceAliasId ?? null) !== nextActiveAliasId) {
    patch.activeDeviceAliasId = nextActiveAliasId
  }
  if (nextConnect.hasDeviceListInfo) {
    if (!connectDevicesEqual(state.connectDevices, nextConnect.devices)) {
      patch.connectDevices = nextConnect.devices
    }
    if (!stringRecordEqual(state.connectDeviceAliasMap, nextConnect.aliasMap)) {
      patch.connectDeviceAliasMap = nextConnect.aliasMap
    }
  }
  return patch
}

export const handleSpotifyClusterData = (cluster: unknown, source: 'ws' | 'http' = 'ws') => {
  if (!hasClusterDeviceFields(cluster)) {
    return
  }
  const state = applicationStore.getState()
  const currentServerTs = state.serverLastUpdatedAt
  const clusterTs = parseClusterTimestamp(cluster)
  const hasValidClusterTs = Number.isFinite(clusterTs)
  if (source === 'http' && currentServerTs !== undefined) {
    if (!hasValidClusterTs || clusterTs < currentServerTs) {
      return
    }
  }
  const notPlayingSince = parseSafeInt(cluster.not_playing_since_timestamp)
  const isClusterNotPlaying = Number.isFinite(notPlayingSince) && notPlayingSince > 0

  const patch: Partial<ApplicationState> = computeClusterDevicePatch(cluster, state)
  if (isClusterNotPlaying && (state.rawIsPlaying || state.rawIsBuffering)) {
    patch.rawIsPlaying = false
    patch.rawIsBuffering = false
    patch.rawPlaybackSpeed = 0
    if (hasValidClusterTs && (currentServerTs === undefined || clusterTs >= currentServerTs)) {
      patch.serverLastUpdatedAt = clusterTs
    }
  }
  if (Object.keys(patch).length === 0) {
    return
  }
  applicationStore.setState(patch)
}

const parsePlaybackSpeed = (raw: unknown, isPlaying: boolean): number => {
  if (!isPlaying) {
    return 0
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return 1
}

export const handleSpotifyPlayerState = (
  player_state: unknown,
  cluster?: unknown,
  source: 'ws' | 'http' = 'ws'
) => {
  if (!isRecord(player_state)) {
    if (cluster) {
      handleSpotifyClusterData(cluster, source)
    }
    return
  }
  const incomingTimestamp = parseSafeInt(player_state.timestamp)
  const hasValidPlayerTimestamp = Number.isFinite(incomingTimestamp) && incomingTimestamp > 0
  const clusterTimestamp = parseClusterTimestamp(cluster)
  const effectiveTimestamp = hasValidPlayerTimestamp ? incomingTimestamp : clusterTimestamp
  const hasValidTimestamp = Number.isFinite(effectiveTimestamp) && effectiveTimestamp > 0
  const currentServerTs = applicationStore.getState().serverLastUpdatedAt
  // Drop stale or timestamp-less out-of-order HTTP /connect-state/v1 responses arriving after
  // a newer update; never drop live Dealer WebSocket pushes (Spotify Connect anchor timestamps
  // can step slightly backwards across device switches or state reconciliations).
  if (
    source === 'http' &&
    currentServerTs !== undefined &&
    (!hasValidTimestamp || effectiveTimestamp < currentServerTs)
  ) {
    // If `player_state.timestamp` is older than `currentServerTs` (e.g. after a volume change
    // or paused transfer where playback position did not advance) while `cluster.timestamp` is
    // fresh, still apply the cluster device updates without regressing player_state.
    if (cluster && Number.isFinite(clusterTimestamp) && clusterTimestamp >= currentServerTs) {
      handleSpotifyClusterData(cluster, source)
    }
    return
  }

  applicationStore.setState(
    produce<ApplicationState>((state) => {
      if (hasClusterDeviceFields(cluster)) {
        const devicePatch = computeClusterDevicePatch(cluster, state)
        if ('device' in devicePatch) {
          state.device = devicePatch.device!
        }
        if ('activeDeviceId' in devicePatch) {
          state.activeDeviceId = devicePatch.activeDeviceId!
        }
        if ('activeDeviceAliasId' in devicePatch) {
          state.activeDeviceAliasId = devicePatch.activeDeviceAliasId
        }
        if ('connectDevices' in devicePatch) {
          state.connectDevices = devicePatch.connectDevices!
        }
        if ('connectDeviceAliasMap' in devicePatch) {
          state.connectDeviceAliasMap = devicePatch.connectDeviceAliasMap!
        }
      }
      if (hasValidTimestamp) {
        state.serverLastUpdatedAt = effectiveTimestamp
      }
      const trackRecord = isRecord(player_state.track) ? player_state.track : undefined
      const rawTrackUri = trackRecord?.uri
      const nextTrackUri = isSafeSpotifyKey(rawTrackUri) ? rawTrackUri : undefined
      // Preserve existing durationMs/positionMs on bare pause updates (`!nextTrackUri`),
      // while treating omitted proto3 zero/empty/false defaults accurately on full track updates.
      if ('duration' in player_state && player_state.duration != null) {
        const parsedDuration = parseSafeInt(player_state.duration)
        state.rawDurationMs = Number.isFinite(parsedDuration) ? Math.max(0, parsedDuration) : 0
      } else if (nextTrackUri) {
        state.rawDurationMs = 0
      }
      const isExplicitlyStopped =
        player_state.is_playing === false ||
        (player_state.is_playing === undefined && player_state.is_paused === undefined)
      const isBuffering = player_state.is_buffering === true
      state.rawIsBuffering = !isExplicitlyStopped && !player_state.is_paused && isBuffering
      state.rawIsPlaying = !isExplicitlyStopped && !player_state.is_paused && !isBuffering
      if (
        'position_as_of_timestamp' in player_state &&
        player_state.position_as_of_timestamp != null
      ) {
        const parsedPos = parseSafeInt(player_state.position_as_of_timestamp)
        state.rawPositionMs = Number.isFinite(parsedPos) ? Math.max(0, parsedPos) : 0
      } else if (nextTrackUri) {
        state.rawPositionMs = 0
      }
      state.rawPlaybackSpeed = parsePlaybackSpeed(player_state.playback_speed, state.rawIsPlaying)
      const contextMeta = sanitizeStringRecord(player_state.context_metadata)
      if (isRecord(player_state.options)) {
        state.shuffleMode = parseShuffleMode(player_state.options, contextMeta)
        state.repeatMode = parseRepeatMode(player_state.options)
      } else if (nextTrackUri) {
        state.shuffleMode = 'off'
        state.repeatMode = 'off'
      }
      if ('context_uri' in player_state) {
        const nextContext = parseContext(player_state, trackRecord, state.context)
        if (!contextEqual(state.context, nextContext)) {
          state.context = nextContext
        }
      } else if (nextTrackUri && state.context !== null) {
        state.context = null
      }
      state.currentTrackUri = nextTrackUri
      const meta = sanitizeStringRecord(trackRecord?.metadata)
      if (nextTrackUri) {
        state.currentPlaybackId =
          typeof player_state.playback_id === 'string' && player_state.playback_id.length > 0
            ? player_state.playback_id
            : undefined
        state.currentTrackUid =
          typeof trackRecord?.uid === 'string' && trackRecord.uid.length > 0
            ? trackRecord.uid
            : undefined
        state.currentTrackProvider =
          typeof trackRecord?.provider === 'string' && trackRecord.provider.length > 0
            ? trackRecord.provider
            : undefined
        state.currentTrackMetadata = meta
        const parsedMetaDuration = meta?.duration ? parseInt(meta.duration, 10) : NaN
        state.currentTrackMetaDurationMs =
          Number.isFinite(parsedMetaDuration) && parsedMetaDuration > 0
            ? parsedMetaDuration
            : undefined
        state.rawIsTransitionPreview = meta?.is_transition_preview === 'true'
        if (state.currentTrackMetaDurationMs) {
          recordTrackDuration(nextTrackUri, state.currentTrackMetaDurationMs, state)
          if (
            isSafeSpotifyKey(meta?.requested_uri) &&
            meta!.requested_uri.startsWith('spotify:track:')
          ) {
            recordTrackDuration(meta!.requested_uri, state.currentTrackMetaDurationMs, state)
          }
        }
      } else if (
        typeof player_state.playback_id === 'string' &&
        player_state.playback_id.length > 0
      ) {
        state.currentPlaybackId = player_state.playback_id
      }
      if (
        typeof player_state.queue_revision === 'string' &&
        player_state.queue_revision.length > 0
      ) {
        state.queueRevision = player_state.queue_revision
      } else if (nextTrackUri) {
        state.queueRevision = undefined
      }
      if (isRecord(player_state.restrictions)) {
        const nextRestrictions = parsePlayerRestrictions(player_state.restrictions)
        if (!restrictionsEqual(state.restrictions, nextRestrictions)) {
          state.restrictions = nextRestrictions
        }
        state.playerRestrictions = state.restrictions
      } else if (nextTrackUri) {
        if (!restrictionsEqual(state.restrictions, DEFAULT_PLAYBACK_RESTRICTIONS)) {
          state.restrictions = DEFAULT_PLAYBACK_RESTRICTIONS
        }
        state.playerRestrictions = state.restrictions
      }
      if (Array.isArray(player_state.prev_tracks)) {
        state.queuePrevTracks = sanitizeContextTrackList(player_state.prev_tracks)
      } else if (nextTrackUri) {
        state.queuePrevTracks = []
      }
      if (Array.isArray(player_state.next_tracks)) {
        state.queueNextTracks = sanitizeContextTrackList(player_state.next_tracks)
        for (const nextItem of state.queueNextTracks) {
          const nextRequestedUri = nextItem.metadata?.requested_uri
          if (typeof nextRequestedUri === 'string') {
            recordTrackLinkAlias(nextItem.uri, nextRequestedUri, { state })
          }
          const nextMetaDur = nextItem.metadata?.duration
          if (nextMetaDur) {
            recordTrackDuration(nextItem.uri, nextMetaDur, state)
            if (
              isSafeSpotifyKey(nextRequestedUri) &&
              nextRequestedUri.startsWith('spotify:track:')
            ) {
              recordTrackDuration(nextRequestedUri, nextMetaDur, state)
            }
          }
        }
      } else if (nextTrackUri) {
        state.queueNextTracks = []
      }

      let wroteTrackMap = false
      const requestedUri = meta?.requested_uri
      if (
        nextTrackUri &&
        nextTrackUri.startsWith('spotify:track:') &&
        isSafeSpotifyKey(requestedUri) &&
        requestedUri.startsWith('spotify:track:') &&
        requestedUri !== nextTrackUri
      ) {
        recordTrackLinkAlias(nextTrackUri, requestedUri, { state })
        const existingPlaying = Object.hasOwn(state.trackMap, nextTrackUri)
          ? state.trackMap[nextTrackUri]
          : undefined
        if (
          existingPlaying &&
          existingPlaying.uri === nextTrackUri &&
          !isSyntheticTrack(existingPlaying)
        ) {
          const updatedPlaying = existingPlaying.linkedFromUri
            ? existingPlaying
            : { ...existingPlaying, linkedFromUri: requestedUri }
          if (updatedPlaying !== existingPlaying) {
            state.trackMap[nextTrackUri] = updatedPlaying
            wroteTrackMap = true
          }
          const existingRequested = Object.hasOwn(state.trackMap, requestedUri)
            ? state.trackMap[requestedUri]
            : undefined
          if (!existingRequested || isSyntheticTrack(existingRequested)) {
            const aliasedForRequested: Track =
              updatedPlaying.linkedFromUri === requestedUri
                ? updatedPlaying
                : { ...updatedPlaying, linkedFromUri: requestedUri }
            state.trackMap[requestedUri] = aliasedForRequested
            wroteTrackMap = true
          }
        }
      }

      let wroteImageMap = false
      if (state.currentTrackUri && meta) {
        const small = spotifyImageToUrl(meta.image_small_url)
        const medium = spotifyImageToUrl(meta.image_url)
        const large = spotifyImageToUrl(meta.image_large_url)
        if (small || medium || large) {
          const images: Images = {
            small: small || medium || large,
            medium: medium || large || small,
            large: large || medium || small
          }
          const existingImages = Object.hasOwn(state.imageUriUrlMap, state.currentTrackUri)
            ? state.imageUriUrlMap[state.currentTrackUri]
            : undefined
          if (!imagesEqual(existingImages, images)) {
            state.imageUriUrlMap[state.currentTrackUri] = images
            wroteImageMap = true
          }
        }
      }
      if (wroteTrackMap || wroteImageMap) {
        pruneMetadataCaches(state, { tracks: wroteTrackMap, images: wroteImageMap })
      }
    })
  )
}
