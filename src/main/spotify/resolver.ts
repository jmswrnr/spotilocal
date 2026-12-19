import { applicationStore } from '../state'
import {
  ApplicationState,
  Artist,
  ContextTrack,
  Images,
  SpotilocalActiveTransition,
  SpotilocalAlbum,
  SpotilocalAuthor,
  SpotilocalCurrent,
  SpotilocalCurrentPlayable,
  SpotilocalDeckTiming,
  SpotilocalHistoryItem,
  SpotilocalPlayableItem,
  SpotilocalPlaybackSource,
  SpotilocalQueuedItem,
  SpotilocalQueueItem,
  SpotilocalTransition,
  SpotilocalTransitionCurves,
  SpotilocalTransitionEffects,
  SpotilocalTransitionKind,
  Track
} from '@shared/types/state'
import {
  buildQueueTransitionIn,
  buildUpcomingTransition,
  detectIncomingTransition,
  hasMixMetadata,
  measureCrossfadeMs,
  OutgoingTrackSnapshot,
  parseNumericMeta,
  queueTransitionEqual,
  transitionEqual
} from './transition'
import { isSafeSpotifyKey, isSyntheticTrack, spotifyImageToUrl } from './image-url'
import {
  clearTrackLinkAliases,
  getActiveTransitionRawTrackUris,
  getLinkedTrackUris,
  getPlayingTrackUris,
  getRequestedTrackUris,
  getTrackDurationMs,
  isExplicitV1AliasUri,
  setActiveTransitionRawTrackUris
} from './api-handlers'
import { extendedMetadataFetcher } from './extended-metadata'

// Upcoming and session-recent tracks are capped so the exposed payload stays bounded.
const QUEUE_LIMIT = 20
const PREVIOUS_LIMIT = 20
// Fallback timeout so an unresolvable track URI never wedges JSON/WS publishing.
const UNHEALTHY_FALLBACK_MS = 2_000
// Seeking by more than 2.5s within the same playbackId cancels an active transition.
const SEEK_CANCEL_TOLERANCE_MS = 2_500

const ownGet = <T>(record: Record<string, T>, key: string | undefined): T | undefined =>
  key && Object.hasOwn(record, key) ? record[key] : undefined

const ownString = (meta: Record<string, string> | undefined, key: string): string | undefined => {
  if (!meta || !Object.hasOwn(meta, key)) {
    return undefined
  }
  const value = (meta as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

const nonEmptyString = (meta: Record<string, string> | undefined, key: string): string | null => {
  const value = ownString(meta, key)
  return value && value.length > 0 ? value : null
}

const imagesEqual = (a?: Images | null, b?: Images | null): boolean =>
  (a?.small ?? null) === (b?.small ?? null) &&
  (a?.medium ?? null) === (b?.medium ?? null) &&
  (a?.large ?? null) === (b?.large ?? null)

const albumEqual = (a: SpotilocalAlbum | null, b: SpotilocalAlbum | null): boolean => {
  if (a === b) return true
  if (!a || !b) return false
  return a.uri === b.uri && a.name === b.name && imagesEqual(a.images, b.images)
}

const artistsEqual = (a: readonly SpotilocalAuthor[], b: readonly SpotilocalAuthor[]): boolean =>
  a.length === b.length &&
  a.every((artist, index) => artist.uri === b[index]?.uri && artist.name === b[index]?.name)

const extractMetadataImages = (meta: Record<string, string>): Images | null => {
  const small = spotifyImageToUrl(ownString(meta, 'image_small_url'))
  const medium = spotifyImageToUrl(ownString(meta, 'image_url'))
  const large = spotifyImageToUrl(ownString(meta, 'image_large_url'))
  if (!small && !medium && !large) {
    return null
  }
  return {
    small: small || medium || large,
    medium: medium || large || small,
    large: large || medium || small
  }
}

const parseExplicitFlag = (
  trackExplicit?: boolean,
  meta?: Record<string, string>
): boolean | null => {
  if (typeof trackExplicit === 'boolean') {
    return trackExplicit
  }
  const flag = ownString(meta, 'is_explicit')
  if (flag === 'true') return true
  if (flag === 'false') return false
  return null
}

export const normalizeTrackUid = (uid?: string, meta?: Record<string, string>): string | null => {
  if (typeof uid !== 'string' || !uid) {
    return null
  }
  const rawIteration = ownString(meta, 'iteration')
  const iteration = rawIteration ? rawIteration.trim() : ''
  if (iteration && iteration !== '0') {
    return `${uid}:${iteration}`
  }
  return uid
}

export const parsePlaybackSource = (
  provider?: string,
  meta?: Record<string, string>
): SpotilocalPlaybackSource => {
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (normalized === 'queue' || ownString(meta, 'is_queued') === 'true') {
    return 'queue'
  }
  if (normalized === 'autoplay') {
    return 'autoplay'
  }
  if (normalized === 'context' || normalized === 'unavailable') {
    return 'context'
  }
  return 'unknown'
}

export const isAdItem = (
  uri: string | undefined,
  meta?: Record<string, string>,
  provider?: string
): boolean =>
  Boolean(
    (typeof uri === 'string' && uri.startsWith('spotify:ad:')) ||
    provider === 'ad' ||
    ownString(meta, 'is_advertisement') === 'true'
  )

const extractMetadataArtists = (meta: Record<string, string>): Artist[] => {
  const indexed: Array<{ index: number; name: string; uri: string | null }> = []
  for (const [key, value] of Object.entries(meta)) {
    const match = /^artist_name:(\d+)$/.exec(key)
    if (match && typeof value === 'string' && value.trim()) {
      const idx = Number(match[1])
      const uriKey = `artist_uri:${match[1]}`
      const rawUri = ownString(meta, uriKey)
      const uri = rawUri && isSafeSpotifyKey(rawUri) ? rawUri : null
      indexed.push({ index: idx, name: value.trim(), uri })
    }
  }
  indexed.sort((a, b) => a.index - b.index)

  const rawPrimaryName = ownString(meta, 'artist_name')
  const primaryName = rawPrimaryName ? rawPrimaryName.trim() : ''
  const rawPrimaryUri = ownString(meta, 'artist_uri')
  const primaryUri = rawPrimaryUri && isSafeSpotifyKey(rawPrimaryUri) ? rawPrimaryUri : null

  if (primaryName && (indexed.length > 0 || primaryUri)) {
    return [
      { uri: primaryUri, name: primaryName },
      ...indexed.map(({ uri, name }) => ({ uri, name }))
    ]
  }
  if (indexed.length > 0) {
    return indexed.map(({ uri, name }) => ({ uri, name }))
  }

  const raw = ownString(meta, 'artist_names') || rawPrimaryName || ''
  if (!raw) {
    return []
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name, idx) => ({
      uri: idx === 0 && primaryUri ? primaryUri : null,
      name
    }))
}

const nonEmptyTrimmed = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed || null
}

const parseAuthorsListField = (rawAuthors: string): SpotilocalAuthor[] => {
  if (!rawAuthors) {
    return []
  }
  if (rawAuthors.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(rawAuthors)
      if (Array.isArray(parsed)) {
        const list: SpotilocalAuthor[] = []
        for (const item of parsed) {
          if (typeof item === 'string' && item.trim()) {
            list.push({ uri: null, name: item.trim() })
          } else if (item && typeof item === 'object' && !Array.isArray(item)) {
            const rec = item as Record<string, unknown>
            const name = nonEmptyTrimmed(rec.name)
            const uri = nonEmptyTrimmed(rec.uri)
            if (name) {
              list.push({ uri, name })
            }
          }
        }
        return list
      }
    } catch {
      // Fall through to comma-separated parsing.
    }
  }
  return rawAuthors
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((name) => ({ uri: null, name }))
}

const extractMetadataAuthors = (meta: Record<string, string>): SpotilocalAuthor[] => {
  const indexed: Array<{ index: number; name: string; uri: string | null }> = []
  for (const [key, value] of Object.entries(meta)) {
    const match = /^author_name:(\d+)$/.exec(key)
    if (match && typeof value === 'string' && value.trim()) {
      const idx = Number(match[1])
      const uriKey = `author_uri:${match[1]}`
      const uri = nonEmptyTrimmed(ownString(meta, uriKey))
      indexed.push({ index: idx, name: value.trim(), uri })
    }
  }
  indexed.sort((a, b) => a.index - b.index)

  const primaryName = nonEmptyTrimmed(ownString(meta, 'author_name')) ?? ''
  const primaryUri = nonEmptyTrimmed(ownString(meta, 'author_uri'))

  if (indexed.length > 0) {
    if (primaryName) {
      const first = indexed[0]
      if (first && first.index === 0 && first.name === primaryName) {
        return [
          { uri: primaryUri ?? first.uri, name: primaryName },
          ...indexed.slice(1).map(({ uri, name }) => ({ uri, name }))
        ]
      }
      return [
        { uri: primaryUri, name: primaryName },
        ...indexed.map(({ uri, name }) => ({ uri, name }))
      ]
    }
    return indexed.map(({ uri, name }) => ({ uri, name }))
  }

  const rawAuthors = nonEmptyTrimmed(ownString(meta, 'authors')) ?? ''
  const parsedAuthors = parseAuthorsListField(rawAuthors)
  // If `authors` lists multiple authors (e.g. co-authors) and no indexed `author_name:N` entries
  // were supplied, preserve the full multi-author list while attaching `author_uri` to the first
  // matching author when absent.
  if (parsedAuthors.length > 1) {
    if (
      primaryUri &&
      parsedAuthors[0].uri === null &&
      (!primaryName || parsedAuthors[0].name === primaryName)
    ) {
      return [{ uri: primaryUri, name: parsedAuthors[0].name }, ...parsedAuthors.slice(1)]
    }
    return parsedAuthors
  }

  if (primaryName) {
    if (primaryUri) {
      return [{ uri: primaryUri, name: primaryName }]
    }
    return primaryName
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((name) => ({ uri: null, name }))
  }

  if (parsedAuthors.length > 0) {
    if (primaryUri && parsedAuthors[0].uri === null) {
      return [{ uri: primaryUri, name: parsedAuthors[0].name }, ...parsedAuthors.slice(1)]
    }
    return parsedAuthors
  }

  return []
}

