export { SPOTILOCAL_DEFAULT_PORT, SPOTILOCAL_SCHEMA_VERSION } from '@spotilocal/client/types'

export type {
  SpotilocalActiveTransition,
  SpotilocalAd,
  SpotilocalAlbum,
  SpotilocalAlbumMeta,
  SpotilocalApiErrorCode,
  SpotilocalApiErrorResponse,
  SpotilocalArtist,
  SpotilocalArtistMeta,
  SpotilocalAudiobook,
  SpotilocalAuthor,
  SpotilocalBeats,
  SpotilocalCanvasArtist,
  SpotilocalCanvasMeta,
  SpotilocalCanvasType,
  SpotilocalChapter,
  SpotilocalColorSet,
  SpotilocalCommand,
  SpotilocalCommandResponse,
  SpotilocalConnectDevice,
  SpotilocalContext,
  SpotilocalContextMeta,
  SpotilocalContextType,
  SpotilocalContrastSet,
  SpotilocalCurrent,
  SpotilocalCurrentPlayable,
  SpotilocalCurvePoint,
  SpotilocalDeckTiming,
  SpotilocalDevice,
  SpotilocalEpisode,
  SpotilocalHealthCapabilities,
  SpotilocalHealthResponse,
  SpotilocalHistoryItem,
  SpotilocalImages,
  SpotilocalImageSize,
  SpotilocalLookupMetaField,
  SpotilocalLookupResponse,
  SpotilocalLyricLine,
  SpotilocalLyrics,
  SpotilocalMeta,
  SpotilocalMetaField,
  SpotilocalMetaFieldSpec,
  SpotilocalMetaPatch,
  SpotilocalMetaScope,
  SpotilocalPatchMessage,
  SpotilocalPlayableItem,
  SpotilocalPlaybackRestrictions,
  SpotilocalPlaybackSource,
  SpotilocalQueueAddResult,
  SpotilocalQueuedItem,
  SpotilocalQueueItem,
  SpotilocalQueueItemType,
  SpotilocalQueuePlacement,
  SpotilocalQueuePosition,
  SpotilocalQueueTransition,
  SpotilocalReleaseDatePrecision,
  SpotilocalRepeatMode,
  SpotilocalSearchResponse,
  SpotilocalSearchTrack,
  SpotilocalServerMessage,
  SpotilocalShow,
  SpotilocalShuffleMode,
  SpotilocalState,
  SpotilocalStateMessage,
  SpotilocalStatePatch,
  SpotilocalTrack,
  SpotilocalTrackAudioMeta,
  SpotilocalTrackCatalogMeta,
  SpotilocalTrackGenre,
  SpotilocalTrackMeta,
  SpotilocalTrackStatsMeta,
  SpotilocalTransition,
  SpotilocalTransitionCurveChannel,
  SpotilocalTransitionCurves,
  SpotilocalTransitionDelayEffect,
  SpotilocalTransitionEchoEffect,
  SpotilocalTransitionEffects,
  SpotilocalTransitionKind,
  SpotilocalTransitionReverbEffect,
  SpotilocalTransitionRollEffect,
  SpotilocalUnknownItem,
  SpotilocalUpcomingTransition,
  SpotilocalVisualAsset,
  SpotilocalVocals,
  SpotilocalWaveform
} from '@spotilocal/client/types'

import type {
  SpotilocalArtist,
  SpotilocalAuthor,
  SpotilocalConnectDevice,
  SpotilocalImages,
  SpotilocalPlaybackRestrictions,
  SpotilocalState
} from '@spotilocal/client/types'

// --- Internal capture & app-specific types ---

export type Artist = SpotilocalArtist

export type Track = {
  uri: string
  linkedFromUri?: string
  albumUri: string
  name: string
  artistUris: string[]
  explicit?: boolean
}

export type Album = {
  uri: string
  name: string
}

export type EpisodeRecord = {
  uri: string
  type: 'episode' | 'chapter'
  name: string
  durationMs?: number
  explicit?: boolean
  images?: Images | null
  containerUri: string | null
  containerName: string
  publisher: string | null
  authors: SpotilocalAuthor[]
  containerImages?: Images | null
}

export type Images = SpotilocalImages

export type CanvasFile = {
  fileId: string
  type: string
  uri: string
  url: string
}

// Raw Spotify-internal ContextTrack as captured from player_state
// next_tracks / prev_tracks / track.
export type ContextTrack = {
  uri: string
  uid?: string
  provider?: string
  removed?: string[]
  metadata?: Record<string, string>
}

export type TrackHistoryEntry = {
  trackUri: string
  timestamp: number
}

export type SpotifyPlayerRestrictions = SpotilocalPlaybackRestrictions

export const DEFAULT_PLAYBACK_RESTRICTIONS: SpotilocalPlaybackRestrictions = Object.freeze({
  disallowSeeking: false,
  disallowTogglingShuffle: false,
  disallowSmartShuffle: false,
  disallowTogglingRepeatContext: false,
  disallowTogglingRepeatTrack: false,
  disallowAddToQueue: false,
  disallowSetQueue: false
})

export type SettingsWindowMode = 'popover' | 'windowed'

export type UserSettings = {
  emptyFilesWhenPaused: boolean
  saveTextFiles: boolean
  textFormat: string
  saveSmallImage: boolean
  saveMediumImage: boolean
  saveLargeImage: boolean
  enableWebWidget: boolean
  webWidgetPort: number
  allowExtraMetadata: boolean
  allowPlaybackControl: boolean
  allowSearch: boolean
  enableHistory: boolean
  runOnStartup: boolean
  // null = follow the running build's channel (beta builds stay on beta; stable builds stay on stable).
  receiveBetaUpdates: boolean | null
  dev_showSpotifyPlayer?: boolean
  dev_windowedMode?: boolean
}

export type UserExposedState = Omit<SpotilocalState, 'meta' | 'devices'>

export interface RemoteApplicationState extends UserExposedState {
  isDevMode: boolean
  settingsWindowMode: SettingsWindowMode
  webWidgetPortError: boolean
  isUpdateAvailable: boolean | null
  // Exact GitHub release page URL for notify-only updates (macOS / Windows portable).
  updateReleaseUrl: string | null
  // True once a self-update has been downloaded and is staged to install
  // (Windows NSIS only). Drives the "Restart to update" affordance.
  isUpdateDownloaded: boolean
  // True when a stable (non-prerelease) GitHub release is known to exist; unlocks switching off beta on prerelease builds.
  hasStableRelease: boolean
  isLoggedIn: boolean | null
  // True on packaged installed builds (Windows NSIS & macOS .app) where login-item startup is supported.
  canRunOnStartup: boolean
  // True when any Spotilocal_History.* file currently exists on disk.
  hasHistoryFiles: boolean
  userSettings: UserSettings
}

export interface ApplicationState extends RemoteApplicationState {
  currentTrackUri?: string
  currentTrackUid?: string
  currentTrackProvider?: string
  currentTrackMetadata?: Record<string, string>
  /** Uncropped track duration from `player_state.track.metadata.duration`, when provided. */
  currentTrackMetaDurationMs?: number
  /** Raw captured transition preview flag before any transition hold is applied. */
  rawIsTransitionPreview: boolean
  /** Raw captured Spotify playback values before any transition hold is applied. */
  rawIsPlaying: boolean
  rawIsBuffering: boolean
  rawPositionMs: number
  rawDurationMs: number
  rawPlaybackSpeed: number
  /** Track URI for which `current` was most recently resolved (handles `linked_from` aliases). */
  resolvedForTrackUri?: string
  /** True once at least one player_state has arrived and `currentTrackUri` (if any) is resolved or timed out. */
  isStateHealthy: boolean
  trackMap: Record<string, Track | undefined>
  albumMap: Record<string, Album | undefined>
  artistMap: Record<string, Artist | undefined>
  episodeMap: Record<string, EpisodeRecord | undefined>
  // imageUriUrlMap maps album.uri / track.uri / episode.uri to normalized image URLs
  imageUriUrlMap: Record<string, Images>
  // canvasMap maps track.uri to canvas file data
  canvasMap: Record<string, CanvasFile | undefined>
  currentPlaybackId?: string
  latestStoredPlaybackId?: string
  playbackHistory: TrackHistoryEntry[]
  systemClockOffset: number
  serverLastUpdatedAt?: number
  // Raw upcoming/previous queue entries & Connect control state from the last cluster/player_state.
  activeDeviceId: string | null
  activeDeviceAliasId?: string | null
  connectDevices: SpotilocalConnectDevice[]
  connectDeviceAliasMap: Record<string, string>
  queueRevision?: string
  queueNextTracks?: ContextTrack[]
  queuePrevTracks?: ContextTrack[]
  playerRestrictions?: SpotifyPlayerRestrictions
}