const isAudiobookChapter = (
  uri: string,
  epRecord: { type: 'episode' | 'chapter' } | undefined,
  meta: Record<string, string>
): boolean =>
  uri.startsWith('spotify:chapter:') ||
  epRecord?.type === 'chapter' ||
  ownString(meta, 'is_audiobook') === 'true' ||
  ownString(meta, 'is_audiobook_chapter') === 'true' ||
  ownString(meta, 'media_type')?.toLowerCase() === 'audiobook' ||
  ownString(meta, 'content_type')?.toLowerCase() === 'chapter'

const decodeLocalSegment = (segment?: string): string => {
  if (!segment) return ''
  try {
    return decodeURIComponent(segment.replace(/\+/g, ' ')).trim()
  } catch {
    return segment.replace(/\+/g, ' ').trim()
  }
}

// Spotify local-file URIs encode metadata directly:
// spotify:local:<artist>:<album>:<track>:<duration_seconds>
const parseLocalTrackUri = (
  uri: string
): { artist: string; album: string; name: string; durationMs: number | null } | null => {
  if (!uri.startsWith('spotify:local:')) {
    return null
  }
  const parts = uri.split(':')
  if (parts.length < 5) {
    return null
  }
  const artist = decodeLocalSegment(parts[2])
  const album = decodeLocalSegment(parts[3])
  const name = decodeLocalSegment(parts[4])
  const rawSeconds = parts.length >= 6 ? Number(parts[5]) : Number.NaN
  const durationMs =
    Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.round(rawSeconds * 1000) : null
  if (!name && !artist && !album) {
    return null
  }
  return { artist, album, name, durationMs }
}

const resolveItemDurationMs = (
  rawUri: string,
  track?: Track,
  meta?: Record<string, string>,
  fallbackMs?: number | null
): number | null => {
  const metaDur = parseNumericMeta(meta, 'duration')
  if (metaDur !== null && metaDur > 0) {
    return Math.round(metaDur)
  }
  const fromCache =
    getTrackDurationMs(track?.uri) ??
    getTrackDurationMs(rawUri) ??
    getTrackDurationMs(ownString(meta, 'requested_uri')) ??
    getTrackDurationMs(track?.linkedFromUri)
  if (fromCache !== null) {
    return fromCache
  }
  if (typeof fallbackMs === 'number' && Number.isFinite(fallbackMs) && fallbackMs > 0) {
    return Math.round(fallbackMs)
  }
  return null
}

const hasRealAlbum = (state: ApplicationState, track: Track | undefined): track is Track =>
  Boolean(track && !isSyntheticTrack(track) && ownGet(state.albumMap, track.albumUri))

const hasLiveAlbumArtwork = (state: ApplicationState, track: Track | undefined): track is Track =>
  Boolean(hasRealAlbum(state, track) && ownGet(state.imageUriUrlMap, track.albumUri))

const getDirectTrack = (state: ApplicationState, uri: string): Track | undefined => {
  const rawDirect = ownGet(state.trackMap, uri)
  if (!rawDirect || isSyntheticTrack(rawDirect)) {
    return undefined
  }
  // Accept exact direct tracks (`rawDirect.uri === uri`) or genuine legacy V1 `linked_from`
  // aliases (`isExplicitV1AliasUri(uri)`). Reject V2/history-inferred fallback aliases so
  // playing `requested_uri` directly never gets hijacked or pinned to another release.
  return rawDirect.uri === uri || (rawDirect.linkedFromUri === uri && isExplicitV1AliasUri(uri))
    ? rawDirect
    : undefined
}

// Prefer the direct playing URI whenever it has live album artwork so Spotilocal matches
// Spotify's Now Playing release (cover art, album, title, colors, canvas, and audio timelines).
// Fall back to `requested_uri` only when `playingUri` lacks live artwork (e.g. cold queue items,
// paused startup, or after the unhealthy fallback timeout if V2 metadata never arrives).
const lookupTrack = (
  state: ApplicationState,
  uri: string,
  meta?: Record<string, string>
): Track | undefined => {
  const direct = getDirectTrack(state, uri)
  if (hasLiveAlbumArtwork(state, direct)) {
    return direct
  }
  const requestedUri = ownString(meta, 'requested_uri')
  const rawRequested =
    requestedUri && requestedUri !== uri ? ownGet(state.trackMap, requestedUri) : undefined
  const requested = rawRequested && !isSyntheticTrack(rawRequested) ? rawRequested : undefined

  if (hasLiveAlbumArtwork(state, requested)) {
    return requested
  }
  if (hasRealAlbum(state, direct)) {
    return direct
  }
  if (hasRealAlbum(state, requested)) {
    return requested
  }
  return direct ?? requested
}

// Resolve track-specific artwork without letting a relinked `playingUri`'s `meta.image_url`
// contaminate a different release (`requested_uri`) that already has its own `album.images`.
const resolveTrackImages = (
  state: ApplicationState,
  rawUri: string,
  track: Track,
  meta?: Record<string, string>
): Images | null => {
  const metaAlbumUri = ownString(meta, 'album_uri')
  const metaAlbumMismatch = Boolean(metaAlbumUri && metaAlbumUri !== track.albumUri)
  const directTrackImages = ownGet(state.imageUriUrlMap, track.uri)
  if (directTrackImages && (rawUri !== track.uri || !metaAlbumMismatch)) {
    return directTrackImages
  }
  // Legacy V1 `linked_from`: `rawUri` is the source URI (`track.linkedFromUri`) while `track.uri`
  // is the canonical V1 track. Allow fallback only in that direction and when album_uri matches.
  if (rawUri !== track.uri && rawUri === track.linkedFromUri && !metaAlbumMismatch) {
    return ownGet(state.imageUriUrlMap, rawUri) ?? null
  }
  return null
}

// Symmetric explicitness lookup across the resolved track, direct/requested trackMap entries,
// any linked URIs observed in `player_state`, and `meta.is_explicit`.
const resolveLinkedExplicit = (
  state: ApplicationState,
  primaryUri: string,
  track?: Track,
  meta?: Record<string, string>
): boolean | null => {
  if (typeof track?.explicit === 'boolean') {
    return track.explicit
  }
  const candidateUris = new Set<string>([primaryUri])
  if (track?.uri) candidateUris.add(track.uri)
  if (track?.linkedFromUri) candidateUris.add(track.linkedFromUri)
  const requestedUri = ownString(meta, 'requested_uri')
  if (requestedUri) candidateUris.add(requestedUri)
  for (const linkedUri of getLinkedTrackUris(primaryUri)) {
    candidateUris.add(linkedUri)
  }
  if (track?.uri && track.uri !== primaryUri) {
    for (const linkedUri of getLinkedTrackUris(track.uri)) {
      candidateUris.add(linkedUri)
    }
  }
  for (const candidateUri of candidateUris) {
    const candidate = ownGet(state.trackMap, candidateUri)
    if (candidate && !isSyntheticTrack(candidate) && typeof candidate.explicit === 'boolean') {
      return candidate.explicit
    }
  }
  return parseExplicitFlag(undefined, meta)
}

const resolveCanvasUrl = (
  state: ApplicationState,
  uri: string,
  track?: Track,
  meta?: Record<string, string>,
  pinnedUri?: string
): string | null => {
  if (pinnedUri && ownGet(state.canvasMap, pinnedUri)?.url) {
    return ownGet(state.canvasMap, pinnedUri)!.url
  }
  if (track && ownGet(state.canvasMap, track.uri)?.url) {
    return ownGet(state.canvasMap, track.uri)!.url
  }
  if (track?.linkedFromUri && ownGet(state.canvasMap, track.linkedFromUri)?.url) {
    return ownGet(state.canvasMap, track.linkedFromUri)!.url
  }
  if (ownGet(state.canvasMap, uri)?.url) {
    return ownGet(state.canvasMap, uri)!.url
  }
  const requestedUri = ownString(meta, 'requested_uri')
  if (requestedUri && ownGet(state.canvasMap, requestedUri)?.url) {
    return ownGet(state.canvasMap, requestedUri)!.url
  }
  for (const linkedUri of getLinkedTrackUris(pinnedUri ?? track?.uri ?? uri)) {
    if (ownGet(state.canvasMap, linkedUri)?.url) {
      return ownGet(state.canvasMap, linkedUri)!.url
    }
  }
  return null
}

const resolveChapterFromState = (
  state: ApplicationState,
  uri: string,
  meta: Record<string, string>,
  itemImages: Images | null,
  fallbackDurationMs: number | null,
  defaultName: string | null
): SpotilocalPlayableItem | null => {
  const ep = ownGet(state.episodeMap, uri)
  const name = ep?.name || nonEmptyString(meta, 'title') || defaultName
  if (!name) {
    return null
  }
  const metaAuthors = extractMetadataAuthors(meta)
  const authors =
    ep && ep.authors.length > 0
      ? ep.authors
      : metaAuthors.length > 0
        ? metaAuthors
        : extractMetadataArtists(meta)
  const durationMs = resolveItemDurationMs(
    uri,
    undefined,
    meta,
    ep?.durationMs ?? fallbackDurationMs
  )
  return {
    type: 'chapter',
    uri,
    name,
    durationMs,
    isExplicit: parseExplicitFlag(ep?.explicit, meta),
    images: itemImages ?? ep?.images ?? null,
    audiobook: {
      uri:
        nonEmptyTrimmed(ep?.containerUri) ||
        nonEmptyTrimmed(ownString(meta, 'audiobook_uri')) ||
        nonEmptyTrimmed(ownString(meta, 'album_uri')) ||
        nonEmptyTrimmed(ownString(meta, 'show_uri')) ||
        nonEmptyTrimmed(ownString(meta, 'context_uri')) ||
        null,
      name:
        nonEmptyTrimmed(ep?.containerName) ||
        nonEmptyTrimmed(ownString(meta, 'audiobook_title')) ||
        nonEmptyTrimmed(ownString(meta, 'album_title')) ||
        nonEmptyTrimmed(ownString(meta, 'show_name')) ||
        '',
      authors,
      images: ep?.containerImages ?? null
    }
  }
}

const resolveEpisodeFromState = (
  state: ApplicationState,
  uri: string,
  meta: Record<string, string>,
  itemImages: Images | null,
  fallbackDurationMs: number | null,
  defaultName: string | null
): SpotilocalPlayableItem | null => {
  const ep = ownGet(state.episodeMap, uri)
  const name = ep?.name || nonEmptyString(meta, 'title') || defaultName
  if (!name) {
    return null
  }
  const durationMs = resolveItemDurationMs(
    uri,
    undefined,
    meta,
    ep?.durationMs ?? fallbackDurationMs
  )
  return {
    type: 'episode',
    uri,
    name,
    durationMs,
    isExplicit: parseExplicitFlag(ep?.explicit, meta),
    images: itemImages ?? ep?.images ?? null,
    show: {
      uri:
        nonEmptyTrimmed(ep?.containerUri) ||
        nonEmptyTrimmed(ownString(meta, 'album_uri')) ||
        nonEmptyTrimmed(ownString(meta, 'show_uri')) ||
        null,
      name:
        nonEmptyTrimmed(ep?.containerName) ||
        nonEmptyTrimmed(ownString(meta, 'album_title')) ||
        nonEmptyTrimmed(ownString(meta, 'show_name')) ||
        '',
      publisher:
        nonEmptyTrimmed(ep?.publisher) || nonEmptyTrimmed(ownString(meta, 'artist_name')) || null,
      images: ep?.containerImages ?? null
    }
  }
}

const resolveCurrent = (state: ApplicationState): SpotilocalCurrent | null => {
  const uri = state.currentTrackUri
  if (!isSafeSpotifyKey(uri)) {
    return null
  }

  const meta = state.currentTrackMetadata || {}
  const itemImages = ownGet(state.imageUriUrlMap, uri) ?? extractMetadataImages(meta)
  const uid = normalizeTrackUid(state.currentTrackUid, meta)
  const source = parsePlaybackSource(state.currentTrackProvider, meta)
  const playbackId = state.currentPlaybackId ?? null
  const fallbackDurationMs =
    state.currentTrackMetaDurationMs ?? (state.rawDurationMs > 0 ? state.rawDurationMs : null)

  // 1. Ad
  if (isAdItem(uri, meta, state.currentTrackProvider)) {
    pinnedTrack = null
    return {
      type: 'ad',
      uri,
      name: nonEmptyString(meta, 'title'),
      images: itemImages,
      playbackId,
      uid
    }
  }

  const epRecord = ownGet(state.episodeMap, uri)

  // 2. Audiobook chapter
  if (isAudiobookChapter(uri, epRecord, meta)) {
    pinnedTrack = null
    const chapter = resolveChapterFromState(
      state,
      uri,
      meta,
      itemImages,
      fallbackDurationMs,
      'Unknown Chapter'
    )!
    return { ...chapter, uid, source, playbackId }
  }

  // 3. Podcast episode
  if (uri.startsWith('spotify:episode:')) {
    pinnedTrack = null
    const episode = resolveEpisodeFromState(
      state,
      uri,
      meta,
      itemImages,
      fallbackDurationMs,
      'Unknown Episode'
    )!
    return { ...episode, uid, source, playbackId }
  }

  // 4. Track or Local file
  const isLocal = uri.startsWith('spotify:local:') || ownString(meta, 'is_local') === 'true'
  if (uri.startsWith('spotify:track:') || isLocal) {
    const requestedUri = ownString(meta, 'requested_uri')
    const playbackKey = makePlaybackKey(state.currentPlaybackId, uri, requestedUri)
    if (!isLocal && pinnedTrack && pinnedTrack.playbackKey === playbackKey) {
      const latestTrack = lookupTrack(state, uri, meta)
      if (pinnedTrack.explicit === null) {
        const nextExplicit = resolveLinkedExplicit(state, uri, latestTrack, meta)
        if (nextExplicit !== null) {
          pinnedTrack.explicit = nextExplicit
        }
      }
      if (pinnedTrack.durationMs === null) {
        const nextDur = resolveItemDurationMs(uri, latestTrack, meta, fallbackDurationMs)
        if (nextDur !== null) {
          pinnedTrack.durationMs = nextDur
        }
      }
      return {
        type: 'track',
        uri: pinnedTrack.uri,
        name: pinnedTrack.name,
        durationMs: pinnedTrack.durationMs,
        isLocal: false,
        isExplicit: pinnedTrack.explicit,
        canvas: resolveCanvasUrl(state, uri, latestTrack, meta, pinnedTrack.uri),
        images: pinnedTrack.images,
        album: pinnedTrack.album,
        artists: pinnedTrack.artists,
        uid,
        source,
        playbackId
      }
    }

    pinnedTrack = null
    const isRelinkedTrack =
      !isLocal &&
      uri.startsWith('spotify:track:') &&
      isSafeSpotifyKey(requestedUri) &&
      requestedUri.startsWith('spotify:track:') &&
      requestedUri !== uri
    const directTrack = getDirectTrack(state, uri)
    const isActivePlayback = state.rawIsPlaying || state.rawIsBuffering
    const alreadyExposedCurrentPlay = Boolean(
      state.current &&
      state.resolvedForTrackUri === uri &&
      (!state.currentPlaybackId || state.current.playbackId === state.currentPlaybackId)
    )
    // Mirror Spotify Web Player: when starting a cold relinked track whose `playingUri` lacks live
    // artwork, wait via the standard `isStateHealthy` / 2s `UNHEALTHY_FALLBACK_MS` gate for
    // `decorateContextTracks(playingUri)` rather than emitting stale `requested_uri` artwork first.
    // Keep holding through initial `is_buffering: true` frames, release immediately if paused/stopped,
    // and never re-enter the hold once the current play was already exposed (e.g. paused -> play).
    if (
      isRelinkedTrack &&
      !hasLiveAlbumArtwork(state, directTrack) &&
      isActivePlayback &&
      !alreadyExposedCurrentPlay &&
      unhealthyTimedOutUri !== uri
    ) {
      return null
    }

    const track = lookupTrack(state, uri, meta)
    const album = track ? ownGet(state.albumMap, track.albumUri) : undefined

    if (track && album) {
      const artists = track.artistUris
        .map((artistUri) => ownGet(state.artistMap, artistUri))
        .filter((artist): artist is Artist => Boolean(artist))

      const trackImages = resolveTrackImages(state, uri, track, meta)
      const albumImages = ownGet(state.imageUriUrlMap, album.uri) ?? null
      const resolvedAlbum: SpotilocalAlbum = {
        uri: album.uri,
        name: album.name,
        images: albumImages
      }
      const explicit = resolveLinkedExplicit(state, uri, track, meta)
      const durationMs = resolveItemDurationMs(uri, track, meta, fallbackDurationMs)

      // Snapshot the resolved track identity once the direct playing track (or legacy V1
      // `linked_from` alias) has live album artwork and artists so a later `meta.image_url`
      // frame never mutates `current.images` mid-playback. Never pin a `requested_uri` fallback
      // so a late `playingUri` V2 response can still upgrade `current` cleanly.
      const isDirectPlayingTrack =
        track.uri === uri || (track.linkedFromUri === uri && isExplicitV1AliasUri(uri))
      if (
        !isLocal &&
        isDirectPlayingTrack &&
        albumImages !== null &&
        (artists.length > 0 || track.artistUris.length === 0)
      ) {
        pinnedTrack = {
          playbackKey,
          uri: track.uri,
          name: track.name,
          durationMs,
          explicit,
          images: trackImages ? { ...trackImages } : null,
          album: {
            uri: resolvedAlbum.uri,
            name: resolvedAlbum.name,
            images: { ...albumImages }
          },
          artists: artists.map((artist) => ({ ...artist }))
        }
      }

      return {
        type: 'track',
        uri: track.uri,
        name: track.name,
        durationMs,
        isLocal,
        isExplicit: explicit,
        canvas: resolveCanvasUrl(state, uri, track, meta),
        // Strictly track-specific artwork (no auto-fallback from album.images).
        images: trackImages,
        album: resolvedAlbum,
        artists,
        uid,
        source,
        playbackId
      }
    }

    // Zero-network fallback for local files (#5) or tracks whose metadata arrived before track fetch
    const localFromUri = isLocal ? parseLocalTrackUri(uri) : null
    const fallbackName = nonEmptyString(meta, 'title') || localFromUri?.name || ''
    if (fallbackName) {
      const metaArtists = extractMetadataArtists(meta)
      const fallbackArtists: Artist[] = metaArtists.length
        ? metaArtists
        : localFromUri?.artist
          ? [{ uri: null, name: localFromUri.artist }]
          : []
      const durationMs = resolveItemDurationMs(
        uri,
        undefined,
        meta,
        fallbackDurationMs ?? localFromUri?.durationMs ?? null
      )
      return {
        type: 'track',
        uri,
        name: fallbackName,
        durationMs,
        isLocal,
        isExplicit: parseExplicitFlag(undefined, meta),
        canvas: resolveCanvasUrl(state, uri, undefined, meta),
        images: itemImages,
        album: {
          uri: nonEmptyString(meta, 'album_uri'),
          name: nonEmptyString(meta, 'album_title') || localFromUri?.album || '',
          images: null
        },
        artists: fallbackArtists,
        uid,
        source,
        playbackId
      }
    }

    return null
  }

  // 5. Unknown Spotify entity URI
  pinnedTrack = null
  return {
    type: 'unknown',
    uri,
    name: nonEmptyString(meta, 'title'),
    subtitle: nonEmptyString(meta, 'artist_name') || nonEmptyString(meta, 'album_title'),
    durationMs: resolveItemDurationMs(uri, undefined, meta, fallbackDurationMs),
    images: itemImages,
    uid,
    source,
    playbackId
  }
}

const playableItemEqual = (a: SpotilocalPlayableItem, b: SpotilocalPlayableItem): boolean => {
  if (a === b) return true
  if (
    a.type !== b.type ||
    a.uri !== b.uri ||
    a.name !== b.name ||
    a.durationMs !== b.durationMs ||
    !imagesEqual(a.images, b.images)
  ) {
    return false
  }
  switch (a.type) {
    case 'track': {
      const bt = b as typeof a
      return (
        a.isLocal === bt.isLocal &&
        a.isExplicit === bt.isExplicit &&
        a.canvas === bt.canvas &&
        albumEqual(a.album, bt.album) &&
        artistsEqual(a.artists, bt.artists)
      )
    }
    case 'episode': {
      const be = b as typeof a
      return (
        a.isExplicit === be.isExplicit &&
        a.show.uri === be.show.uri &&
        a.show.name === be.show.name &&
        a.show.publisher === be.show.publisher &&
        imagesEqual(a.show.images, be.show.images)
      )
    }
    case 'chapter': {
      const bc = b as typeof a
      return (
        a.isExplicit === bc.isExplicit &&
        a.audiobook.uri === bc.audiobook.uri &&
        a.audiobook.name === bc.audiobook.name &&
        artistsEqual(a.audiobook.authors, bc.audiobook.authors) &&
        imagesEqual(a.audiobook.images, bc.audiobook.images)
      )
    }
    case 'unknown':
      return a.subtitle === (b as typeof a).subtitle
  }
}

const queuedItemEqual = (a: SpotilocalQueuedItem, b: SpotilocalQueuedItem): boolean =>
  a === b || (a.uid === b.uid && a.source === b.source && playableItemEqual(a, b))

const currentEqual = (a: SpotilocalCurrent | null, b: SpotilocalCurrent | null): boolean => {
  if (a === b) return true
  if (!a || !b || a.type !== b.type) return false
  if (a.type === 'ad') {
    const ba = b as typeof a
    return (
      a.uri === ba.uri &&
      a.name === ba.name &&
      a.playbackId === ba.playbackId &&
      a.uid === ba.uid &&
      imagesEqual(a.images, ba.images)
    )
  }
  const bp = b as SpotilocalCurrentPlayable
  return a.playbackId === bp.playbackId && queuedItemEqual(a, bp)
}

const currentToHistoryItem = (
  item: SpotilocalCurrent,
  playedAt: number
): SpotilocalHistoryItem | null => {
  if (item.type === 'ad' || !item.name) {
    return null
  }
  return {
    ...item,
    playedAt
  }
}

// Resolve a captured ContextTrack into a full discriminated SpotilocalQueuedItem without any
// network round-trip: prefer the store maps, fall back to loose ContextTrack.metadata.
const resolveQueuedItem = (
  state: ApplicationState,
  context: ContextTrack
): SpotilocalQueuedItem | null => {
  if (!isSafeSpotifyKey(context.uri)) {
    return null
  }
  const meta = context.metadata || {}
  const uid = normalizeTrackUid(context.uid, meta)
  const source = parsePlaybackSource(context.provider, meta)
  const epRecord = ownGet(state.episodeMap, context.uri)

  // 1. Chapter
  if (isAudiobookChapter(context.uri, epRecord, meta)) {
    const itemImages = ownGet(state.imageUriUrlMap, context.uri) ?? extractMetadataImages(meta)
    const chapter = resolveChapterFromState(state, context.uri, meta, itemImages, null, null)
    return chapter ? { ...chapter, uid, source } : null
  }

  // 2. Episode
  if (context.uri.startsWith('spotify:episode:')) {
    const itemImages = ownGet(state.imageUriUrlMap, context.uri) ?? extractMetadataImages(meta)
    const episode = resolveEpisodeFromState(state, context.uri, meta, itemImages, null, null)
    return episode ? { ...episode, uid, source } : null
  }

  // 3. Track / Local file
  const isLocal = context.uri.startsWith('spotify:local:') || ownString(meta, 'is_local') === 'true'
  if (context.uri.startsWith('spotify:track:') || isLocal) {
    const track = lookupTrack(state, context.uri, meta)
    const albumRecord = track ? ownGet(state.albumMap, track.albumUri) : undefined
    const localFromUri = isLocal ? parseLocalTrackUri(context.uri) : null
    const name = track?.name || nonEmptyString(meta, 'title') || localFromUri?.name || ''
    if (!name) {
      return null
    }

    const resolvedArtists: Artist[] = track
      ? track.artistUris
          .map((artistUri) => ownGet(state.artistMap, artistUri))
          .filter((artist): artist is Artist => Boolean(artist))
      : []
    const metaArtists = extractMetadataArtists(meta)
    const artists: Artist[] = resolvedArtists.length
      ? resolvedArtists
      : metaArtists.length
        ? metaArtists
        : localFromUri?.artist
          ? [{ uri: null, name: localFromUri.artist }]
          : []

    const album: SpotilocalAlbum = albumRecord
      ? {
          uri: albumRecord.uri,
          name: albumRecord.name,
          images: ownGet(state.imageUriUrlMap, albumRecord.uri) ?? null
        }
      : {
          uri: nonEmptyString(meta, 'album_uri'),
          name: nonEmptyString(meta, 'album_title') || localFromUri?.album || '',
          images: null
        }

    // Keep item-level artwork distinct from album.images (symmetrical with `current`),
    // and avoid pulling `playingUri`'s release artwork onto a different `requested_uri` track.
    const metaAlbumUri = nonEmptyString(meta, 'album_uri')
    const canUseMetaImages =
      !track ||
      ((context.uri === track.uri || context.uri === track.linkedFromUri) &&
        (!metaAlbumUri || metaAlbumUri === track.albumUri))
    const itemImages = track
      ? (resolveTrackImages(state, context.uri, track, meta) ??
        (canUseMetaImages ? extractMetadataImages(meta) : null))
      : (ownGet(state.imageUriUrlMap, context.uri) ?? extractMetadataImages(meta))

    const exposedUri = track?.uri ?? context.uri
    const durationMs = resolveItemDurationMs(
      context.uri,
      track,
      meta,
      localFromUri?.durationMs ?? null
    )

    return {
      type: 'track',
      uri: exposedUri,
      name,
      durationMs,
      isLocal,
      isExplicit: resolveLinkedExplicit(state, context.uri, track, meta),
      canvas: resolveCanvasUrl(state, context.uri, track, meta),
      images: itemImages,
      album,
      artists,
      uid,
      source
    }
  }

  // 4. Unknown entity
  const title = nonEmptyString(meta, 'title')
  if (!title) {
    return null
  }
  const itemImages = ownGet(state.imageUriUrlMap, context.uri) ?? extractMetadataImages(meta)
  return {
    type: 'unknown',
    uri: context.uri,
    name: title,
    subtitle: nonEmptyString(meta, 'artist_name') || nonEmptyString(meta, 'album_title'),
    durationMs: resolveItemDurationMs(context.uri, undefined, meta, null),
    images: itemImages,
    uid,
    source
  }
}

const isNonAudibleQueueMarker = (
  context: ContextTrack,
  repeatMode: ApplicationState['repeatMode']
): boolean => {
  const meta = context.metadata
  if (ownString(meta, 'hidden') === 'true' || ownString(meta, 'removed') === 'true') {
    return true
  }
  if (Array.isArray(context.removed) && context.removed.length > 0) {
    return true
  }
  if (context.uri.startsWith('spotify:meta:')) {
    return true
  }
  if (
    context.uri === 'spotify:delimiter' &&
    (repeatMode === 'context' || ownString(meta, 'hidden') === 'true')
  ) {
    return true
  }
  return false
}

const resolveQueueWithRawMeta = (
  state: ApplicationState,
  currentItem: SpotilocalCurrent | null
): {
  items: SpotilocalQueueItem[]
  headItem?: SpotilocalQueuedItem
  headMetadata?: Record<string, string>
} => {
  const tracks = state.queueNextTracks
  if (!tracks || tracks.length === 0) {
    return { items: [] }
  }

  const resolvedEntries: Array<{
    base: SpotilocalQueuedItem
    effectiveIndex: number
    metadata?: Record<string, string>
  }> = []

  let effectiveIndex = 0
  for (let rawIndex = 0; rawIndex < tracks.length; rawIndex++) {
    const context = tracks[rawIndex]
    if (!context || !isSafeSpotifyKey(context.uri)) {
      continue
    }
    // Non-audible markers: skip without incrementing effectiveIndex so wrap-around adjacency is preserved.
    if (isNonAudibleQueueMarker(context, state.repeatMode)) {
      continue
    }
    const meta = context.metadata
    // Omitted audible items (end-of-context delimiter, ads, interruptions, hidden_in_queue):
    // omit from exposed queue AND increment effectiveIndex so transitions never skip over them.
    if (
      context.uri === 'spotify:delimiter' ||
      context.provider === 'interruption' ||
      ownString(meta, 'hidden_in_queue') === 'true' ||
      isAdItem(context.uri, meta, context.provider)
    ) {
      effectiveIndex += 1
      continue
    }
    const base = resolveQueuedItem(state, context)
    // Omit transient unresolved skeleton entries (`!base || !base.name`), incrementing effectiveIndex.
    if (!base || !base.name) {
      effectiveIndex += 1
      continue
    }
    resolvedEntries.push({ base, effectiveIndex, metadata: context.metadata })
    effectiveIndex += 1
    if (resolvedEntries.length >= QUEUE_LIMIT) {
      break
    }
  }

  // Only treat resolvedEntries[0] as the immediate next track when effectiveIndex === 0.
  const isImmediateHead = resolvedEntries[0]?.effectiveIndex === 0
  const headItem = isImmediateHead ? resolvedEntries[0].base : undefined
  const headMetadata = isImmediateHead ? resolvedEntries[0].metadata : undefined
  const isMixContext = hasMixMetadata(state.currentTrackMetadata) || hasMixMetadata(headMetadata)
  const inferredCrossfadeMs =
    isMixContext || !currentItem || currentItem.type !== 'track' || currentItem.isLocal
      ? null
      : measureCrossfadeMs(state.rawDurationMs, state.currentTrackMetaDurationMs)

  const items: SpotilocalQueueItem[] = resolvedEntries.map((entry, idx) => {
    const isHead = idx === 0
    const prevEntry = idx > 0 ? resolvedEntries[idx - 1] : undefined
    const isAdjacent = isHead
      ? entry.effectiveIndex === 0
      : entry.effectiveIndex === prevEntry!.effectiveIndex + 1

    const transitionIn = isAdjacent
      ? buildQueueTransitionIn({
          isHead,
          prevItem: isHead ? currentItem : prevEntry!.base,
          currItem: entry.base,
          prevMetadata: isHead ? state.currentTrackMetadata : prevEntry!.metadata,
          currMetadata: entry.metadata,
          currentDurationMs: state.rawDurationMs,
          inferredCrossfadeMs,
          repeatMode: state.repeatMode,
          isTransitionPreview: state.rawIsTransitionPreview
        })
      : null

    const candidate: SpotilocalQueueItem = {
      ...entry.base,
      transitionIn
    }
    // Reuse unchanged SpotilocalQueueItem references so `?queue=N` clients get zero patches
    // when only items past index N change.
    const prevAtIdx = state.queue[idx]
    return prevAtIdx && queueItemEqual(prevAtIdx, candidate) ? prevAtIdx : candidate
  })

  return { items, headItem, headMetadata }
}

const historyItemEqual = (a: SpotilocalHistoryItem, b: SpotilocalHistoryItem): boolean =>
  a === b || (a.playedAt === b.playedAt && currentEqual(a, b))

const historyEqual = (a: SpotilocalHistoryItem[], b: SpotilocalHistoryItem[]): boolean =>
  a.length === b.length && a.every((entry, index) => historyItemEqual(entry, b[index]))

const enrichPreviousItem = (
  state: ApplicationState,
  item: SpotilocalHistoryItem
): SpotilocalHistoryItem => {
  if (item.type !== 'track' || item.isLocal) {
    return item
  }
  const track = getDirectTrack(state, item.uri)
  const album = track ? ownGet(state.albumMap, track.albumUri) : undefined
  const canvas = resolveCanvasUrl(state, item.uri, track, undefined, item.uri) ?? item.canvas
  const linkedExplicit =
    item.isExplicit === null ? resolveLinkedExplicit(state, item.uri, track) : item.isExplicit
  const durationMs = item.durationMs ?? resolveItemDurationMs(item.uri, track, undefined, null)

  if (!track || !album) {
    if (
      canvas === item.canvas &&
      linkedExplicit === item.isExplicit &&
      durationMs === item.durationMs
    ) {
      return item
    }
    return { ...item, canvas, isExplicit: linkedExplicit, durationMs }
  }
  // If `previous[]` already captured a complete track with album artwork (e.g. a pinned
  // release), never retroactively flip its URI/album/artwork or inject a late `meta.image_url`
  // override when track metadata updates — only apply additive enrichments (`canvas`,
  // `isExplicit`, `durationMs`, and empty `artists`).
  if (item.album.images) {
    const nextArtists =
      item.artists.length > 0
        ? item.artists
        : track.uri === item.uri
          ? track.artistUris
              .map((artistUri) => ownGet(state.artistMap, artistUri))
              .filter((artist): artist is Artist => Boolean(artist))
          : item.artists
    if (
      canvas === item.canvas &&
      linkedExplicit === item.isExplicit &&
      durationMs === item.durationMs &&
      artistsEqual(nextArtists, item.artists)
    ) {
      return item
    }
    return {
      ...item,
      canvas,
      isExplicit: linkedExplicit,
      durationMs,
      artists: nextArtists
    }
  }
  const artists = track.artistUris
    .map((artistUri) => ownGet(state.artistMap, artistUri))
    .filter((artist): artist is Artist => Boolean(artist))
  const enriched: SpotilocalHistoryItem = {
    type: 'track',
    uri: track.uri,
    name: track.name,
    durationMs,
    isLocal: false,
    isExplicit: linkedExplicit,
    canvas,
    images: resolveTrackImages(state, item.uri, track) ?? item.images,
    album: {
      uri: album.uri,
      name: album.name,
      images: ownGet(state.imageUriUrlMap, album.uri) ?? item.album.images ?? null
    },
    artists: artists.length > 0 ? artists : item.artists,
    uid: item.uid,
    source: item.source,
    playbackId: item.playbackId,
    playedAt: item.playedAt
  }
  return historyItemEqual(item, enriched) ? item : enriched
}

const queueItemEqual = (a: SpotilocalQueueItem, b: SpotilocalQueueItem): boolean =>
  queuedItemEqual(a, b) && queueTransitionEqual(a.transitionIn, b.transitionIn)

const queueEqual = (a: SpotilocalQueueItem[], b: SpotilocalQueueItem[]): boolean =>
  a.length === b.length && a.every((entry, index) => queueItemEqual(entry, b[index]))

// --- Active transition & history tracking state ---

type ActiveTransitionController = {
  playbackId?: string
  trackUri: string
  fromRawTrackUri?: string
  kind: SpotilocalTransitionKind
  durationMs: number
  handoffMs: number
  curves: SpotilocalTransitionCurves | null
  effects: SpotilocalTransitionEffects | null
  from: SpotilocalCurrentPlayable
  to: SpotilocalCurrentPlayable | null
  fromTiming: SpotilocalDeckTiming
  toTiming: SpotilocalDeckTiming
  elapsedMs: number
  anchorAt: number
  serverAnchorAt?: number
  metadata?: Record<string, string>
  metaDurationMs?: number
  isPaused: boolean
  isPreview: boolean
}

type PinnedTrackIdentity = {
  playbackKey: string
  uri: string
  name: string
  durationMs: number | null
  explicit: boolean | null
  images: Images | null
  album: SpotilocalAlbum
  artists: Artist[]
}

let activeTransition: ActiveTransitionController | null = null
let pinnedTrack: PinnedTrackIdentity | null = null
let endTimer: ReturnType<typeof setTimeout> | null = null
let unhealthyFallbackTimer: ReturnType<typeof setTimeout> | null = null
let unhealthyFallbackUri: string | undefined
let unhealthyTimedOutUri: string | undefined
let lastCommittedOutgoing: OutgoingTrackSnapshot | null = null
let lastPreviewOutgoing: OutgoingTrackSnapshot | null = null
let completedTransitionKey: string | undefined
let lastExposedCurrent: SpotilocalCurrent | null = null
let lastExposedRawUri: string | undefined
let lastExposedPlayedAt = 0
let isResolving = false

export { getActiveTransitionRawTrackUris }

const syncActiveTransitionRawUris = () => {
  setActiveTransitionRawTrackUris(
    activeTransition && activeTransition.to
      ? {
          fromExposedUri: activeTransition.from.uri,
          fromRawTrackUri: activeTransition.fromRawTrackUri,
          toExposedUri: activeTransition.to.uri,
          toRawTrackUri: activeTransition.trackUri
        }
      : null
  )
}

const makePlaybackKey = (
  playbackId: string | undefined,
  trackUri: string,
  requestedUri?: string
): string => (playbackId ? `${playbackId}|${trackUri}` : `|${trackUri}|${requestedUri ?? ''}`)

const clearTransitionTimers = () => {
  if (endTimer !== null) {
    clearTimeout(endTimer)
    endTimer = null
  }
}

const clearUnhealthyTimer = () => {
  if (unhealthyFallbackTimer !== null) {
    clearTimeout(unhealthyFallbackTimer)
    unhealthyFallbackTimer = null
  }
  unhealthyFallbackUri = undefined
}

const armTransitionTimer = (ctrl: ActiveTransitionController) => {
  clearTransitionTimers()
  if (ctrl.isPaused) {
    return
  }

  const remainingToEnd = Math.max(0, ctrl.durationMs - ctrl.elapsedMs)
  endTimer = setTimeout(() => {
    endTimer = null
    if (activeTransition !== ctrl) {
      return
    }
    completedTransitionKey = makePlaybackKey(ctrl.playbackId, ctrl.trackUri)
    activeTransition = null
    clearTransitionTimers()
    resolveCurrentState(applicationStore.getState())
  }, remainingToEnd)
  endTimer.unref?.()
}

export const resetTransitionState = () => {
  clearTransitionTimers()
  clearUnhealthyTimer()
  activeTransition = null
  syncActiveTransitionRawUris()
  lastCommittedOutgoing = null
  lastPreviewOutgoing = null
  completedTransitionKey = undefined
  unhealthyTimedOutUri = undefined
  if (applicationStore.getState().transition !== null) {
    isResolving = true
    try {
      applicationStore.setState({ transition: null })
    } finally {
      isResolving = false
    }
  }
}

export const resetPreviousTracker = () => {
  lastExposedCurrent = null
  lastExposedRawUri = undefined
  lastExposedPlayedAt = 0
}

/**
 * Atomically clear all playback, transition, queue, context, and device state on logout
 * and publish the clean logged-out snapshot to WS/JSON/file exporters before re-arming
 * the healthy-state gate for the next login.
 */
export const resetPlaybackState = () => {
  clearTransitionTimers()
  clearUnhealthyTimer()
  activeTransition = null
  syncActiveTransitionRawUris()
  pinnedTrack = null
  lastCommittedOutgoing = null
  lastPreviewOutgoing = null
  completedTransitionKey = undefined
  unhealthyTimedOutUri = undefined
  resetPreviousTracker()
  const prevState = applicationStore.getState()
  // Retain metadata entries referenced by saved playbackHistory so logging out
  // never orphans history entries or overwrites Spotilocal_History.* with empty data.
  const retainedTrackMap: ApplicationState['trackMap'] = {}
  const retainedAlbumMap: ApplicationState['albumMap'] = {}
  const retainedArtistMap: ApplicationState['artistMap'] = {}
  const retainTrackDeps = (t: Track) => {
    const album = ownGet(prevState.albumMap, t.albumUri)
    if (album) {
      retainedAlbumMap[t.albumUri] = album
    }
    for (const artistUri of t.artistUris) {
      const artist = ownGet(prevState.artistMap, artistUri)
      if (artist) {
        retainedArtistMap[artistUri] = artist
      }
    }
  }
  for (const entry of prevState.playbackHistory) {
    const rawDirectTrack = ownGet(prevState.trackMap, entry.trackUri)
    const directTrack =
      rawDirectTrack && !isSyntheticTrack(rawDirectTrack) ? rawDirectTrack : undefined
    if (directTrack) {
      retainedTrackMap[entry.trackUri] = directTrack
      retainTrackDeps(directTrack)
      if (directTrack.uri !== entry.trackUri && !Object.hasOwn(retainedTrackMap, directTrack.uri)) {
        const directOwn = ownGet(prevState.trackMap, directTrack.uri)
        const preferredDirect = directOwn && !isSyntheticTrack(directOwn) ? directOwn : directTrack
        retainedTrackMap[directTrack.uri] = preferredDirect
        if (preferredDirect !== directTrack) {
          retainTrackDeps(preferredDirect)
        }
      }
      if (directTrack.linkedFromUri && directTrack.linkedFromUri !== directTrack.uri) {
        const rawLinked = ownGet(prevState.trackMap, directTrack.linkedFromUri)
        const linkedTrack = rawLinked && !isSyntheticTrack(rawLinked) ? rawLinked : undefined
        if (!Object.hasOwn(retainedTrackMap, directTrack.linkedFromUri)) {
          retainedTrackMap[directTrack.linkedFromUri] = linkedTrack ?? directTrack
          if (linkedTrack) {
            retainTrackDeps(linkedTrack)
          }
        }
      }
    }
    // Retain linked counterparts (e.g. `requested_uri` when history recorded a fast-skipped `playingUri`
    // before V2 landed, or `playingUri` when history recorded `requested_uri`), preferring the most
    // recently observed link first. Always upgrade missing or synthetic `entry.trackUri` entries
    // even if `linkedUri` was already retained by an earlier history entry.
    const orderedLinkedUris = [
      ...getRequestedTrackUris(entry.trackUri),
      ...getPlayingTrackUris(entry.trackUri)
    ]
    for (const linkedUri of orderedLinkedUris) {
      const rawCounterpart = ownGet(prevState.trackMap, linkedUri)
      if (rawCounterpart && !isSyntheticTrack(rawCounterpart)) {
        if (!directTrack && !Object.hasOwn(retainedTrackMap, entry.trackUri)) {
          retainedTrackMap[entry.trackUri] = rawCounterpart
        }
        if (!Object.hasOwn(retainedTrackMap, linkedUri)) {
          retainedTrackMap[linkedUri] = rawCounterpart
          retainTrackDeps(rawCounterpart)
        }
      }
    }
    if (rawDirectTrack && !directTrack && !Object.hasOwn(retainedTrackMap, entry.trackUri)) {
      retainedTrackMap[entry.trackUri] = rawDirectTrack
      retainTrackDeps(rawDirectTrack)
    }
  }
  clearTrackLinkAliases(retainedTrackMap)
  // Wipe token, abort active fetches, cancel timers, and clear extended-metadata cache BEFORE publishing logged-out snapshot.
  extendedMetadataFetcher.resetSession({ wipeToken: true })
  isResolving = true
  try {
    applicationStore.setState({
      isLoggedIn: false,
      isStateHealthy: true,
      isPlaying: false,
      rawIsPlaying: false,
      rawIsBuffering: false,
      isTransitionPreview: false,
      rawIsTransitionPreview: false,
      shuffleMode: 'off',
      repeatMode: 'off',
      positionMs: 0,
      rawPositionMs: 0,
      durationMs: 0,
      rawDurationMs: 0,
      playbackSpeed: 0,
      rawPlaybackSpeed: 0,
      systemClockOffset: 0,
      serverLastUpdatedAt: undefined,
      lastUpdatedAt: null,
      currentTrackUri: undefined,
      currentTrackUid: undefined,
      currentTrackProvider: undefined,
      currentTrackMetadata: undefined,
      currentTrackMetaDurationMs: undefined,
      currentPlaybackId: undefined,
      latestStoredPlaybackId: prevState.latestStoredPlaybackId,
      current: null,
      transition: null,
      context: null,
      device: null,
      queue: [],
      previous: [],
      queueNextTracks: undefined,
      resolvedForTrackUri: undefined,
      trackMap: retainedTrackMap,
      albumMap: retainedAlbumMap,
      artistMap: retainedArtistMap,
      episodeMap: {},
      imageUriUrlMap: {},
      canvasMap: {}
    })
    applicationStore.setState({ isStateHealthy: false })
  } finally {
    isResolving = false
  }
}

/**
 * Pause live playback cleanly when the hidden Spotify renderer crashes so local HTTP/WS
 * clients and file exporters stop extrapolating playback progress during crash recovery,
 * then mark playback unhealthy until the reloaded player reports fresh state.
 *
 * Intentionally leaves `isTransitionPreview` / `rawIsTransitionPreview` untouched so a crash
 * mid-preview neither pollutes `playbackHistory` nor leaks preview tracks into OBS files.
 */
export const pausePlaybackOnCrash = () => {
  clearTransitionTimers()
  clearUnhealthyTimer()
  activeTransition = null
  syncActiveTransitionRawUris()
  lastCommittedOutgoing = null
  lastPreviewOutgoing = null
  unhealthyTimedOutUri = undefined

  const prevState = applicationStore.getState()
  const shouldFreezePosition = prevState.isPlaying && prevState.lastUpdatedAt !== null
  const now = Date.now()
  const frozenPositionMs = shouldFreezePosition
    ? (() => {
        const elapsed = Math.max(0, now - prevState.lastUpdatedAt!)
        const rawPos = prevState.positionMs + elapsed * prevState.playbackSpeed
        const clamped = prevState.durationMs > 0 ? Math.min(prevState.durationMs, rawPos) : rawPos
        return Math.max(0, Math.round(clamped))
      })()
    : undefined

  const pausedFields: Partial<ApplicationState> = {
    rawIsPlaying: false,
    rawIsBuffering: false,
    rawPlaybackSpeed: 0,
    isPlaying: false,
    playbackSpeed: 0,
    transition: null,
    ...(shouldFreezePosition
      ? {
          positionMs: frozenPositionMs,
          rawPositionMs: frozenPositionMs,
          lastUpdatedAt: now
        }
      : {})
  }

  const shouldBroadcastPause =
    prevState.isStateHealthy || prevState.isPlaying || prevState.transition !== null

  isResolving = true
  try {
    if (shouldBroadcastPause) {
      applicationStore.setState({
        ...pausedFields,
        isStateHealthy: true
      })
    }
    applicationStore.setState({
      ...pausedFields,
      serverLastUpdatedAt: undefined,
      isStateHealthy: false
    })
  } finally {
    isResolving = false
  }
}

const buildActiveTransitionPayload = (
  ctrl: ActiveTransitionController
): SpotilocalActiveTransition | null => {
  if (!ctrl.to) {
    return null
  }
  return {
    status: 'active',
    kind: ctrl.kind,
    elapsedMs: ctrl.elapsedMs,
    durationMs: ctrl.durationMs,
    handoffMs: ctrl.handoffMs,
    from: ctrl.from,
    to: ctrl.to,
    fromTiming: { ...ctrl.fromTiming },
    toTiming: { ...ctrl.toTiming },
    curves: ctrl.curves,
    effects: ctrl.effects
  }
}

const resolveCurrentState = (state: ApplicationState) => {
  if (isResolving) {
    return
  }
  isResolving = true
  try {
    const resolvedCurrent = state.currentTrackUri ? resolveCurrent(state) : null
    const resolvedCurrentPlayable =
      resolvedCurrent && resolvedCurrent.type !== 'ad' ? resolvedCurrent : null
    const effectiveCurrentForQueue = state.currentTrackUri ? resolvedCurrent : state.current
    const {
      items: nextQueue,
      headItem: nextQueueHeadItem,
      headMetadata: nextQueueHeadMeta
    } = resolveQueueWithRawMeta(state, effectiveCurrentForQueue)
    const nowAnchor = state.lastUpdatedAt ?? Date.now()

    // 1. Reconcile any existing active transition against the latest raw state.
    if (activeTransition) {
      const samePlayback =
        (activeTransition.playbackId !== undefined &&
          state.currentPlaybackId === activeTransition.playbackId) ||
        (activeTransition.playbackId === undefined &&
          state.currentTrackUri === activeTransition.trackUri)

      if (!state.currentTrackUri || !samePlayback) {
        // Track changed or cleared mid-transition -> cancel active transition immediately.
        const finished = activeTransition
        clearTransitionTimers()
        activeTransition = null
        if (!state.currentTrackUri) {
          lastCommittedOutgoing = null
          lastPreviewOutgoing = null
        } else if (finished.to) {
          const prevOutgoing = finished.isPreview ? lastPreviewOutgoing : lastCommittedOutgoing
          const matchingOutgoing =
            prevOutgoing &&
            ((finished.playbackId !== undefined &&
              prevOutgoing.playbackId === finished.playbackId) ||
              prevOutgoing.rawTrackUri === finished.trackUri)
              ? prevOutgoing
              : null
          const nextOutgoing: OutgoingTrackSnapshot = {
            playbackId: finished.playbackId,
            rawTrackUri: finished.trackUri,
            current: finished.to,
            isPlaying: !finished.isPaused,
            positionMs: finished.toTiming.positionMs,
            durationMs: finished.toTiming.durationMs,
            metaDurationMs: finished.metaDurationMs ?? matchingOutgoing?.metaDurationMs,
            playbackSpeed: finished.toTiming.playbackSpeed,
            lastUpdatedAt: finished.anchorAt,
            serverLastUpdatedAt: finished.serverAnchorAt ?? matchingOutgoing?.serverLastUpdatedAt,
            metadata: finished.metadata ?? matchingOutgoing?.metadata,
            isPreview: finished.isPreview
          }
          if (finished.isPreview) {
            lastPreviewOutgoing = nextOutgoing
          } else {
            lastCommittedOutgoing = nextOutgoing
          }
        } else if (finished.isPreview) {
          lastPreviewOutgoing = null
        } else {
          lastCommittedOutgoing = null
        }
      } else {
        // Same playbackId: compute elapsed time in pure Spotify server time when available
        // so `/melody/v1/time` systemClockOffset shifts never trigger false seek cancellations.
        const elapsedSinceAnchor = activeTransition.isPaused
          ? 0
          : activeTransition.serverAnchorAt !== undefined && state.serverLastUpdatedAt !== undefined
            ? Math.max(0, state.serverLastUpdatedAt - activeTransition.serverAnchorAt)
            : Math.max(0, nowAnchor - activeTransition.anchorAt)
        const expectedToPos =
          activeTransition.toTiming.positionMs +
          elapsedSinceAnchor * (activeTransition.toTiming.playbackSpeed || 1)

        if (Math.abs(state.rawPositionMs - expectedToPos) > SEEK_CANCEL_TOLERANCE_MS) {
          // User manually scrubbed inside Track B (playing, paused, or combined with play/pause) -> cancel cleanly.
          completedTransitionKey = makePlaybackKey(
            activeTransition.playbackId,
            activeTransition.trackUri
          )
          clearTransitionTimers()
          activeTransition = null
        } else if (!state.rawIsPlaying && !activeTransition.isPaused) {
          // Paused mid-transition: freeze elapsedMs and both decks at `nowAnchor`.
          const totalElapsed = Math.min(
            activeTransition.durationMs,
            activeTransition.elapsedMs + elapsedSinceAnchor
          )
          if (totalElapsed >= activeTransition.durationMs) {
            completedTransitionKey = makePlaybackKey(
              activeTransition.playbackId,
              activeTransition.trackUri
            )
            clearTransitionTimers()
            activeTransition = null
          } else {
            const deltaMs = Math.max(0, totalElapsed - activeTransition.elapsedMs)
            if (resolvedCurrentPlayable) {
              activeTransition.to = resolvedCurrentPlayable
            }
            activeTransition.fromTiming = {
              ...activeTransition.fromTiming,
              positionMs: Math.min(
                activeTransition.fromTiming.durationMs,
                activeTransition.fromTiming.positionMs +
                  deltaMs * (activeTransition.fromTiming.playbackSpeed || 1)
              )
            }
            activeTransition.toTiming = {
              positionMs: state.rawPositionMs,
              durationMs: state.rawDurationMs,
              playbackSpeed: activeTransition.toTiming.playbackSpeed
            }
            activeTransition.elapsedMs = totalElapsed
            activeTransition.anchorAt = nowAnchor
            activeTransition.serverAnchorAt = state.serverLastUpdatedAt
            activeTransition.metadata = state.currentTrackMetadata ?? activeTransition.metadata
            activeTransition.metaDurationMs =
              state.currentTrackMetaDurationMs ?? activeTransition.metaDurationMs
            activeTransition.isPaused = true
            clearTransitionTimers()
          }
        } else if (state.rawIsPlaying && activeTransition.isPaused) {
          // Resumed mid-transition: re-anchor to `nowAnchor` and re-arm remaining timer.
          if (resolvedCurrentPlayable) {
            activeTransition.to = resolvedCurrentPlayable
          }
          activeTransition.toTiming = {
            positionMs: state.rawPositionMs,
            durationMs: state.rawDurationMs,
            playbackSpeed: state.rawPlaybackSpeed > 0 ? state.rawPlaybackSpeed : 1
          }
          activeTransition.anchorAt = nowAnchor
          activeTransition.serverAnchorAt = state.serverLastUpdatedAt
          activeTransition.metadata = state.currentTrackMetadata ?? activeTransition.metadata
          activeTransition.metaDurationMs =
            state.currentTrackMetaDurationMs ?? activeTransition.metaDurationMs
          activeTransition.isPaused = false
          armTransitionTimer(activeTransition)
        } else {
          // Live update (e.g. canvas landed, metadata resolved, beatmatch speed ramp, clock sync).
          if (resolvedCurrentPlayable) {
            activeTransition.to = resolvedCurrentPlayable
          }
          activeTransition.metadata = state.currentTrackMetadata ?? activeTransition.metadata
          activeTransition.metaDurationMs =
            state.currentTrackMetaDurationMs ?? activeTransition.metaDurationMs

          if (state.rawIsPlaying && !activeTransition.isPaused && elapsedSinceAnchor > 0) {
            const totalElapsed = activeTransition.elapsedMs + elapsedSinceAnchor
            if (totalElapsed >= activeTransition.durationMs) {
              completedTransitionKey = makePlaybackKey(
                activeTransition.playbackId,
                activeTransition.trackUri
              )
              clearTransitionTimers()
              activeTransition = null
            } else {
              activeTransition.fromTiming = {
                ...activeTransition.fromTiming,
                positionMs: Math.min(
                  activeTransition.fromTiming.durationMs,
                  activeTransition.fromTiming.positionMs +
                    elapsedSinceAnchor * (activeTransition.fromTiming.playbackSpeed || 1)
                )
              }
              activeTransition.toTiming = {
                positionMs: state.rawPositionMs,
                durationMs: state.rawDurationMs,
                playbackSpeed:
                  state.rawPlaybackSpeed > 0
                    ? state.rawPlaybackSpeed
                    : activeTransition.toTiming.playbackSpeed
              }
              activeTransition.elapsedMs = totalElapsed
              activeTransition.anchorAt = nowAnchor
              activeTransition.serverAnchorAt = state.serverLastUpdatedAt
              armTransitionTimer(activeTransition)
            }
          } else {
            // Non-advancing update (canvas/metadata arrival or systemClockOffset adjustment):
            // keep elapsedMs & fromTiming intact and sync local anchorAt.
            activeTransition.anchorAt = nowAnchor
            activeTransition.toTiming = {
              positionMs: state.rawPositionMs,
              durationMs: state.rawDurationMs,
              playbackSpeed:
                state.rawIsPlaying && state.rawPlaybackSpeed > 0
                  ? state.rawPlaybackSpeed
                  : activeTransition.toTiming.playbackSpeed
            }
          }
        }
      }
    }

    // 2. If no active transition is running, detect whether a new Mix/Crossfade transition started.
    // Isolate Mix Editor previews from normal playback so entering/exiting the editor never bridges tracks.
    const candidateOutgoing = state.rawIsTransitionPreview
      ? lastPreviewOutgoing
      : lastCommittedOutgoing
    if (
      !activeTransition &&
      state.currentTrackUri &&
      candidateOutgoing &&
      candidateOutgoing.current.type !== 'ad'
    ) {
      const incomingPlaybackKey = makePlaybackKey(state.currentPlaybackId, state.currentTrackUri)
      const isNewPlayback =
        state.currentPlaybackId !== undefined && candidateOutgoing.playbackId !== undefined
          ? state.currentPlaybackId !== candidateOutgoing.playbackId
          : state.currentTrackUri !==
            (candidateOutgoing.rawTrackUri ?? candidateOutgoing.current.uri)

      if (isNewPlayback && incomingPlaybackKey !== completedTransitionKey) {
        const detected = detectIncomingTransition({
          outgoing: candidateOutgoing,
          incomingPlaybackId: state.currentPlaybackId,
          incomingTrackUri: state.currentTrackUri,
          incomingPositionMs: state.rawPositionMs,
          incomingIsPlaying: state.rawIsPlaying,
          incomingPlaybackSpeed: state.rawPlaybackSpeed,
          incomingMetadata: state.currentTrackMetadata,
          incomingAnchorAt: nowAnchor,
          incomingServerAnchorAt: state.serverLastUpdatedAt,
          repeatMode: state.repeatMode,
          isTransitionPreview: state.rawIsTransitionPreview
        })

        if (detected) {
          activeTransition = {
            playbackId: state.currentPlaybackId,
            trackUri: state.currentTrackUri,
            fromRawTrackUri: candidateOutgoing.rawTrackUri,
            kind: detected.kind,
            durationMs: detected.durationMs,
            handoffMs: detected.handoffMs,
            curves: detected.curves,
            effects: detected.effects,
            from: candidateOutgoing.current,
            to: resolvedCurrentPlayable,
            fromTiming: detected.fromTiming,
            toTiming: {
              positionMs: state.rawPositionMs,
              durationMs: state.rawDurationMs,
              playbackSpeed: state.rawPlaybackSpeed > 0 ? state.rawPlaybackSpeed : 1
            },
            elapsedMs: detected.initialElapsedMs,
            anchorAt: nowAnchor,
            serverAnchorAt: state.serverLastUpdatedAt,
            metadata: state.currentTrackMetadata,
            metaDurationMs: state.currentTrackMetaDurationMs,
            isPaused: false,
            isPreview: state.rawIsTransitionPreview
          }
          armTransitionTimer(activeTransition)
        }
      }
    }

    // 3. Compute exposed playback fields + current + transition atomically.
    // `current` switches immediately at 0% in the exact same frame `transition.status` becomes `'active'`.
    // If Track B hasn't resolved yet (e.g. 90ms before track metadata lands), hold Track A and keep
    // `isStateHealthy: false` so consumers NEVER observe `current` changing without `transition: active`.
    if (
      activeTransition &&
      !activeTransition.to &&
      unhealthyTimedOutUri === state.currentTrackUri
    ) {
      completedTransitionKey = makePlaybackKey(
        activeTransition.playbackId,
        activeTransition.trackUri
      )
      clearTransitionTimers()
      activeTransition = null
    }
    const waitingForIncomingTrack = Boolean(activeTransition && !activeTransition.to)
    const waitingForCurrentTrack = Boolean(
      !activeTransition &&
      state.currentTrackUri &&
      !resolvedCurrent &&
      unhealthyTimedOutUri !== state.currentTrackUri
    )
    const waitingForTrackResolution = waitingForIncomingTrack || waitingForCurrentTrack
    let exposedCurrent: SpotilocalCurrent | null
    let exposedIsPlaying: boolean
    let exposedIsTransitionPreview: boolean
    let exposedPositionMs: number
    let exposedDurationMs: number
    let exposedPlaybackSpeed: number
    let exposedTransition: SpotilocalTransition | null
    let nextResolvedForUri: string | undefined = state.resolvedForTrackUri

    if (activeTransition && waitingForIncomingTrack) {
      // Wait for Track B metadata so `current = B` and `transition = active` publish atomically together.
      exposedCurrent = state.current ?? activeTransition.from
      exposedIsPlaying = state.isPlaying
      exposedIsTransitionPreview = state.isTransitionPreview
      exposedPositionMs = state.positionMs
      exposedDurationMs = state.durationMs
      exposedPlaybackSpeed = state.isPlaying ? state.playbackSpeed : 0
      exposedTransition = state.transition
    } else if (activeTransition) {
      exposedCurrent = activeTransition.to!
      exposedIsPlaying = state.rawIsPlaying
      exposedIsTransitionPreview = state.rawIsTransitionPreview
      exposedPositionMs = state.rawPositionMs
      exposedDurationMs = state.rawDurationMs
      exposedPlaybackSpeed = state.rawIsPlaying ? state.rawPlaybackSpeed : 0
      exposedTransition = buildActiveTransitionPayload(activeTransition)
      if (state.currentTrackUri) {
        nextResolvedForUri = state.currentTrackUri
      }
    } else if (waitingForCurrentTrack && state.current) {
      // Cold track or cold relinked track awaiting V2 metadata (`isStateHealthy: false`):
      // hold the last exposed snapshot so Preferences never flashes blank and `previous[]` /
      // `lastCommittedOutgoing` don't advance until metadata settles.
      exposedCurrent = state.current
      exposedIsPlaying = state.isPlaying
      exposedIsTransitionPreview = state.isTransitionPreview
      exposedPositionMs = state.positionMs
      exposedDurationMs = state.durationMs
      exposedPlaybackSpeed = state.isPlaying ? state.playbackSpeed : 0
      exposedTransition = state.transition
    } else {
      // Normal playback (no active transition).
      exposedIsPlaying = state.rawIsPlaying
      exposedIsTransitionPreview = state.rawIsTransitionPreview
      exposedPositionMs = state.rawPositionMs
      exposedDurationMs = state.rawDurationMs
      exposedPlaybackSpeed = state.rawIsPlaying ? state.rawPlaybackSpeed : 0
      // Mirror v0.1.x: a bare pause update with no track must not wipe the loaded current item.
      exposedCurrent = state.currentTrackUri ? resolvedCurrent : state.current
      if (state.currentTrackUri && resolvedCurrent) {
        nextResolvedForUri = state.currentTrackUri
      }
      exposedTransition = buildUpcomingTransition({
        current: exposedCurrent,
        currentDurationMs: exposedDurationMs,
        currentMetaDurationMs: state.currentTrackMetaDurationMs,
        currentMetadata: state.currentTrackMetadata,
        nextItem: nextQueueHeadItem,
        nextMetadata: nextQueueHeadMeta,
        repeatMode: state.repeatMode,
        isTransitionPreview: state.rawIsTransitionPreview
      })
    }

    // 4. Maintain in-memory session `previous[]` whenever the exposed current play changes,
    // and passively enrich existing entries if track metadata or Canvas arrives after a fast skip.
    let nextPrevious = state.previous
    if (
      state.currentTrackUri &&
      exposedCurrent &&
      !waitingForTrackResolution &&
      !state.rawIsTransitionPreview
    ) {
      const hasBothPlaybackIds = Boolean(
        lastExposedCurrent?.playbackId && exposedCurrent.playbackId
      )
      const isSameRawTrack = Boolean(
        lastExposedRawUri && state.currentTrackUri === lastExposedRawUri
      )
      const isSamePlay = hasBothPlaybackIds
        ? lastExposedCurrent!.playbackId === exposedCurrent.playbackId
        : isSameRawTrack ||
          Boolean(
            lastExposedCurrent &&
            (lastExposedCurrent.uri === exposedCurrent.uri ||
              getLinkedTrackUris(exposedCurrent.uri).includes(lastExposedCurrent.uri))
          )

      if (lastExposedCurrent && !isSamePlay) {
        const entry = currentToHistoryItem(
          lastExposedCurrent,
          lastExposedPlayedAt || state.lastUpdatedAt || Date.now()
        )
        const prevHead = state.previous[0]
        let isDuplicateHead = false
        if (prevHead && entry) {
          if (prevHead.playbackId && entry.playbackId) {
            isDuplicateHead = prevHead.playbackId === entry.playbackId
          } else {
            isDuplicateHead =
              prevHead.uri === entry.uri || getLinkedTrackUris(entry.uri).includes(prevHead.uri)
          }
        }
        if (entry && !isDuplicateHead) {
          nextPrevious = [entry, ...state.previous].slice(0, PREVIOUS_LIMIT)
        }
        lastExposedPlayedAt = state.lastUpdatedAt ?? Date.now()
      } else if (!lastExposedCurrent) {
        lastExposedPlayedAt = state.lastUpdatedAt ?? Date.now()
      }
      lastExposedCurrent = exposedCurrent
      lastExposedRawUri = state.currentTrackUri
    }
    if (nextPrevious.length > 0) {
      let enrichedAny = false
      const enrichedList = nextPrevious.map((item) => {
        const nextItem = enrichPreviousItem(state, item)
        if (nextItem !== item) {
          enrichedAny = true
        }
        return nextItem
      })
      if (enrichedAny) {
        nextPrevious = enrichedList
      }
    }

    // 5. Update outgoing snapshot when resolved (so the next transition has accurate outgoing metadata).
    if (!state.currentTrackUri || (!waitingForTrackResolution && !exposedCurrent)) {
      // Bare pause / empty track update, or unresolvable track after the fallback timeout:
      // clear outgoing state so a later track start cannot extrapolate elapsed time across
      // the gap or pair a pre-gap Track A directly into a post-gap Track B.
      lastCommittedOutgoing = null
      lastPreviewOutgoing = null
    } else if (!waitingForTrackResolution && exposedCurrent) {
      const snapshot: OutgoingTrackSnapshot = {
        playbackId: state.currentPlaybackId,
        rawTrackUri: state.currentTrackUri,
        current: exposedCurrent,
        isPlaying: exposedIsPlaying,
        positionMs: exposedPositionMs,
        durationMs: exposedDurationMs,
        metaDurationMs: state.currentTrackMetaDurationMs,
        playbackSpeed: exposedPlaybackSpeed,
        lastUpdatedAt: state.lastUpdatedAt,
        serverLastUpdatedAt: state.serverLastUpdatedAt,
        metadata: state.currentTrackMetadata,
        isPreview: state.rawIsTransitionPreview
      }
      if (state.rawIsTransitionPreview) {
        lastPreviewOutgoing = snapshot
      } else {
        lastCommittedOutgoing = snapshot
        lastPreviewOutgoing = null
      }
    }

    // 6. Compute healthy-state gate (`isStateHealthy`) with 2s fallback timeout on unresolved URIs.
    const reqUriMeta = ownString(state.currentTrackMetadata, 'requested_uri')
    const isRelinkedCurrentTrack = Boolean(
      state.currentTrackUri &&
      state.currentTrackUri.startsWith('spotify:track:') &&
      isSafeSpotifyKey(reqUriMeta) &&
      reqUriMeta.startsWith('spotify:track:') &&
      reqUriMeta !== state.currentTrackUri
    )
    const hasResolvedDirectLiveArtwork = Boolean(
      state.currentTrackUri &&
      hasLiveAlbumArtwork(state, getDirectTrack(state, state.currentTrackUri))
    )
    let nextIsHealthy: boolean
    if (state.serverLastUpdatedAt === undefined) {
      nextIsHealthy = false
      clearUnhealthyTimer()
    } else if (!state.currentTrackUri || resolvedCurrent !== null) {
      nextIsHealthy = true
      if (
        state.currentTrackUri &&
        (unhealthyTimedOutUri !== state.currentTrackUri ||
          !isRelinkedCurrentTrack ||
          hasResolvedDirectLiveArtwork)
      ) {
        unhealthyTimedOutUri = undefined
      }
      clearUnhealthyTimer()
    } else if (unhealthyTimedOutUri === state.currentTrackUri) {
      nextIsHealthy = true
      clearUnhealthyTimer()
    } else {
      nextIsHealthy = false
      // Clear any timeout latched for a different track so returning to it later still waits cleanly.
      unhealthyTimedOutUri = undefined
      if (unhealthyFallbackUri !== state.currentTrackUri) {
        clearUnhealthyTimer()
        const targetUri = state.currentTrackUri
        unhealthyFallbackUri = targetUri
        unhealthyFallbackTimer = setTimeout(() => {
          unhealthyFallbackTimer = null
          if (applicationStore.getState().currentTrackUri === targetUri) {
            unhealthyTimedOutUri = targetUri
            resolveCurrentState(applicationStore.getState())
          }
        }, UNHEALTHY_FALLBACK_MS)
        unhealthyFallbackTimer.unref?.()
      }
    }

    // 7. Commit all changed exposed fields in one atomic `setState` (preserving references for unchanged fields).
    if (nextIsHealthy) {
      syncActiveTransitionRawUris()
    }
    const patch: Partial<ApplicationState> = {}
    if (state.isPlaying !== exposedIsPlaying) patch.isPlaying = exposedIsPlaying
    if (state.isTransitionPreview !== exposedIsTransitionPreview) {
      patch.isTransitionPreview = exposedIsTransitionPreview
    }
    if (state.positionMs !== exposedPositionMs) patch.positionMs = exposedPositionMs
    if (state.durationMs !== exposedDurationMs) patch.durationMs = exposedDurationMs
    if (state.playbackSpeed !== exposedPlaybackSpeed) patch.playbackSpeed = exposedPlaybackSpeed
    if (!currentEqual(exposedCurrent, state.current)) patch.current = exposedCurrent
    if (!transitionEqual(exposedTransition, state.transition, currentEqual, queuedItemEqual)) {
      patch.transition = exposedTransition
    }
    const exposedQueue = waitingForTrackResolution && state.current ? state.queue : nextQueue
    if (!queueEqual(exposedQueue, state.queue)) patch.queue = exposedQueue
    if (nextPrevious !== state.previous && !historyEqual(nextPrevious, state.previous)) {
      patch.previous = nextPrevious
    }
    if (state.resolvedForTrackUri !== nextResolvedForUri) {
      patch.resolvedForTrackUri = nextResolvedForUri
    }
    if (state.isStateHealthy !== nextIsHealthy) patch.isStateHealthy = nextIsHealthy

    if (Object.keys(patch).length > 0) {
      applicationStore.setState(patch)
    }
  } finally {
    isResolving = false
  }
}

applicationStore.subscribe((state) => resolveCurrentState(state))
resolveCurrentState(applicationStore.getState())
