import {
  ApplicationState,
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  SpotilocalAlbumMeta,
  SpotilocalApiErrorCode,
  SpotilocalApiErrorResponse,
  SpotilocalArtistMeta,
  SpotilocalConnectDevice,
  SpotilocalContextMeta,
  SpotilocalCurrent,
  SpotilocalHealthResponse,
  SpotilocalHistoryItem,
  SpotilocalMetaField,
  SpotilocalMetaScope,
  SpotilocalPlayableItem,
  SpotilocalQueueItem,
  SpotilocalTrackMeta,
  SpotilocalTransition,
  UserExposedState
} from '@shared/types/state'
import { applicationStore, userStateSlice } from './state'
import { app as electronApp } from 'electron'
import express from 'express'
import http from 'node:http'
import getPort from 'get-port'
import { AddressInfo } from 'node:net'
import { WebSocket, WebSocketServer } from 'ws'
import { is } from '@electron-toolkit/utils'
import { join } from 'node:path'
import { shallow } from 'zustand/shallow'
import { logger } from './logger'
import { resolveSafeDevRendererOrigin } from './security'
import {
  getActiveTransitionRawTrackUris,
  getPlayingTrackUris,
  getRequestedTrackUris,
  handleSpotifyTrackDataV1
} from './spotify/api-handlers'
import { isSafeSpotifyKey, isSyntheticTrack } from './spotify/image-url'
import {
  canonicalizeContextUriForFetch,
  extendedMetadataCache,
  extendedMetadataFetcher,
  HydratedTrackV4Entry,
  MetadataDemand,
  SpotilocalBeatsWire,
  SpotilocalVocalsWire,
  SpotilocalWaveformWire,
  TrackDemandTarget
} from './spotify/extended-metadata'
import { SpotifyApiError } from './spotify/api-error'
import { spotifyCommandController } from './spotify/commands'
import { spotifyLookupService } from './spotify/lookup'
import { spotifySearchClient } from './spotify/search'
import { spotifySession } from './spotify/session'

const BIND_HOST = '127.0.0.1'
const WS_PING_INTERVAL_MS = 30_000
const WS_MAX_PAYLOAD_BYTES = 4_096
const WS_MAX_CLIENTS = 64
const WS_MAX_BUFFERED_BYTES = 1_048_576 // 1 MiB slow-consumer cap
const WS_MAX_BUFFERED_BYTES_TIMELINE = 4_194_304 // 4 MiB cap for timeline-opted sockets
const DEFAULT_OPT_IN_LIST_LIMIT = 5
const MAX_OPT_IN_LIST_LIMIT = 20
const QUEUE_PRERESOLVE_LIMIT = 10
const MAX_WAVEFORM_BINS = 4_096
const MAX_UNBINNED_TIMELINE_TRACKS = 5
const QUEUE_PREFETCH_BUFFER = 2
const COLD_HTTP_META_WAIT_MS = 1_500

const EMPTY_QUEUE: SpotilocalQueueItem[] = []
const EMPTY_PREVIOUS: SpotilocalHistoryItem[] = []
const EMPTY_DEVICES: SpotilocalConnectDevice[] = []
const strippedQueueItemCache = new WeakMap<SpotilocalQueueItem, SpotilocalQueueItem>()

const ALL_META_FIELDS: readonly SpotilocalMetaField[] = [
  'colors',
  'widescreen',
  'canvas',
  'audio',
  'stats',
  'genres',
  'catalog',
  'waveform',
  'beats',
  'vocals',
  'lyrics',
  'album',
  'artist',
  'context'
]

const META_FIELD_SET = new Set<string>(ALL_META_FIELDS)
const TIMELINE_META_FIELDS = new Set<SpotilocalMetaField>(['waveform', 'beats', 'vocals'])
const SCOPE_RANK: Record<SpotilocalMetaScope, number> = {
  current: 1,
  next: 2,
  queue: 3,
  all: 4
}

const TRACK_META_FIELDS: ReadonlyArray<keyof SpotilocalTrackMeta> = [
  'colors',
  'widescreen',
  'canvas',
  'audio',
  'stats',
  'genres',
  'catalog',
  'waveform',
  'beats',
  'vocals',
  'lyrics'
]

export type WireTrackMeta = Omit<SpotilocalTrackMeta, 'waveform' | 'beats' | 'vocals'> & {
  waveform?: SpotilocalWaveformWire | null
  beats?: SpotilocalBeatsWire | null
  vocals?: SpotilocalVocalsWire | null
}

export type WireMeta = {
  tracks: Record<string, WireTrackMeta>
  albums: Record<string, SpotilocalAlbumMeta | null>
  artists: Record<string, SpotilocalArtistMeta | null>
  contexts: Record<string, SpotilocalContextMeta | null>
}

export type WireMetaPatch = {
  tracks?: Record<string, Partial<WireTrackMeta>>
  albums?: Record<string, SpotilocalAlbumMeta | null>
  artists?: Record<string, SpotilocalArtistMeta | null>
  contexts?: Record<string, SpotilocalContextMeta | null>
  remove?: {
    tracks?: Record<string, true | ReadonlyArray<keyof SpotilocalTrackMeta>>
    albums?: string[]
    artists?: string[]
    contexts?: string[]
  }
}

type WireStateWithMeta = UserExposedState & {
  devices?: SpotilocalConnectDevice[]
  meta?: WireMeta
}

const buildWireState = (
  projected: UserExposedState,
  devices: SpotilocalConnectDevice[] | undefined,
  meta: WireMeta | undefined
): WireStateWithMeta => {
  if (devices === undefined && meta === undefined) {
    return projected
  }
  return {
    ...projected,
    ...(devices !== undefined ? { devices } : {}),
    ...(meta !== undefined ? { meta } : {})
  }
}

const stripQueueTransition = (item: SpotilocalQueueItem): SpotilocalQueueItem => {
  if (item.transitionIn === null) {
    return item
  }
  let cached = strippedQueueItemCache.get(item)
  if (!cached) {
    cached = { ...item, transitionIn: null }
    strippedQueueItemCache.set(item, cached)
  }
  return cached
}

export type StateProjectionOptions = {
  transitions: boolean
  curves: boolean
  queue: number
  previous: number
  devices: boolean
  meta: Partial<Record<SpotilocalMetaField, SpotilocalMetaScope>> | null
  waveformBins: number | null
  hasTimelines: boolean
  projectionKey: string
  metaProjectionKey: string
}

const parseListLimit = (raw: string | null): number => {
  if (!raw) {
    return 0
  }
  const normalized = raw.trim().toLowerCase()
  if (normalized === '' || normalized === 'false' || normalized === '0') {
    return 0
  }
  if (normalized === 'true') {
    return DEFAULT_OPT_IN_LIST_LIMIT
  }
  const parsed = Number(normalized)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0
  }
  return Math.min(MAX_OPT_IN_LIST_LIMIT, Math.floor(parsed))
}

const isMetaScope = (value: string): value is SpotilocalMetaScope =>
  value === 'current' || value === 'next' || value === 'queue' || value === 'all'

const maxMetaScope = (
  a: SpotilocalMetaScope | undefined,
  b: SpotilocalMetaScope
): SpotilocalMetaScope => (!a || SCOPE_RANK[b] > SCOPE_RANK[a] ? b : a)

const parseMetaQuery = (
  raw: string | null,
  disablePatches: boolean
): Partial<Record<SpotilocalMetaField, SpotilocalMetaScope>> | null => {
  if (!raw) {
    return null
  }
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed || trimmed === 'false' || trimmed === '0') {
    return null
  }
  const parsed: Partial<Record<SpotilocalMetaField, SpotilocalMetaScope>> = {}
  let count = 0

  for (const part of trimmed.split(',')) {
    const token = part.trim()
    if (!token) continue
    const parts = token.split(':')
    if (parts.length > 2) {
      continue
    }
    const [rawField, rawScope] = parts
    if (rawScope !== undefined && !isMetaScope(rawScope)) {
      continue
    }
    const scope: SpotilocalMetaScope = rawScope && isMetaScope(rawScope) ? rawScope : 'current'
    if (rawField === 'all' || rawField === 'true') {
      for (const field of ALL_META_FIELDS) {
        parsed[field] = maxMetaScope(parsed[field], scope)
        count += 1
      }
      continue
    }
    if (META_FIELD_SET.has(rawField)) {
      const field = rawField as SpotilocalMetaField
      parsed[field] = maxMetaScope(parsed[field], scope)
      count += 1
    }
  }

  if (count === 0) {
    return null
  }

  // Cap `?patches=false` timelines (`waveform`, `beats`, `vocals`) to `'next'` so full-snapshot
  // clients never flood megabytes on every position/state update.
  if (disablePatches) {
    for (const field of TIMELINE_META_FIELDS) {
      const s = parsed[field]
      if (s === 'queue' || s === 'all') {
        parsed[field] = 'next'
      }
    }
  }

  return parsed
}

const parseWaveformBins = (raw: string | null): number | null => {
  if (!raw) return null
  const parsed = Number(raw.trim())
  if (!Number.isFinite(parsed) || parsed < 1) {
    return null
  }
  return Math.min(MAX_WAVEFORM_BINS, Math.floor(parsed))
}

const buildMetaKeySuffix = (
  meta: Partial<Record<SpotilocalMetaField, SpotilocalMetaScope>> | null,
  waveformBins: number | null
): string => {
  if (!meta) return ''
  const parts: string[] = []
  for (const field of ALL_META_FIELDS) {
    const scope = meta[field]
    if (scope) {
      parts.push(`${field}:${scope}`)
    }
  }
  return `${parts.join(',')}|b=${waveformBins ?? ''}`
}

export const parseStateQueryOptions = (
  searchParams: URLSearchParams,
  extra?: { disablePatches?: boolean }
): StateProjectionOptions => {
  const disablePatches = Boolean(extra?.disablePatches)
  const transitions = searchParams.get('transitions')?.trim().toLowerCase() !== 'false'
  const curves = transitions && searchParams.get('curves')?.trim().toLowerCase() === 'true'
  const queue = parseListLimit(searchParams.get('queue'))
  const previous = parseListLimit(searchParams.get('previous') ?? searchParams.get('history'))
  const devices = searchParams.get('devices')?.trim().toLowerCase() === 'true'
  const meta = parseMetaQuery(searchParams.get('meta'), disablePatches)
  const waveformBins = meta ? parseWaveformBins(searchParams.get('waveformBins')) : null
  const hasTimelines = Boolean(meta && (meta.waveform || meta.beats || meta.vocals))
  const metaSuffix = buildMetaKeySuffix(meta, waveformBins)
  const metaProjectionKey = meta
    ? `t=${transitions ? 1 : 0}|q=${queue}|p=${previous}|m=${metaSuffix}`
    : ''
  const projectionKey = `t=${transitions ? 1 : 0}|c=${curves ? 1 : 0}|q=${queue}|p=${previous}|d=${devices ? 1 : 0}|m=${metaSuffix}`
  return {
    transitions,
    curves,
    queue,
    previous,
    devices,
    meta,
    waveformBins,
    hasTimelines,
    projectionKey,
    metaProjectionKey
  }
}

const parseUrlSearchParams = (rawUrl: string | undefined): URLSearchParams => {
  try {
    return new URL(rawUrl || '/', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

const arrayShallowEqual = <T>(a: readonly T[], b: readonly T[]): boolean =>
  a.length === b.length && a.every((item, idx) => Object.is(item, b[idx]))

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

export const projectConnectDevices = (
  appState: ApplicationState,
  options: StateProjectionOptions,
  prevDevices?: SpotilocalConnectDevice[]
): SpotilocalConnectDevice[] | undefined => {
  if (!options.devices) {
    return undefined
  }
  if (!appState.userSettings.allowPlaybackControl || appState.isLoggedIn === false) {
    return EMPTY_DEVICES
  }
  const rawDevices = appState.connectDevices
  if (!rawDevices || rawDevices.length === 0) {
    return EMPTY_DEVICES
  }
  const filtered = spotifySession.hasLocalDeviceIdentity()
    ? rawDevices.filter((device) => !spotifySession.matchAndPromoteLocalDeviceId(device.id))
    : rawDevices
  if (filtered.length === 0) {
    return EMPTY_DEVICES
  }
  if (prevDevices && connectDevicesEqual(prevDevices, filtered)) {
    return prevDevices
  }
  return filtered
}

const transitionCoreEqual = (
  a: SpotilocalTransition | null,
  b: SpotilocalTransition | null
): boolean => {
  if (a === b) return true
  if (!a || !b || a.status !== b.status) return false
  if (
    a.kind !== b.kind ||
    a.durationMs !== b.durationMs ||
    a.handoffMs !== b.handoffMs ||
    !Object.is(a.from, b.from) ||
    !Object.is(a.to, b.to) ||
    !Object.is(a.curves, b.curves) ||
    !Object.is(a.effects, b.effects)
  ) {
    return false
  }
  if (a.status === 'upcoming' && b.status === 'upcoming') {
    return (
      a.startsAtMs === b.startsAtMs &&
      (a.fromFadeDurationMs ?? null) === (b.fromFadeDurationMs ?? null) &&
      (a.toStartMs ?? null) === (b.toStartMs ?? null) &&
      (a.toFadeDurationMs ?? null) === (b.toFadeDurationMs ?? null)
    )
  }
  if (a.status === 'active' && b.status === 'active') {
    return (
      a.elapsedMs === b.elapsedMs &&
      a.fromTiming.positionMs === b.fromTiming.positionMs &&
      a.fromTiming.durationMs === b.fromTiming.durationMs &&
      a.fromTiming.playbackSpeed === b.fromTiming.playbackSpeed &&
      a.toTiming.positionMs === b.toTiming.positionMs &&
      a.toTiming.durationMs === b.toTiming.durationMs &&
      a.toTiming.playbackSpeed === b.toTiming.playbackSpeed
    )
  }
  return false
}

export const projectUserState = (
  state: UserExposedState,
  options: StateProjectionOptions,
  prevProjected?: UserExposedState
): UserExposedState => {
  let transition: SpotilocalTransition | null
  if (!options.transitions || !state.transition) {
    transition = null
  } else if (options.curves) {
    transition = state.transition
  } else if (state.transition.curves === null && state.transition.effects === null) {
    transition = state.transition
  } else {
    const stripped: SpotilocalTransition = { ...state.transition, curves: null, effects: null }
    transition =
      prevProjected && transitionCoreEqual(prevProjected.transition, stripped)
        ? prevProjected.transition
        : stripped
  }

  let queue: SpotilocalQueueItem[]
  if (options.queue <= 0 || state.queue.length === 0) {
    queue = EMPTY_QUEUE
  } else {
    const sliced = state.queue.slice(0, options.queue)
    const mapped = options.transitions ? sliced : sliced.map(stripQueueTransition)
    queue =
      prevProjected && arrayShallowEqual(prevProjected.queue, mapped) ? prevProjected.queue : mapped
  }

  let previous: SpotilocalHistoryItem[]
  if (options.previous <= 0 || state.previous.length === 0) {
    previous = EMPTY_PREVIOUS
  } else {
    const sliced = state.previous.slice(0, options.previous)
    previous =
      prevProjected && arrayShallowEqual(prevProjected.previous, sliced)
        ? prevProjected.previous
        : sliced
  }

  if (transition === state.transition && queue === state.queue && previous === state.previous) {
    return state
  }

  return {
    ...state,
    transition,
    queue,
    previous
  }
}

// --- Extended metadata projection & lossless metaPatch diffing ---

type ScopedPlayableItem = {
  item: SpotilocalPlayableItem
  bucket: 'current' | 'next' | 'queue' | 'previous'
}

const scopeMatchesBucket = (
  scope: SpotilocalMetaScope,
  bucket: ScopedPlayableItem['bucket']
): boolean => {
  if (bucket === 'current') return true
  if (bucket === 'next') return scope === 'next' || scope === 'queue' || scope === 'all'
  if (bucket === 'queue') return scope === 'queue' || scope === 'all'
  return scope === 'all'
}

const collectScopedItems = (
  state: UserExposedState,
  options: StateProjectionOptions
): ScopedPlayableItem[] => {
  const result: ScopedPlayableItem[] = []
  const seenBuckets = new Map<string, Set<ScopedPlayableItem['bucket']>>()

  const add = (
    item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined,
    bucket: ScopedPlayableItem['bucket']
  ) => {
    if (!item || item.type === 'ad') return
    let set = seenBuckets.get(item.uri)
    if (!set) {
      set = new Set()
      seenBuckets.set(item.uri, set)
    }
    if (set.has(bucket)) return
    set.add(bucket)
    result.push({ item, bucket })
  }

  // Priority 1: current & active transition decks
  add(state.current, 'current')
  if (options.transitions && state.transition?.status === 'active') {
    add(state.transition.from, 'current')
    add(state.transition.to, 'current')
  }

  // Priority 2: immediate next item (`queue[0]` and, when transitions are enabled, upcoming `transition.to`)
  if (state.queue.length > 0) {
    add(state.queue[0], 'next')
  }
  if (options.transitions && state.transition?.status === 'upcoming') {
    add(state.transition.to, 'next')
  }

  // Priority 3: visible queue items
  if (options.queue > 0 && state.queue.length > 0) {
    const limit = Math.min(options.queue, state.queue.length)
    for (let i = 0; i < limit; i++) {
      add(state.queue[i], 'queue')
    }
  }

  // Priority 4: visible previous items
  if (options.previous > 0 && state.previous.length > 0) {
    const limit = Math.min(options.previous, state.previous.length)
    for (let i = 0; i < limit; i++) {
      add(state.previous[i], 'previous')
    }
  }

  return result
}

const getPlayingUriCandidates = (exposedUri: string, state: UserExposedState): string[] => {
  const candidates: string[] = []
  const addUnique = (uri: string | undefined) => {
    if (uri && uri !== exposedUri && !candidates.includes(uri)) {
      candidates.push(uri)
    }
  }
  let suppressAliasFallback = false
  const appState = applicationStore.getState()
  const isExposedCurrent = Boolean(
    state.current && state.current.type === 'track' && state.current.uri === exposedUri
  )
  if (isExposedCurrent) {
    const isHealthyCurrentMatch = Boolean(
      appState.isStateHealthy &&
      (!appState.currentTrackUri || appState.resolvedForTrackUri === appState.currentTrackUri) &&
      (!appState.currentPlaybackId || state.current!.playbackId === appState.currentPlaybackId)
    )
    if (isHealthyCurrentMatch) {
      const currentRawUri = appState.currentTrackUri ?? appState.resolvedForTrackUri
      if (currentRawUri === exposedUri) {
        // Exposed URI IS already the active playing URI (including across bare pauses where
        // `currentTrackUri` is cleared while `resolvedForTrackUri` persists) — never override it
        // with a stale multi-hop alias (A -> B -> C) from an earlier play.
        suppressAliasFallback = true
      } else {
        addUnique(currentRawUri)
      }
    } else if (
      (!appState.isStateHealthy || !appState.currentTrackUri) &&
      appState.current &&
      appState.current.type === 'track' &&
      appState.current.uri === exposedUri &&
      appState.current.playbackId === state.current!.playbackId &&
      appState.resolvedForTrackUri
    ) {
      // While holding the prior healthy track during an unhealthy wait, consult the held track's
      // own `resolvedForTrackUri` rather than incoming `currentTrackUri` or stale alias history.
      if (appState.resolvedForTrackUri === exposedUri) {
        suppressAliasFallback = true
      } else {
        addUnique(appState.resolvedForTrackUri)
      }
    }
  }
  const activeRaw = getActiveTransitionRawTrackUris()
  if (
    activeRaw &&
    state.transition?.status === 'active' &&
    activeRaw.fromExposedUri === state.transition.from.uri &&
    activeRaw.toExposedUri === state.transition.to.uri
  ) {
    if (state.transition.from.uri === exposedUri) {
      if (activeRaw.fromRawTrackUri === exposedUri) {
        suppressAliasFallback = true
      } else {
        addUnique(activeRaw.fromRawTrackUri)
      }
    }
    if (state.transition.to.uri === exposedUri) {
      if (activeRaw.toRawTrackUri === exposedUri) {
        suppressAliasFallback = true
      } else {
        addUnique(activeRaw.toRawTrackUri)
      }
    }
  }
  if (
    appState.isStateHealthy &&
    appState.queueNextTracks?.some(
      (entry) =>
        entry?.uri === exposedUri &&
        typeof entry.metadata?.requested_uri === 'string' &&
        entry.metadata.requested_uri !== exposedUri
    )
  ) {
    suppressAliasFallback = true
  }
  if (!suppressAliasFallback) {
    for (const playingUri of getPlayingTrackUris(exposedUri)) {
      addUnique(playingUri)
    }
  }
  return candidates
}

const getRequestedUriCandidates = (exposedUri: string, state: UserExposedState): string[] => {
  const candidates: string[] = []
  const addUnique = (uri: string | undefined) => {
    if (uri && uri !== exposedUri && !candidates.includes(uri)) {
      candidates.push(uri)
    }
  }
  const appState = applicationStore.getState()
  if (
    appState.isStateHealthy &&
    state.current &&
    state.current.type === 'track' &&
    state.current.uri === exposedUri &&
    (!appState.currentTrackUri || appState.currentTrackUri === exposedUri) &&
    appState.resolvedForTrackUri === exposedUri &&
    (!appState.currentPlaybackId || state.current.playbackId === appState.currentPlaybackId)
  ) {
    addUnique(appState.currentTrackMetadata?.requested_uri)
  }
  if (appState.isStateHealthy && appState.queueNextTracks) {
    for (const nextItem of appState.queueNextTracks) {
      if (nextItem?.uri === exposedUri) {
        addUnique(nextItem.metadata?.requested_uri)
      }
    }
  }
  for (const requestedUri of getRequestedTrackUris(exposedUri)) {
    addUnique(requestedUri)
  }
  return candidates
}

const resolveRelinkedField = <T>(
  primaryUris: readonly string[],
  fallbackUris: readonly string[],
  getter: (uri: string) => T | null | undefined,
  options?: { treatPrimaryNullAsFinal?: boolean; allowPendingFallback?: boolean }
): T | null | undefined => {
  const treatPrimaryNullAsFinal = Boolean(options?.treatPrimaryNullAsFinal)
  const allowPendingFallback = Boolean(options?.allowPendingFallback)
  let sawPrimaryNull = false
  let sawPrimaryPending = false
  for (const uri of primaryUris) {
    const val = getter(uri)
    if (val !== undefined && val !== null) {
      return val
    }
    if (val === null) {
      sawPrimaryNull = true
    } else {
      sawPrimaryPending = true
    }
  }
  if (primaryUris.length > 0 && sawPrimaryPending && !sawPrimaryNull && !allowPendingFallback) {
    return undefined
  }
  let sawFallbackNull = false
  for (const fallbackUri of fallbackUris) {
    const fallbackVal = getter(fallbackUri)
    if (fallbackVal !== undefined && fallbackVal !== null) {
      return fallbackVal
    }
    if (fallbackVal === null) {
      sawFallbackNull = true
    }
  }
  if (sawPrimaryNull && (treatPrimaryNullAsFinal || fallbackUris.length === 0 || sawFallbackNull)) {
    return null
  }
  if (primaryUris.length === 0 && sawFallbackNull) {
    return null
  }
  return undefined
}

const resolveDescriptiveField = <T>(
  exposedUri: string,
  fallbackUris: readonly string[],
  getter: (uri: string) => T | null | undefined,
  allowPendingFallback = false
): T | null | undefined => {
  const direct = getter(exposedUri)
  if (direct !== undefined && direct !== null) {
    return direct
  }
  if (direct === undefined && !allowPendingFallback) {
    return undefined
  }
  let sawFallbackNull = false
  for (const fallbackUri of fallbackUris) {
    const val = getter(fallbackUri)
    if (val !== undefined && val !== null) {
      return val
    }
    if (val === null) {
      sawFallbackNull = true
    }
  }
  if (direct === null && (fallbackUris.length === 0 || sawFallbackNull)) {
    return null
  }
  return undefined
}

const recordShallowEqual = <T>(a: Record<string, T> | undefined, b: Record<string, T>): boolean => {
  if (!a) return false
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysB) {
    if (!Object.hasOwn(a, key) || !Object.is(a[key], b[key])) {
      return false
    }
  }
  return true
}

const collectUnbinnedAllowedUris = (
  scopedItems: readonly ScopedPlayableItem[],
  options: StateProjectionOptions
): Set<string> | null => {
  const metaOpts = options.meta
  if (!metaOpts || options.waveformBins !== null || (!metaOpts.waveform && !metaOpts.vocals)) {
    return null
  }
  const allowed = new Set<string>()
  for (const { item, bucket } of scopedItems) {
    if (allowed.size >= MAX_UNBINNED_TIMELINE_TRACKS) break
    if (item.type !== 'track' || item.isLocal) continue
    const wantsWave = metaOpts.waveform && scopeMatchesBucket(metaOpts.waveform, bucket)
    const wantsVocals = metaOpts.vocals && scopeMatchesBucket(metaOpts.vocals, bucket)
    if (wantsWave || wantsVocals) {
      allowed.add(item.uri)
    }
  }
  return allowed
}

const collectUnbinnedDemandUris = (
  state: UserExposedState,
  scopedItems: readonly ScopedPlayableItem[],
  options: StateProjectionOptions
): Set<string> | null => {
  const metaOpts = options.meta
  if (!metaOpts || options.waveformBins !== null || (!metaOpts.waveform && !metaOpts.vocals)) {
    return null
  }
  const allowed = collectUnbinnedAllowedUris(scopedItems, options)
  if (!allowed) {
    return null
  }

  const addLookaheadTrack = (
    item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined
  ): boolean => {
    if (!item || item.type !== 'track' || item.isLocal || allowed.has(item.uri)) {
      return false
    }
    allowed.add(item.uri)
    return true
  }

  const timelineScopes: SpotilocalMetaScope[] = []
  if (metaOpts.waveform) timelineScopes.push(metaOpts.waveform)
  if (metaOpts.vocals) timelineScopes.push(metaOpts.vocals)

  let wantsCurrentLookahead = false
  let wantsNextLookahead = false
  let wantsQueueLookahead = false
  for (const scope of timelineScopes) {
    if (scope === 'current') {
      wantsCurrentLookahead = true
    } else if (scope === 'next' || options.queue <= 0) {
      wantsNextLookahead = true
    } else {
      wantsQueueLookahead = true
    }
  }

  if (wantsCurrentLookahead) {
    addLookaheadTrack(state.queue[0])
    if (options.transitions && state.transition?.status === 'upcoming') {
      addLookaheadTrack(state.transition.to)
    }
  }
  if (wantsNextLookahead) {
    addLookaheadTrack(state.queue[0])
    if (options.transitions && state.transition?.status === 'upcoming') {
      addLookaheadTrack(state.transition.to)
    }
    addLookaheadTrack(state.queue[1])
  }
  if (wantsQueueLookahead) {
    if (options.transitions && state.transition?.status === 'upcoming') {
      addLookaheadTrack(state.transition.to)
    }
    const queueLimit = Math.min(state.queue.length, options.queue + QUEUE_PREFETCH_BUFFER)
    let added = 0
    for (let i = 0; i < queueLimit && added < QUEUE_PREFETCH_BUFFER; i++) {
      if (addLookaheadTrack(state.queue[i])) {
        added += 1
      }
    }
  }

  return allowed
}

export const projectWireMeta = (
  state: UserExposedState,
  options: StateProjectionOptions,
  prevMeta?: WireMeta
): WireMeta | undefined => {
  const metaOpts = options.meta
  if (!metaOpts) {
    return undefined
  }

  const scopedItems = collectScopedItems(state, options)

  // Determine which tracks are allowed unbinned full-res waveform/vocals (<= 5, prioritized).
  const unbinnedAllowedUris = collectUnbinnedAllowedUris(scopedItems, options)

  // Aggregate demanded fields per track URI across matching buckets.
  const fieldsByTrackUri = new Map<string, Set<keyof SpotilocalTrackMeta>>()
  const itemByUri = new Map<string, SpotilocalPlayableItem>()
  const albumUris = new Set<string>()
  const artistUris = new Set<string>()

  for (const { item, bucket } of scopedItems) {
    if (!itemByUri.has(item.uri)) {
      itemByUri.set(item.uri, item)
    }
    let fieldSet = fieldsByTrackUri.get(item.uri)
    for (const field of TRACK_META_FIELDS) {
      const scope = metaOpts[field]
      if (!scope || !scopeMatchesBucket(scope, bucket)) continue
      if (
        (field === 'waveform' || field === 'vocals') &&
        unbinnedAllowedUris !== null &&
        !unbinnedAllowedUris.has(item.uri)
      ) {
        continue
      }
      if (!fieldSet) {
        fieldSet = new Set()
        fieldsByTrackUri.set(item.uri, fieldSet)
      }
      fieldSet.add(field)
    }

    if (item.type === 'track' && !item.isLocal) {
      if (metaOpts.album && scopeMatchesBucket(metaOpts.album, bucket) && item.album.uri) {
        albumUris.add(item.album.uri)
      }
      if (metaOpts.artist && scopeMatchesBucket(metaOpts.artist, bucket)) {
        for (const artist of item.artists) {
          if (artist.uri) {
            artistUris.add(artist.uri)
          }
        }
      }
    }
  }

  const nextTracks: Record<string, WireTrackMeta> = {}
  for (const [uri, fields] of fieldsByTrackUri) {
    if (!isSafeSpotifyKey(uri)) continue
    const item = itemByUri.get(uri)
    if (!item) continue
    if (item.type === 'track' && item.isLocal) continue

    const playingUris = item.type === 'track' ? getPlayingUriCandidates(uri, state) : []
    const requestedUris =
      item.type === 'track' && playingUris.length === 0 ? getRequestedUriCandidates(uri, state) : []
    const audioPrimaryUris = playingUris.length > 0 ? playingUris : [uri]
    const audioFallbackUris = playingUris.length > 0 ? [uri] : requestedUris
    const allowAudioPendingFallback = playingUris.length > 0
    const descFallbackUris = playingUris.length > 0 ? playingUris : requestedUris
    const allowExtraMetadata = applicationStore.getState().userSettings.allowExtraMetadata
    const entry: WireTrackMeta = {}
    let hasAnyField = false

    for (const field of fields) {
      let val: unknown = undefined
      switch (field) {
        case 'colors':
          // Colors & widescreen belong strictly to the displayed release artwork.
          val = extendedMetadataCache.getTrackColors(uri)
          break
        case 'widescreen':
          val = extendedMetadataCache.getTrackWidescreen(uri)
          break
        case 'canvas':
          if (item.type === 'track') {
            // When `allowExtraMetadata` is OFF, Canvas is passive-only (observed on Spotify's
            // `playingUri` request). Treat a primary confirmed 404 (`null`) as final and allow
            // pending fallback across linked URIs (matching `lyrics`). When ON, actively fetched
            // Canvas queries `exposedUri` first with 404 fallback to `descFallbackUris`.
            val = allowExtraMetadata
              ? resolveDescriptiveField(
                  uri,
                  descFallbackUris,
                  (u) => extendedMetadataCache.getTrackCanvas(u),
                  false
                )
              : resolveRelinkedField(
                  audioPrimaryUris,
                  audioFallbackUris,
                  (u) => extendedMetadataCache.getTrackCanvas(u),
                  { treatPrimaryNullAsFinal: true, allowPendingFallback: true }
                )
          }
          break
        case 'audio':
          if (item.type === 'track') {
            val = resolveRelinkedField(
              audioPrimaryUris,
              audioFallbackUris,
              (u) => extendedMetadataCache.getTrackAudio(u),
              { allowPendingFallback: allowAudioPendingFallback }
            )
          }
          break
        case 'stats':
          if (item.type === 'track') {
            val = resolveDescriptiveField(uri, descFallbackUris, (u) =>
              extendedMetadataCache.getTrackStats(u)
            )
          }
          break
        case 'genres':
          if (item.type === 'track') {
            val = resolveDescriptiveField(uri, descFallbackUris, (u) =>
              extendedMetadataCache.getTrackGenres(u)
            )
          }
          break
        case 'catalog':
          if (item.type === 'track') {
            val = extendedMetadataCache.getTrackCatalogWithFallback(uri, descFallbackUris)
          }
          break
        case 'waveform':
          if (item.type === 'track') {
            val = resolveRelinkedField(
              audioPrimaryUris,
              audioFallbackUris,
              (u) => extendedMetadataCache.getTrackWaveformWire(u, options.waveformBins),
              { allowPendingFallback: allowAudioPendingFallback }
            )
          }
          break
        case 'beats':
          if (item.type === 'track') {
            val = resolveRelinkedField(
              audioPrimaryUris,
              audioFallbackUris,
              (u) => extendedMetadataCache.getTrackBeatsWire(u),
              { allowPendingFallback: allowAudioPendingFallback }
            )
          }
          break
        case 'vocals':
          if (item.type === 'track') {
            val = resolveRelinkedField(
              audioPrimaryUris,
              audioFallbackUris,
              (u) => extendedMetadataCache.getTrackVocalsWire(u, options.waveformBins),
              { allowPendingFallback: allowAudioPendingFallback }
            )
          }
          break
        case 'lyrics':
          if (item.type === 'track') {
            // Lyrics are always passive-only; allow pending fallback across linked URIs
            // while still treating a confirmed primary 404 (null) as final.
            val = resolveRelinkedField(
              audioPrimaryUris,
              audioFallbackUris,
              (u) => extendedMetadataCache.getTrackLyrics(u),
              { treatPrimaryNullAsFinal: true, allowPendingFallback: true }
            )
          }
          break
      }
      if (val !== undefined) {
        ;(entry as Record<string, unknown>)[field] = val
        hasAnyField = true
      }
    }

    if (hasAnyField) {
      const prevEntry =
        prevMeta?.tracks && Object.hasOwn(prevMeta.tracks, uri) ? prevMeta.tracks[uri] : undefined
      nextTracks[uri] = recordShallowEqual(
        prevEntry as Record<string, unknown> | undefined,
        entry as Record<string, unknown>
      )
        ? prevEntry!
        : entry
    }
  }

  const nextAlbums: Record<string, SpotilocalAlbumMeta | null> = {}
  for (const albumUri of albumUris) {
    if (!isSafeSpotifyKey(albumUri)) continue
    const val = extendedMetadataCache.getAlbumMeta(albumUri)
    if (val !== undefined) {
      nextAlbums[albumUri] = val
    }
  }

  const nextArtists: Record<string, SpotilocalArtistMeta | null> = {}
  for (const artistUri of artistUris) {
    if (!isSafeSpotifyKey(artistUri)) continue
    const val = extendedMetadataCache.getArtistMeta(artistUri)
    if (val !== undefined) {
      nextArtists[artistUri] = val
    }
  }

  const nextContexts: Record<string, SpotilocalContextMeta | null> = {}
  if (metaOpts.context && state.context && isSafeSpotifyKey(state.context.uri)) {
    const spec = canonicalizeContextUriForFetch(state.context.uri, state.context.type)
    if (spec) {
      const val = extendedMetadataCache.getContextMeta(spec.fetchUri, spec.isPlaylist)
      if (val !== undefined) {
        nextContexts[state.context.uri] = val
      }
    } else if (applicationStore.getState().userSettings.allowExtraMetadata) {
      nextContexts[state.context.uri] = null
    }
  }

  const tracks =
    prevMeta && recordShallowEqual(prevMeta.tracks, nextTracks) ? prevMeta.tracks : nextTracks
  const albums =
    prevMeta && recordShallowEqual(prevMeta.albums, nextAlbums) ? prevMeta.albums : nextAlbums
  const artists =
    prevMeta && recordShallowEqual(prevMeta.artists, nextArtists) ? prevMeta.artists : nextArtists
  const contexts =
    prevMeta && recordShallowEqual(prevMeta.contexts, nextContexts)
      ? prevMeta.contexts
      : nextContexts

  if (
    prevMeta &&
    tracks === prevMeta.tracks &&
    albums === prevMeta.albums &&
    artists === prevMeta.artists &&
    contexts === prevMeta.contexts
  ) {
    return prevMeta
  }

  return { tracks, albums, artists, contexts }
}

const diffBucket = <T>(
  prev: Record<string, T>,
  next: Record<string, T>
): { set?: Record<string, T>; removed?: string[] } => {
  if (prev === next) {
    return {}
  }
  let set: Record<string, T> | undefined
  let removed: string[] | undefined

  for (const key of Object.keys(prev)) {
    if (!isSafeSpotifyKey(key)) continue
    if (!Object.hasOwn(next, key)) {
      if (!removed) removed = []
      removed.push(key)
    }
  }
  for (const [key, val] of Object.entries(next)) {
    if (!isSafeSpotifyKey(key)) continue
    if (!Object.hasOwn(prev, key) || !Object.is(prev[key], val)) {
      if (!set) set = {}
      set[key] = val
    }
  }
  return { set, removed }
}

export const diffWireMeta = (prev: WireMeta, next: WireMeta): WireMetaPatch | null => {
  if (prev === next) {
    return null
  }
  const patch: WireMetaPatch = {}
  let changed = false

  if (prev.tracks !== next.tracks) {
    let tracksSet: Record<string, Partial<WireTrackMeta>> | undefined
    let tracksRemove: Record<string, true | Array<keyof SpotilocalTrackMeta>> | undefined

    for (const uri of Object.keys(prev.tracks)) {
      if (!isSafeSpotifyKey(uri)) continue
      if (!Object.hasOwn(next.tracks, uri)) {
        if (!tracksRemove) tracksRemove = {}
        tracksRemove[uri] = true
      } else {
        const prevEntry = prev.tracks[uri]
        const nextEntry = next.tracks[uri]
        if (prevEntry === nextEntry) continue
        const removedFields: Array<keyof SpotilocalTrackMeta> = []
        for (const field of Object.keys(prevEntry) as Array<keyof SpotilocalTrackMeta>) {
          if (!Object.hasOwn(nextEntry, field)) {
            removedFields.push(field)
          }
        }
        if (removedFields.length > 0) {
          if (!tracksRemove) tracksRemove = {}
          tracksRemove[uri] = removedFields
        }
      }
    }

    for (const [uri, nextEntry] of Object.entries(next.tracks)) {
      if (!isSafeSpotifyKey(uri)) continue
      const prevEntry = Object.hasOwn(prev.tracks, uri) ? prev.tracks[uri] : undefined
      if (prevEntry === nextEntry) continue
      let fieldPatch: Partial<WireTrackMeta> | undefined
      for (const [field, val] of Object.entries(nextEntry) as Array<
        [keyof SpotilocalTrackMeta, unknown]
      >) {
        if (
          !prevEntry ||
          !Object.hasOwn(prevEntry, field) ||
          !Object.is((prevEntry as Record<string, unknown>)[field], val)
        ) {
          if (!fieldPatch) fieldPatch = {}
          ;(fieldPatch as Record<string, unknown>)[field] = val
        }
      }
      if (fieldPatch) {
        if (!tracksSet) tracksSet = {}
        tracksSet[uri] = fieldPatch
      }
    }

    if (tracksSet) {
      patch.tracks = tracksSet
      changed = true
    }
    if (tracksRemove) {
      patch.remove = { ...patch.remove, tracks: tracksRemove }
      changed = true
    }
  }

  const albumDiff = diffBucket(prev.albums, next.albums)
  if (albumDiff.set) {
    patch.albums = albumDiff.set
    changed = true
  }
  if (albumDiff.removed) {
    patch.remove = { ...patch.remove, albums: albumDiff.removed }
    changed = true
  }

  const artistDiff = diffBucket(prev.artists, next.artists)
  if (artistDiff.set) {
    patch.artists = artistDiff.set
    changed = true
  }
  if (artistDiff.removed) {
    patch.remove = { ...patch.remove, artists: artistDiff.removed }
    changed = true
  }

  const contextDiff = diffBucket(prev.contexts, next.contexts)
  if (contextDiff.set) {
    patch.contexts = contextDiff.set
    changed = true
  }
  if (contextDiff.removed) {
    patch.remove = { ...patch.remove, contexts: contextDiff.removed }
    changed = true
  }

  return changed ? patch : null
}

const LOCAL_HOST_HEADER_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const LOCAL_WS_ORIGIN_RE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i
const ALLOWED_WIDGET_ASSET_RE = /^\/assets\/(?:web-widget|debug)-[A-Za-z0-9_-]+\.(js|css)$/
const DEV_WIDGET_PATH_RE =
  /^\/(@vite|@react-refresh|src\/renderer\/(?:web-widget|debug)|(?:web-widget|debug)\/src|node_modules)\//

export const isAllowedLocalHostHeader = (hostHeader: string | undefined): boolean => {
  if (!hostHeader) {
    return false
  }
  return LOCAL_HOST_HEADER_RE.test(hostHeader.trim())
}

const getSafeDevRendererOrigin = (): string | null => {
  try {
    if (!is.dev || electronApp?.isPackaged) {
      return null
    }
    return resolveSafeDevRendererOrigin(process.env['ELECTRON_RENDERER_URL'])
  } catch {
    return null
  }
}

export const isAllowedWebSocketOrigin = (originHeader: string | undefined): boolean => {
  const trimmed = originHeader?.trim()
  // Native/Node clients omit Origin; file:// sources send "null";
  // OBS Studio "Local file" Browser Sources use CEF's internal http://absolute/ scheme.
  if (!trimmed || trimmed === 'null' || trimmed.toLowerCase() === 'http://absolute') {
    return true
  }
  return LOCAL_WS_ORIGIN_RE.test(trimmed)
}

/**
 * Stricter origin check for playback control (`POST /api/command`) and search (`GET /api/search`).
 * - Allows localhost / 127.0.0.1 / [::1] and OBS Studio Local file (`http://absolute`).
 * - Rejects `Origin: null` (blocks `<iframe sandbox>` on public websites) and empty `Origin: ""`.
 * - When `Origin` is absent (curl/Node/Streamer.bot), still rejects `Sec-Fetch-Site: cross-site`
 *   to prevent cross-site `<img>`/`<script>`/`no-cors` probes from hitting `GET /api/search`.
 */
export const isAllowedLocalControlOrigin = (
  originHeader: string | undefined,
  secFetchSiteHeader?: string | string[]
): boolean => {
  if (originHeader === undefined) {
    const rawFetchSite = Array.isArray(secFetchSiteHeader)
      ? secFetchSiteHeader[0]
      : secFetchSiteHeader
    if (typeof rawFetchSite === 'string' && rawFetchSite.trim().toLowerCase() === 'cross-site') {
      return false
    }
    return true
  }
  const trimmed = originHeader.trim()
  if (!trimmed || trimmed.toLowerCase() === 'null') {
    return false
  }
  if (trimmed.toLowerCase() === 'http://absolute') {
    return true
  }
  return LOCAL_WS_ORIGIN_RE.test(trimmed)
}

export const isAllowedWidgetStaticPath = (pathname: string): boolean =>
  pathname === '/web-widget' ||
  pathname === '/web-widget/' ||
  pathname === '/web-widget/index.html' ||
  pathname === '/debug' ||
  pathname === '/debug/' ||
  pathname === '/debug/index.html' ||
  ALLOWED_WIDGET_ASSET_RE.test(pathname) ||
  (is.dev && !electronApp?.isPackaged && DEV_WIDGET_PATH_RE.test(pathname))

export const buildWidgetCsp = (port: string | number): string =>
  `connect-src http://localhost:${port} http://127.0.0.1:${port} http://[::1]:${port} ws://localhost:${port} ws://127.0.0.1:${port} ws://[::1]:${port}; default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.scdn.co https://*.spotifycdn.com`

const USER_STATE_KEYS: ReadonlyArray<keyof UserExposedState> = [
  'schemaVersion',
  'isPlaying',
  'isTransitionPreview',
  'shuffleMode',
  'repeatMode',
  'positionMs',
  'durationMs',
  'playbackSpeed',
  'lastUpdatedAt',
  'context',
  'device',
  'restrictions',
  'current',
  'transition',
  'queue',
  'previous'
]

export const diffUserState = (
  prev: UserExposedState,
  next: UserExposedState
): Partial<UserExposedState> | null => {
  const patch: Partial<UserExposedState> = {}
  let changed = false
  for (const key of USER_STATE_KEYS) {
    if (!Object.is(prev[key], next[key])) {
      ;(patch as Record<string, unknown>)[key] = next[key]
      changed = true
    }
  }
  return changed ? patch : null
}

let lastHealthyState: UserExposedState = userStateSlice(applicationStore.getState())
let isInitialized = false
let metaBroadcastScheduled = false

const app = express()
app.disable('x-powered-by')

// Reject non-loopback Host headers to defend against DNS rebinding.
app.use((req, res, next) => {
  if (!isAllowedLocalHostHeader(req.headers.host)) {
    res.sendStatus(403)
    return
  }
  next()
})

const server = http.createServer(app)
const wss = new WebSocketServer({
  server,
  maxPayload: WS_MAX_PAYLOAD_BYTES,
  verifyClient: ({ req }, callback) => {
    if (!isAllowedLocalHostHeader(req.headers.host)) {
      callback(false, 403, 'Forbidden host')
      return
    }
    if (!isAllowedWebSocketOrigin(req.headers.origin)) {
      callback(false, 403, 'Forbidden origin')
      return
    }
    if (wss.clients.size >= WS_MAX_CLIENTS) {
      callback(false, 503, 'Too many WebSocket connections')
      return
    }
    callback(true)
  }
})

const CORS_HEADER_NAME_LIST_RE =
  /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+(?:[\t ]*,[\t ]*[!#$%&'*+\-.^_`|~0-9A-Za-z]+)*$/

const applyLocalCorsHeaders = (req: express.Request, res: express.Response) => {
  res.setHeader('Vary', 'Origin')
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  if (origin && isAllowedWebSocketOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
  }
}

app.options(['/health', '/api/state'], (req, res) => {
  applyLocalCorsHeaders(req, res)
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
  const rawRequestedHeaders = req.headers['access-control-request-headers']
  const trimmedHeaders = typeof rawRequestedHeaders === 'string' ? rawRequestedHeaders.trim() : ''
  if (
    origin &&
    isAllowedWebSocketOrigin(origin) &&
    trimmedHeaders &&
    CORS_HEADER_NAME_LIST_RE.test(trimmedHeaders)
  ) {
    res.setHeader('Access-Control-Allow-Headers', trimmedHeaders)
    res.setHeader('Vary', 'Origin, Access-Control-Request-Headers')
  }
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  res.sendStatus(204)
})

const sendApiError = (
  res: express.Response,
  status: number,
  code: SpotilocalApiErrorCode,
  message: string,
  extra?: { retryAfterMs?: number; upstreamStatus?: number }
) => {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return
  }
  if (status === 429 && extra?.retryAfterMs !== undefined) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(extra.retryAfterMs / 1000))))
  }
  const payload: SpotilocalApiErrorResponse = {
    ok: false,
    error: {
      code,
      message,
      ...(extra?.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
      ...(extra?.upstreamStatus !== undefined ? { upstreamStatus: extra.upstreamStatus } : {})
    }
  }
  res.status(status).json(payload)
}

const applyStrictControlCors: express.RequestHandler = (req, res, next) => {
  res.setHeader('Vary', 'Origin')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  const rawOrigin = req.headers.origin
  const originHeader = typeof rawOrigin === 'string' ? rawOrigin : undefined
  if (!isAllowedLocalControlOrigin(originHeader, req.headers['sec-fetch-site'])) {
    sendApiError(
      res,
      403,
      'forbidden_origin',
      'Origin is not allowed for playback control, search, or lookup (use localhost, OBS Local file, or a non-browser client)'
    )
    return
  }
  const trimmedOrigin = originHeader?.trim()
  if (trimmedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', trimmedOrigin)
  }
  next()
}

const isJsonContentType = (contentTypeHeader: string | undefined): boolean => {
  if (typeof contentTypeHeader !== 'string') {
    return false
  }
  const mediaType = contentTypeHeader.split(';')[0]?.trim().toLowerCase()
  return mediaType === 'application/json'
}

const commandJsonParser = express.json({ limit: '16kb', strict: true })

const handleCommandJsonParseError: express.ErrorRequestHandler = (err, _req, res, _next) => {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return
  }
  const errorObj = err as { type?: string; status?: number }
  if (errorObj?.type === 'entity.too.large' || errorObj?.status === 413) {
    sendApiError(res, 413, 'payload_too_large', 'Command JSON payload exceeds 16 KB limit')
    return
  }
  if (errorObj?.type === 'charset.unsupported' || errorObj?.type === 'encoding.unsupported') {
    sendApiError(res, 415, 'unsupported_media_type', 'Unsupported charset or content encoding')
    return
  }
  if (errorObj?.type === 'request.aborted') {
    return
  }
  if (errorObj?.type === 'entity.parse.failed' || errorObj?.status === 400) {
    sendApiError(res, 400, 'invalid_request', 'Malformed JSON body')
    return
  }
  sendApiError(res, 400, 'invalid_request', 'Invalid request body')
}

app.get('/health', (req, res) => {
  applyLocalCorsHeaders(req, res)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  const state = applicationStore.getState()
  const payload: SpotilocalHealthResponse = {
    ok: true,
    version: __VERSION__,
    schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
    serverTime: Date.now(),
    isLoggedIn: state.isLoggedIn,
    isPlaying: state.isPlaying,
    capabilities: {
      extraMetadata: Boolean(state.userSettings.allowExtraMetadata),
      passiveLyrics: true,
      playbackControl: Boolean(state.userSettings.allowPlaybackControl),
      search: Boolean(state.userSettings.allowSearch),
      lookup: Boolean(state.userSettings.allowSearch || state.userSettings.allowExtraMetadata)
    }
  }
  res.json(payload)
})

const buildOneShotMetaDemand = (
  state: UserExposedState,
  options: StateProjectionOptions
): MetadataDemand | null => {
  const metaOpts = options.meta
  if (!metaOpts) {
    return null
  }
  const scopedItems = collectScopedItems(state, options)
  const unbinnedAllowedUris = collectUnbinnedAllowedUris(scopedItems, options)

  const trackTargets = new Map<
    string,
    {
      exposedUri: string
      playingUri?: string
      fallbackUri?: string
      itemType: TrackDemandTarget['itemType']
      isLocal: boolean
      fields: Set<SpotilocalMetaField>
      priority: 'high'
    }
  >()
  const albumUris = new Set<string>()
  const artistUris = new Set<string>()

  for (const { item, bucket } of scopedItems) {
    if (item.type === 'track' && item.isLocal) continue

    for (const field of TRACK_META_FIELDS) {
      const scope = metaOpts[field]
      if (!scope || !scopeMatchesBucket(scope, bucket)) continue
      if (
        (field === 'waveform' || field === 'vocals') &&
        unbinnedAllowedUris !== null &&
        !unbinnedAllowedUris.has(item.uri)
      ) {
        continue
      }
      let target = trackTargets.get(item.uri)
      if (!target) {
        const playingCandidates =
          item.type === 'track' ? getPlayingUriCandidates(item.uri, state) : []
        const requestedCandidates =
          item.type === 'track' && playingCandidates.length === 0
            ? getRequestedUriCandidates(item.uri, state)
            : []
        target = {
          exposedUri: item.uri,
          playingUri: playingCandidates[0],
          fallbackUri: requestedCandidates[0],
          itemType: item.type,
          isLocal: false,
          fields: new Set(),
          priority: 'high'
        }
        trackTargets.set(item.uri, target)
      }
      target.fields.add(field)
    }

    if (item.type === 'track') {
      if (metaOpts.album && scopeMatchesBucket(metaOpts.album, bucket) && item.album.uri) {
        albumUris.add(item.album.uri)
      }
      if (metaOpts.artist && scopeMatchesBucket(metaOpts.artist, bucket)) {
        for (const artist of item.artists) {
          if (artist.uri) {
            artistUris.add(artist.uri)
          }
        }
      }
    }
  }

  return {
    tracks: Array.from(trackTargets.values()),
    albums: Array.from(albumUris, (uri) => ({ uri, priority: 'high' as const })),
    artists: Array.from(artistUris, (uri) => ({ uri, priority: 'high' as const })),
    context:
      metaOpts.context && state.context
        ? { uri: state.context.uri, type: state.context.type }
        : null,
    pinnedUris: []
  }
}

app.get('/api/state', (req, res) => {
  applyLocalCorsHeaders(req, res)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Cache-Control', 'no-store')
  const options = parseStateQueryOptions(parseUrlSearchParams(req.url), { disablePatches: true })

  const sendStateSnapshot = () => {
    if (res.headersSent || res.writableEnded || res.destroyed) {
      return
    }
    const projected = projectUserState(lastHealthyState, options)
    const projectedDevices = options.devices
      ? resolveEffectiveConnectDevices(applicationStore.getState())
      : undefined
    const meta = projectWireMeta(lastHealthyState, options)
    const payload = buildWireState(projected, projectedDevices, meta)
    res.json(payload)
  }

  // Sync fast path (0 ms): no meta demanded, active fetching unavailable/disabled/backed off,
  // or all actively fetchable demanded entries are already cached.
  if (!options.meta || !extendedMetadataFetcher.canActivelyFetchNow()) {
    sendStateSnapshot()
    return
  }

  const oneShotDemand = buildOneShotMetaDemand(lastHealthyState, options)
  if (!oneShotDemand || !extendedMetadataFetcher.hasUnsatisfiedDemand(oneShotDemand)) {
    sendStateSnapshot()
    return
  }

  if (res.destroyed || res.writableEnded) {
    return
  }

  // Bounded cold wait (<= 1500 ms): trigger an immediate one-shot priority fetch for missing
  // demanded entries without leaving permanent demand behind, resolving early as soon as entries
  // land in cache, the one-shot fetch settles, or the client disconnects.
  let settled = false
  let timer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeCache: (() => void) | null = null
  let unsubscribeRuntime: (() => void) | null = null

  const cleanup = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (unsubscribeCache) {
      unsubscribeCache()
      unsubscribeCache = null
    }
    if (unsubscribeRuntime) {
      unsubscribeRuntime()
      unsubscribeRuntime = null
    }
    req.off?.('close', onReqClose)
    res.off?.('close', onResClose)
  }

  const finish = (sendResponse: boolean) => {
    if (settled) {
      return
    }
    settled = true
    cleanup()
    if (sendResponse) {
      sendStateSnapshot()
    }
  }

  const onReqClose = () => {
    // On Node 16+, normal GET EOF emits req 'close' with req.complete === true while res.destroyed
    // is false; only cancel when the request was aborted/incomplete or the socket was destroyed.
    if (!req.complete || res.destroyed) {
      finish(false)
    }
  }

  const onResClose = () => {
    if (!res.writableEnded) {
      finish(false)
    }
  }

  req.on?.('close', onReqClose)
  res.on?.('close', onResClose)

  unsubscribeCache = extendedMetadataCache.subscribe(() => {
    if (
      !extendedMetadataFetcher.canActivelyFetchNow() ||
      !extendedMetadataFetcher.hasUnsatisfiedDemand(oneShotDemand)
    ) {
      finish(true)
    }
  })

  unsubscribeRuntime = applicationStore.subscribe(
    (s) =>
      s.isLoggedIn === true && s.userSettings.enableWebWidget && s.userSettings.allowExtraMetadata,
    (canFetch) => {
      if (!canFetch) {
        finish(true)
      }
    }
  )

  timer = setTimeout(() => {
    finish(true)
  }, COLD_HTTP_META_WAIT_MS)
  timer.unref?.()

  void extendedMetadataFetcher.fetchOneShotDemand(oneShotDemand).finally(() => {
    finish(true)
  })
})

// --- Playback control & queue mutations (`POST /api/command`) ---

app.options('/api/command', applyStrictControlCors, (_req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Access-Control-Max-Age', '600')
  res.sendStatus(204)
})

app.post(
  '/api/command',
  applyStrictControlCors,
  (_req, res, next) => {
    if (!applicationStore.getState().userSettings.allowPlaybackControl) {
      sendApiError(
        res,
        403,
        'feature_disabled',
        'Playback control is disabled in Spotilocal Preferences'
      )
      return
    }
    next()
  },
  (req, res, next) => {
    const rawContentType = req.headers['content-type']
    const contentType = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType
    if (!isJsonContentType(contentType)) {
      sendApiError(
        res,
        415,
        'unsupported_media_type',
        'POST /api/command requires Content-Type: application/json'
      )
      return
    }
    next()
  },
  commandJsonParser,
  handleCommandJsonParseError,
  async (req, res) => {
    if (!applicationStore.getState().userSettings.allowPlaybackControl) {
      sendApiError(
        res,
        403,
        'feature_disabled',
        'Playback control is disabled in Spotilocal Preferences'
      )
      return
    }
    if (res.destroyed || res.writableEnded) {
      return
    }
    const abortController = new AbortController()
    let settled = false
    const cleanup = () => {
      req.off?.('close', onReqClose)
      res.off?.('close', onResClose)
    }
    const abortIfDisconnected = () => {
      if (!settled && !abortController.signal.aborted) {
        abortController.abort()
      }
    }
    const onReqClose = () => {
      if (!req.complete || res.destroyed) {
        abortIfDisconnected()
      }
    }
    const onResClose = () => {
      if (!res.writableEnded) {
        abortIfDisconnected()
      }
    }
    req.on?.('close', onReqClose)
    res.on?.('close', onResClose)

    try {
      const result = await spotifyCommandController.execute(req.body, {
        signal: abortController.signal
      })
      settled = true
      cleanup()
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        if (result && typeof result === 'object' && 'uid' in result) {
          res.status(200).json({ ok: true, uid: result.uid })
        } else {
          res.status(200).json({ ok: true })
        }
      }
    } catch (error) {
      settled = true
      cleanup()
      if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
        return
      }
      if (error instanceof SpotifyApiError) {
        sendApiError(res, error.status, error.code, error.message, {
          retryAfterMs: error.retryAfterMs,
          upstreamStatus: error.upstreamStatus
        })
        return
      }
      logger.warn('web-widget', 'Unexpected error executing /api/command', error)
      sendApiError(res, 502, 'upstream_error', 'Unexpected error executing playback command')
    }
  }
)

app.all('/api/command', applyStrictControlCors, (_req, res) => {
  res.setHeader('Allow', 'POST, OPTIONS')
  sendApiError(res, 405, 'method_not_allowed', 'Use POST /api/command')
})

// --- Catalog track search (`GET /api/search`) ---

app.options('/api/search', applyStrictControlCors, (_req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Max-Age', '600')
  res.sendStatus(204)
})

// Explicitly reject HEAD before app.get so Express 4 does not trigger upstream Pathfinder calls on HEAD.
app.head('/api/search', applyStrictControlCors, (_req, res) => {
  res.setHeader('Allow', 'GET, OPTIONS')
  sendApiError(res, 405, 'method_not_allowed', 'Use GET /api/search')
})

app.get('/api/search', applyStrictControlCors, async (req, res) => {
  if (!applicationStore.getState().userSettings.allowSearch) {
    sendApiError(
      res,
      403,
      'feature_disabled',
      'Catalog search is disabled in Spotilocal Preferences'
    )
    return
  }

  if (res.destroyed || res.writableEnded) {
    return
  }

  const abortController = new AbortController()
  let settled = false
  const cleanup = () => {
    req.off?.('close', onReqClose)
    res.off?.('close', onResClose)
  }
  const abortIfDisconnected = () => {
    if (!settled && !abortController.signal.aborted) {
      abortController.abort()
    }
  }
  const onReqClose = () => {
    if (!req.complete || res.destroyed) {
      abortIfDisconnected()
    }
  }
  const onResClose = () => {
    if (!res.writableEnded) {
      abortIfDisconnected()
    }
  }
  req.on?.('close', onReqClose)
  res.on?.('close', onResClose)

  try {
    const result = await spotifySearchClient.search(
      {
        q: req.query?.q,
        limit: req.query?.limit,
        offset: req.query?.offset
      },
      { signal: abortController.signal }
    )
    settled = true
    cleanup()
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.status(200).json(result)
    }
  } catch (error) {
    settled = true
    cleanup()
    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      return
    }
    if (error instanceof SpotifyApiError) {
      sendApiError(res, error.status, error.code, error.message, {
        retryAfterMs: error.retryAfterMs,
        upstreamStatus: error.upstreamStatus
      })
      return
    }
    logger.warn('web-widget', 'Unexpected error executing /api/search', error)
    sendApiError(res, 502, 'upstream_error', 'Unexpected error executing catalog search')
  }
})

app.all('/api/search', applyStrictControlCors, (_req, res) => {
  res.setHeader('Allow', 'GET, OPTIONS')
  sendApiError(res, 405, 'method_not_allowed', 'Use GET /api/search')
})

// --- Catalog track lookup (`GET /api/lookup`) ---

app.options('/api/lookup', applyStrictControlCors, (_req, res) => {
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Max-Age', '600')
  res.sendStatus(204)
})

app.head('/api/lookup', applyStrictControlCors, (_req, res) => {
  res.setHeader('Allow', 'GET, OPTIONS')
  sendApiError(res, 405, 'method_not_allowed', 'Use GET /api/lookup')
})

app.get('/api/lookup', applyStrictControlCors, async (req, res) => {
  const settings = applicationStore.getState().userSettings
  if (!settings.allowSearch && !settings.allowExtraMetadata) {
    sendApiError(
      res,
      403,
      'feature_disabled',
      'Track lookup requires Allow catalog search or Allow fetching extra metadata in Spotilocal Preferences'
    )
    return
  }

  if (res.destroyed || res.writableEnded) {
    return
  }

  const abortController = new AbortController()
  let settled = false
  const cleanup = () => {
    req.off?.('close', onReqClose)
    res.off?.('close', onResClose)
  }
  const abortIfDisconnected = () => {
    if (!settled && !abortController.signal.aborted) {
      abortController.abort()
    }
  }
  const onReqClose = () => {
    if (!req.complete || res.destroyed) {
      abortIfDisconnected()
    }
  }
  const onResClose = () => {
    if (!res.writableEnded) {
      abortIfDisconnected()
    }
  }
  req.on?.('close', onReqClose)
  res.on?.('close', onResClose)

  try {
    const result = await spotifyLookupService.lookup(
      {
        uri: req.query?.uri,
        meta: req.query?.meta,
        waveformBins: req.query?.waveformBins
      },
      { signal: abortController.signal }
    )
    settled = true
    cleanup()
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.status(200).json(result)
    }
  } catch (error) {
    settled = true
    cleanup()
    if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
      return
    }
    if (error instanceof SpotifyApiError) {
      sendApiError(res, error.status, error.code, error.message, {
        retryAfterMs: error.retryAfterMs,
        upstreamStatus: error.upstreamStatus
      })
      return
    }
    logger.warn('web-widget', 'Unexpected error executing /api/lookup', error)
    sendApiError(res, 502, 'upstream_error', 'Unexpected error executing track lookup')
  }
})

app.all('/api/lookup', applyStrictControlCors, (_req, res) => {
  res.setHeader('Allow', 'GET, OPTIONS')
  sendApiError(res, 405, 'method_not_allowed', 'Use GET /api/lookup')
})

app.use((req, res, next) => {
  // Check req.path (never req.url) so query strings like `?web-widget` cannot bypass the allowlist.
  if (!isAllowedWidgetStaticPath(req.path)) {
    res.sendStatus(404)
    return
  }
  const boundPort = (server.address() as AddressInfo | null)?.port
  const port = String(boundPort || applicationStore.getState().userSettings.webWidgetPort)
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', buildWidgetCsp(port))
  next()
})

export const buildDevRendererRedirectUrl = (
  rendererUrl: string,
  reqPath: string,
  rawUrl: string | undefined,
  port: number
): string => {
  const params = parseUrlSearchParams(rawUrl)
  params.set('__wsport', String(port))
  const normalizedBase = rendererUrl.replace(/\/+$/, '')
  const normalizedPath =
    reqPath === '/web-widget' ? '/web-widget/' : reqPath === '/debug' ? '/debug/' : reqPath
  return `${normalizedBase}${normalizedPath}?${params.toString()}`
}

const devRendererOrigin = getSafeDevRendererOrigin()
if (devRendererOrigin) {
  app.use((req, res) => {
    const boundPort = (server.address() as AddressInfo | null)?.port
    const port = boundPort || applicationStore.getState().userSettings.webWidgetPort
    res.redirect(307, buildDevRendererRedirectUrl(devRendererOrigin, req.path, req.url, port))
  })
} else {
  app.use(express.static(join(__dirname, '../renderer')))
}

let isAllocatingPort = false
let isStartingServer = false
let activeListenPort: number | null = null
let isClosingServer = false
let unsubscribeWidgetSettings: (() => void) | null = null

server.on('error', (err: NodeJS.ErrnoException) => {
  const failedPort = activeListenPort
  isStartingServer = false
  activeListenPort = null
  const latest = applicationStore.getState()
  const portChangedWhileStarting =
    failedPort !== null &&
    latest.userSettings.enableWebWidget &&
    latest.userSettings.webWidgetPort !== failedPort
  logger.error('web-widget', 'HTTP/WS server error', err)
  if (portChangedWhileStarting) {
    if (latest.webWidgetPortError) {
      applicationStore.setState({ webWidgetPortError: false })
    } else if (isInitialized) {
      void resolveCurrentState(latest)
    }
    return
  }
  if (
    isInitialized &&
    latest.userSettings.enableWebWidget &&
    (err.code === 'EADDRINUSE' || err.code === 'EACCES')
  ) {
    applicationStore.setState({ webWidgetPortError: true })
  }
})

wss.on('error', (err) => {
  // WebSocketServer forwards http.Server errors onto `wss` before subsequent `server` listeners;
  // handling it here prevents an uncaught exception from aborting `server.on('error')`.
  logger.error('web-widget', 'WebSocket server error', err)
})

type ClientSubscription = {
  disablePatches: boolean
  options: StateProjectionOptions
  lastProjected?: UserExposedState
  lastDevices?: SpotilocalConnectDevice[]
  lastMetaSnapshot?: WireMeta
}

const aliveSockets = new WeakMap<WebSocket, boolean>()
const initializedClients = new WeakSet<WebSocket>()
const clientSubscriptions = new WeakMap<WebSocket, ClientSubscription>()

const DEFAULT_SUBSCRIPTION_OPTIONS: StateProjectionOptions = parseStateQueryOptions(
  new URLSearchParams()
)
const DEVICES_PROJECTION_OPTIONS: StateProjectionOptions = parseStateQueryOptions(
  new URLSearchParams('devices=true')
)
let lastProjectedConnectDevices: SpotilocalConnectDevice[] = EMPTY_DEVICES

const resolveEffectiveConnectDevices = (appState: ApplicationState): SpotilocalConnectDevice[] => {
  const next = projectConnectDevices(
    appState,
    DEVICES_PROJECTION_OPTIONS,
    lastProjectedConnectDevices
  )!
  lastProjectedConnectDevices = next
  return next
}

const collectQueuePreresolveUris = (appState: ApplicationState): string[] => {
  const nextTracks = appState.queueNextTracks
  if (!nextTracks || nextTracks.length === 0) {
    return []
  }
  const uris: string[] = []
  const seen = new Set<string>()
  for (const entry of nextTracks) {
    if (!entry || typeof entry.uri !== 'string' || !entry.uri.startsWith('spotify:track:')) {
      continue
    }
    const meta = entry.metadata
    if (
      meta?.hidden === 'true' ||
      meta?.removed === 'true' ||
      meta?.hidden_in_queue === 'true' ||
      meta?.is_advertisement === 'true' ||
      entry.provider === 'ad' ||
      entry.provider === 'interruption' ||
      (Array.isArray(entry.removed) && entry.removed.length > 0)
    ) {
      continue
    }
    if (seen.has(entry.uri)) {
      continue
    }
    seen.add(entry.uri)
    uris.push(entry.uri)
    if (uris.length >= QUEUE_PRERESOLVE_LIMIT) {
      break
    }
  }
  return uris
}

const hasDirectLiveTrackArtwork = (appState: ApplicationState, uri: string): boolean => {
  const existing = Object.hasOwn(appState.trackMap, uri) ? appState.trackMap[uri] : undefined
  return Boolean(
    existing &&
    existing.uri === uri &&
    !isSyntheticTrack(existing) &&
    Object.hasOwn(appState.albumMap, existing.albumUri) &&
    Object.hasOwn(appState.imageUriUrlMap, existing.albumUri)
  )
}

const EMPTY_DEMAND: MetadataDemand = {
  tracks: [],
  albums: [],
  artists: [],
  context: null,
  pinnedUris: [],
  priorityTrackV4Uris: [],
  queuePreresolveUris: []
}
let hasNonEmptyDemand = false

const recomputeMetaDemand = () => {
  const state = lastHealthyState
  const appState = applicationStore.getState()
  if (!appState.userSettings.enableWebWidget) {
    if (hasNonEmptyDemand) {
      hasNonEmptyDemand = false
      extendedMetadataFetcher.setDemand(EMPTY_DEMAND)
    }
    return
  }
  const trackTargets = new Map<
    string,
    {
      exposedUri: string
      playingUri?: string
      fallbackUri?: string
      itemType: TrackDemandTarget['itemType']
      isLocal: boolean
      fields: Set<SpotilocalMetaField>
      priority: 'high' | 'low'
    }
  >()
  const albumPriority = new Map<string, 'high' | 'low'>()
  const artistPriority = new Map<string, 'high' | 'low'>()
  let wantsContext = false

  const addTrackDemandByUri = (
    exposedUri: string,
    itemType: TrackDemandTarget['itemType'],
    field: SpotilocalMetaField,
    priority: 'high' | 'low',
    opts?: { playingUri?: string; fallbackUri?: string }
  ) => {
    let target = trackTargets.get(exposedUri)
    if (!target) {
      target = {
        exposedUri,
        playingUri: opts?.playingUri,
        fallbackUri: opts?.fallbackUri,
        itemType,
        isLocal: false,
        fields: new Set(),
        priority
      }
      trackTargets.set(exposedUri, target)
    }
    target.fields.add(field)
    if (priority === 'high') {
      target.priority = 'high'
    }
  }

  const addTrackDemand = (
    item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined,
    field: SpotilocalMetaField,
    priority: 'high' | 'low'
  ) => {
    if (!item || item.type === 'ad') return
    if (item.type === 'track' && item.isLocal) return
    if (!trackTargets.has(item.uri)) {
      const playingCandidates =
        item.type === 'track' ? getPlayingUriCandidates(item.uri, state) : []
      const requestedCandidates =
        item.type === 'track' && playingCandidates.length === 0
          ? getRequestedUriCandidates(item.uri, state)
          : []
      addTrackDemandByUri(item.uri, item.type, field, priority, {
        playingUri: playingCandidates[0],
        fallbackUri: requestedCandidates[0]
      })
      return
    }
    addTrackDemandByUri(item.uri, item.type, field, priority)
  }

  const addAlbumDemand = (uri: string | null | undefined, priority: 'high' | 'low') => {
    if (!uri) return
    const prev = albumPriority.get(uri)
    if (!prev || priority === 'high') {
      albumPriority.set(uri, priority)
    }
  }

  const addArtistDemand = (uri: string | null | undefined, priority: 'high' | 'low') => {
    if (!uri) return
    const prev = artistPriority.get(uri)
    if (!prev || priority === 'high') {
      artistPriority.set(uri, priority)
    }
  }

  const applyItemForField = (
    item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined,
    field: SpotilocalMetaField,
    priority: 'high' | 'low',
    prewarmCanonical = false
  ) => {
    if (!item || item.type === 'ad') return
    if (field === 'album') {
      if (item.type === 'track' && !item.isLocal) {
        addAlbumDemand(item.album.uri, priority)
        if (prewarmCanonical) {
          const canonicalUri = extendedMetadataCache.getTrackV4(item.uri)?.canonicalUri
          if (canonicalUri && canonicalUri !== item.uri) {
            const canonTrack = Object.hasOwn(appState.trackMap, canonicalUri)
              ? appState.trackMap[canonicalUri]
              : undefined
            if (canonTrack && canonTrack.uri === canonicalUri && !isSyntheticTrack(canonTrack)) {
              addAlbumDemand(canonTrack.albumUri, 'low')
            }
          }
        }
      }
      return
    }
    if (field === 'artist') {
      if (item.type === 'track' && !item.isLocal) {
        for (const artist of item.artists) {
          addArtistDemand(artist.uri, priority)
        }
        if (prewarmCanonical) {
          const canonicalUri = extendedMetadataCache.getTrackV4(item.uri)?.canonicalUri
          if (canonicalUri && canonicalUri !== item.uri) {
            const canonTrack = Object.hasOwn(appState.trackMap, canonicalUri)
              ? appState.trackMap[canonicalUri]
              : undefined
            if (canonTrack && canonTrack.uri === canonicalUri && !isSyntheticTrack(canonTrack)) {
              for (const artistUri of canonTrack.artistUris) {
                addArtistDemand(artistUri, 'low')
              }
            }
          }
        }
      }
      return
    }
    if (field === 'context') {
      return
    }
    addTrackDemand(item, field, priority)
    // When a queued/upcoming track has a distinct `EXT_TRACK_V4.canonicalUri`, pre-warm the
    // demanded fields (waveform, beats, colors, audio, etc.) on `canonicalUri` too so switching
    // into a relinked track renders with zero flash (while keeping `item.uri` warm for non-relinked tracks).
    if (prewarmCanonical && item.type === 'track' && !item.isLocal) {
      const canonicalUri = extendedMetadataCache.getTrackV4(item.uri)?.canonicalUri
      if (canonicalUri && canonicalUri !== item.uri && canonicalUri.startsWith('spotify:track:')) {
        addTrackDemandByUri(canonicalUri, 'track', field, 'low', { fallbackUri: item.uri })
      }
    }
  }

  const currentDemandedTrackFields = new Set<SpotilocalMetaField>()
  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) continue
    const sub = clientSubscriptions.get(client)
    const metaOpts = sub?.options.meta
    if (!sub || !metaOpts) continue

    const clientUnbinnedAllowedUris = collectUnbinnedDemandUris(
      state,
      collectScopedItems(state, sub.options),
      sub.options
    )
    const applyForClient = (
      item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined,
      field: SpotilocalMetaField,
      priority: 'high' | 'low',
      prewarmCanonical = false
    ) => {
      if (!item || item.type === 'ad') return
      if (
        (field === 'waveform' || field === 'vocals') &&
        clientUnbinnedAllowedUris !== null &&
        !clientUnbinnedAllowedUris.has(item.uri)
      ) {
        return
      }
      applyItemForField(item, field, priority, prewarmCanonical)
    }

    for (const [rawField, scope] of Object.entries(metaOpts) as Array<
      [SpotilocalMetaField, SpotilocalMetaScope]
    >) {
      if (rawField === 'context') {
        wantsContext = true
        continue
      }
      if (rawField !== 'album' && rawField !== 'artist') {
        currentDemandedTrackFields.add(rawField)
      }

      // 1. Current + active transition decks -> high priority
      applyForClient(state.current, rawField, 'high')
      if (sub.options.transitions && state.transition?.status === 'active') {
        applyForClient(state.transition.from, rawField, 'high')
        applyForClient(state.transition.to, rawField, 'high')
      }

      // 2. Scope-specific immediate items + low-priority server-cache lookahead
      if (scope === 'current') {
        // Low-priority pre-warm next incoming track so track changes & transitions are instant
        // with zero extra WS traffic.
        applyForClient(state.queue[0], rawField, 'low', true)
        if (sub.options.transitions && state.transition?.status === 'upcoming') {
          applyForClient(state.transition.to, rawField, 'low', true)
        }
      } else {
        // `:next` / `:queue` / `:all` -> immediate next track(s) at high priority even when `queue === 0`
        applyForClient(state.queue[0], rawField, 'high', true)
        if (sub.options.transitions && state.transition?.status === 'upcoming') {
          applyForClient(state.transition.to, rawField, 'high', true)
        }

        if (scope === 'next' || sub.options.queue <= 0) {
          // Low-priority pre-warm `queue[1]` so an "Up Next" display is instant on track change.
          applyForClient(state.queue[1], rawField, 'low', true)
        } else {
          // `:queue` / `:all` with `queue > 0` -> bounded to `client.options.queue` (+2 pre-queue buffer)
          const queueLimit = Math.min(state.queue.length, sub.options.queue + QUEUE_PREFETCH_BUFFER)
          for (let i = 1; i < queueLimit; i++) {
            applyForClient(state.queue[i], rawField, 'low', true)
          }
        }

        // `:all` -> bounded to `client.options.previous`
        if (scope === 'all' && sub.options.previous > 0) {
          const prevLimit = Math.min(state.previous.length, sub.options.previous)
          for (let i = 0; i < prevLimit; i++) {
            applyForClient(state.previous[i], rawField, 'low')
          }
        }
      }
    }
  }

  // Always pin currently referenced playback URIs (including relinked counterparts) so LRU never evicts them.
  const pinnedSet = new Set<string>()
  const pinItem = (item: SpotilocalCurrent | SpotilocalPlayableItem | null | undefined) => {
    if (!item || item.type === 'ad') return
    pinnedSet.add(item.uri)
    if (item.type === 'track') {
      for (const playingUri of getPlayingUriCandidates(item.uri, state)) {
        pinnedSet.add(playingUri)
      }
      for (const requestedUri of getRequestedUriCandidates(item.uri, state)) {
        pinnedSet.add(requestedUri)
      }
      if (item.album.uri) pinnedSet.add(item.album.uri)
      for (const artist of item.artists) {
        if (artist.uri) pinnedSet.add(artist.uri)
      }
    }
  }
  pinItem(state.current)
  if (state.transition) {
    pinItem(state.transition.from)
    pinItem(state.transition.to)
  }
  for (const qItem of state.queue) pinItem(qItem)
  for (const pItem of state.previous) pinItem(pItem)
  if (state.context) {
    pinnedSet.add(state.context.uri)
    const spec = canonicalizeContextUriForFetch(state.context.uri, state.context.type)
    if (spec) pinnedSet.add(spec.fetchUri)
  }

  const priorityTrackV4Uris: string[] = []
  const needsCurrentDirectV4 = Boolean(
    appState.currentTrackUri &&
    appState.currentTrackUri.startsWith('spotify:track:') &&
    !hasDirectLiveTrackArtwork(appState, appState.currentTrackUri) &&
    (!appState.isStateHealthy ||
      ((appState.rawIsPlaying || appState.rawIsBuffering) &&
        appState.current?.type === 'track' &&
        appState.current.uri !== appState.currentTrackUri))
  )
  if (needsCurrentDirectV4 && appState.currentTrackUri) {
    priorityTrackV4Uris.push(appState.currentTrackUri)
    pinnedSet.add(appState.currentTrackUri)
    // Also start fetching demanded `current`-scope metadata (waveform, beats, colors, audio, etc.)
    // for the cold incoming track in parallel with V2/V4 resolution so it lands with minimal delay.
    if (currentDemandedTrackFields.size > 0) {
      const incomingRequestedUri = appState.currentTrackMetadata?.requested_uri
      const fallbackUri =
        incomingRequestedUri && incomingRequestedUri !== appState.currentTrackUri
          ? incomingRequestedUri
          : undefined
      for (const field of currentDemandedTrackFields) {
        addTrackDemandByUri(appState.currentTrackUri, 'track', field, 'high', { fallbackUri })
      }
    }
  }

  const queuePreresolveUris = collectQueuePreresolveUris(appState)
  const cachedRehydrateCandidates: string[] = [...priorityTrackV4Uris]
  for (const queueUri of queuePreresolveUris) {
    pinnedSet.add(queueUri)
    cachedRehydrateCandidates.push(queueUri)
    const cachedCanonical = extendedMetadataCache.getTrackV4(queueUri)?.canonicalUri
    if (cachedCanonical) {
      pinnedSet.add(cachedCanonical)
      cachedRehydrateCandidates.push(cachedCanonical)
      const canonTrack = Object.hasOwn(appState.trackMap, cachedCanonical)
        ? appState.trackMap[cachedCanonical]
        : undefined
      if (canonTrack && canonTrack.uri === cachedCanonical && !isSyntheticTrack(canonTrack)) {
        pinnedSet.add(canonTrack.albumUri)
      }
    }
  }

  // If `trackMap` / `imageUriUrlMap` FIFO-evicted a track whose `EXT_TRACK_V4` is still cached
  // in `extendedMetadataCache`, re-hydrate it via a microtask without waiting for a network refetch.
  if (
    appState.isLoggedIn === true &&
    appState.userSettings.enableWebWidget &&
    appState.userSettings.allowExtraMetadata &&
    cachedRehydrateCandidates.length > 0
  ) {
    const entriesToRehydrate: HydratedTrackV4Entry[] = []
    for (const candidateUri of cachedRehydrateCandidates) {
      if (hasDirectLiveTrackArtwork(appState, candidateUri)) continue
      const cachedV4 = extendedMetadataCache.getTrackV4(candidateUri)
      if (
        cachedV4?.trackInfo &&
        (!cachedV4.trackInfo.uri || cachedV4.trackInfo.uri === candidateUri)
      ) {
        entriesToRehydrate.push({ entityUri: candidateUri, decoded: cachedV4 })
      }
    }
    if (entriesToRehydrate.length > 0) {
      scheduleCachedTrackV4Rehydration(entriesToRehydrate)
    }
  }

  const demand: MetadataDemand = {
    tracks: Array.from(trackTargets.values()),
    albums: Array.from(albumPriority.entries()).map(([uri, priority]) => ({ uri, priority })),
    artists: Array.from(artistPriority.entries()).map(([uri, priority]) => ({ uri, priority })),
    context:
      wantsContext && state.context ? { uri: state.context.uri, type: state.context.type } : null,
    pinnedUris: Array.from(pinnedSet),
    priorityTrackV4Uris,
    queuePreresolveUris
  }
  hasNonEmptyDemand =
    demand.tracks.length > 0 ||
    demand.albums.length > 0 ||
    demand.artists.length > 0 ||
    demand.context !== null ||
    demand.pinnedUris.length > 0 ||
    (demand.priorityTrackV4Uris?.length ?? 0) > 0 ||
    (demand.queuePreresolveUris?.length ?? 0) > 0
  extendedMetadataFetcher.setDemand(demand)
}

const terminateAllClientsAndClose = () => {
  for (const client of wss.clients) {
    initializedClients.delete(client)
    clientSubscriptions.delete(client)
    client.terminate()
  }
  recomputeMetaDemand()
  server.close()
  server.closeAllConnections()
}

let heartbeatInterval: ReturnType<typeof setInterval> | null = null

const startHeartbeatInterval = () => {
  if (heartbeatInterval !== null) {
    return
  }
  heartbeatInterval = setInterval(() => {
    let terminatedAny = false
    for (const client of wss.clients) {
      if (aliveSockets.get(client) === false) {
        logger.warn(
          'web-widget',
          'Terminating unresponsive WebSocket client (missed heartbeat pong)'
        )
        initializedClients.delete(client)
        clientSubscriptions.delete(client)
        client.terminate()
        terminatedAny = true
        continue
      }
      aliveSockets.set(client, false)
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.ping()
        } catch {
          // Socket may already be closing; heartbeat terminates dead clients next tick.
        }
      }
    }
    if (terminatedAny) {
      recomputeMetaDemand()
    }
  }, WS_PING_INTERVAL_MS)
  heartbeatInterval.unref?.()
}

const stopHeartbeatInterval = () => {
  if (heartbeatInterval !== null) {
    clearInterval(heartbeatInterval)
    heartbeatInterval = null
  }
}

server.on('listening', () => {
  isStartingServer = false
  activeListenPort = null
  logger.info('web-widget', 'Listening', server.address())
  applicationStore.setState({ webWidgetPortError: false })
  if (!isInitialized) {
    if (!isClosingServer) {
      isClosingServer = true
      terminateAllClientsAndClose()
    }
    return
  }
  startHeartbeatInterval()
  // Reconcile if Local Server was disabled or port changed while listen() was in flight.
  void resolveCurrentState(applicationStore.getState())
})

server.on('close', () => {
  isStartingServer = false
  activeListenPort = null
  isClosingServer = false
  stopHeartbeatInterval()
  logger.info('web-widget', 'Closed')
  if (isInitialized) {
    void resolveCurrentState(applicationStore.getState())
  }
})

wss.on('connection', (ws, req) => {
  aliveSockets.set(ws, true)
  const searchParams = parseUrlSearchParams(req.url)
  const disablePatches = searchParams.get('patches') === 'false'
  const options = parseStateQueryOptions(searchParams, { disablePatches })
  const subscription: ClientSubscription = { disablePatches, options }
  clientSubscriptions.set(ws, subscription)

  ws.on('pong', () => {
    aliveSockets.set(ws, true)
  })
  ws.on('error', (error) => {
    logger.warn('web-widget', 'WebSocket client error', error)
  })
  ws.on('close', () => {
    initializedClients.delete(ws)
    clientSubscriptions.delete(ws)
    recomputeMetaDemand()
  })

  if (ws.readyState === WebSocket.OPEN) {
    try {
      const projected = projectUserState(lastHealthyState, options)
      const projectedDevices = options.devices
        ? resolveEffectiveConnectDevices(applicationStore.getState())
        : undefined
      const projectedMeta = projectWireMeta(lastHealthyState, options)
      const value = buildWireState(projected, projectedDevices, projectedMeta)
      ws.send(
        JSON.stringify({
          command: 'state',
          value
        })
      )
      subscription.lastProjected = projected
      subscription.lastDevices = projectedDevices
      subscription.lastMetaSnapshot = projectedMeta
      initializedClients.add(ws)
    } catch (error) {
      initializedClients.delete(ws)
      clientSubscriptions.delete(ws)
      ws.terminate()
      logger.warn('web-widget', 'Failed initial WS state send', error)
    }
  }

  // Recompute demand AFTER initializing baseline snapshot & initializedClients.
  recomputeMetaDemand()
})

const getMaxBufferedBytes = (subscription: ClientSubscription): number =>
  subscription.options.hasTimelines ? WS_MAX_BUFFERED_BYTES_TIMELINE : WS_MAX_BUFFERED_BYTES

const broadcastMetaUpdate = () => {
  if (wss.clients.size === 0) {
    return
  }

  // Memoize projected meta per `metaProjectionKey`, and serialized meta-only patch per `(metaProjectionKey, lastMetaRef)`.
  const effectiveDevices = resolveEffectiveConnectDevices(applicationStore.getState())
  const metaByKey = new Map<string, WireMeta | undefined>()
  const patchPayloadByKeyAndPrev = new Map<string, WeakMap<WireMeta, string | null>>()
  const fullPayloadByKey = new Map<string, string>()
  let terminatedAny = false

  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) {
      continue
    }
    const subscription = clientSubscriptions.get(client)
    if (!subscription || !subscription.options.meta) {
      continue
    }
    const maxBufferedBytes = getMaxBufferedBytes(subscription)
    if (client.bufferedAmount > maxBufferedBytes) {
      logger.warn('web-widget', 'Terminating slow WebSocket consumer exceeding backpressure limit')
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      continue
    }

    const isInitializedClient =
      initializedClients.has(client) && Boolean(subscription.lastProjected)
    if (!isInitializedClient) {
      continue
    }

    const mKey = subscription.options.metaProjectionKey
    let nextMeta: WireMeta | undefined
    if (metaByKey.has(mKey)) {
      nextMeta = metaByKey.get(mKey)
    } else {
      nextMeta = projectWireMeta(
        lastHealthyState,
        subscription.options,
        subscription.lastMetaSnapshot
      )
      metaByKey.set(mKey, nextMeta)
    }
    if (!nextMeta) {
      continue
    }

    const prevMeta = subscription.lastMetaSnapshot
    if (prevMeta === nextMeta) {
      continue
    }

    try {
      let payload: string | null = null
      let sentFullState = false
      const nextDevices = subscription.options.devices ? effectiveDevices : undefined
      if (subscription.disablePatches || !prevMeta) {
        if (prevMeta && !diffWireMeta(prevMeta, nextMeta)) {
          subscription.lastMetaSnapshot = nextMeta
          continue
        }
        const fullKey = subscription.options.projectionKey
        payload = fullPayloadByKey.get(fullKey) ?? null
        if (payload === null) {
          const projected = projectUserState(
            lastHealthyState,
            subscription.options,
            subscription.lastProjected
          )
          payload = JSON.stringify({
            command: 'state',
            value: buildWireState(projected, nextDevices, nextMeta)
          })
          fullPayloadByKey.set(fullKey, payload)
        }
        sentFullState = true
      } else {
        let byPrev = patchPayloadByKeyAndPrev.get(mKey)
        if (!byPrev) {
          byPrev = new WeakMap()
          patchPayloadByKeyAndPrev.set(mKey, byPrev)
        }
        let cachedPayload = byPrev.get(prevMeta)
        if (cachedPayload === undefined) {
          const metaPatch = diffWireMeta(prevMeta, nextMeta)
          cachedPayload = metaPatch
            ? JSON.stringify({
                command: 'patch',
                value: { metaPatch }
              })
            : null
          byPrev.set(prevMeta, cachedPayload)
        }
        if (cachedPayload === null) {
          subscription.lastMetaSnapshot = nextMeta
          continue
        }
        payload = cachedPayload
      }
      if (client.bufferedAmount + Buffer.byteLength(payload) > maxBufferedBytes) {
        logger.warn(
          'web-widget',
          'Terminating slow WebSocket consumer exceeding backpressure limit'
        )
        initializedClients.delete(client)
        clientSubscriptions.delete(client)
        client.terminate()
        terminatedAny = true
        continue
      }
      client.send(payload)
      if (sentFullState) {
        subscription.lastDevices = nextDevices
      }
      subscription.lastMetaSnapshot = nextMeta
    } catch (error) {
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      logger.warn('web-widget', 'Failed WS meta broadcast', error)
    }
  }

  if (terminatedAny) {
    recomputeMetaDemand()
  }
}

const scheduleMetaBroadcast = () => {
  if (metaBroadcastScheduled) {
    return
  }
  metaBroadcastScheduled = true
  queueMicrotask(() => {
    metaBroadcastScheduled = false
    broadcastMetaUpdate()
  })
}

const pendingTrackV4Rehydrations = new Map<string, HydratedTrackV4Entry>()
let trackV4RehydrationScheduled = false

const scheduleCachedTrackV4Rehydration = (entries: readonly HydratedTrackV4Entry[]) => {
  for (const entry of entries) {
    pendingTrackV4Rehydrations.set(entry.entityUri, entry)
  }
  if (trackV4RehydrationScheduled) {
    return
  }
  trackV4RehydrationScheduled = true
  queueMicrotask(() => {
    trackV4RehydrationScheduled = false
    const batch = Array.from(pendingTrackV4Rehydrations.values())
    pendingTrackV4Rehydrations.clear()
    const appState = applicationStore.getState()
    if (
      appState.isLoggedIn !== true ||
      !appState.userSettings.enableWebWidget ||
      !appState.userSettings.allowExtraMetadata
    ) {
      return
    }
    const stillCached = batch.filter((entry) => {
      const current = extendedMetadataCache.getTrackV4(entry.entityUri)
      return Boolean(current?.trackInfo)
    })
    hydrateTracksFromV4Entries(stillCached, true)
  })
}

const hydrateTracksFromV4Entries = (
  entries: readonly HydratedTrackV4Entry[],
  fromCachedRehydration = false
) => {
  if (entries.length === 0) {
    return
  }
  const appState = applicationStore.getState()
  const batch: Parameters<typeof handleSpotifyTrackDataV1>[0] = []
  const seenUris = new Set<string>()
  let discoveredCanonicalToPin = false
  for (const { entityUri, decoded } of entries) {
    const info = decoded.trackInfo
    if (!info || !entityUri.startsWith('spotify:track:')) {
      continue
    }
    if (info.uri && info.uri !== entityUri) {
      continue
    }
    if (decoded.canonicalUri && decoded.canonicalUri !== entityUri) {
      discoveredCanonicalToPin = true
    }
    if (seenUris.has(entityUri) || hasDirectLiveTrackArtwork(appState, entityUri)) {
      continue
    }
    seenUris.add(entityUri)
    batch.push({
      uri: entityUri,
      name: info.name,
      duration_ms: info.durationMs ?? undefined,
      explicit: info.explicit,
      album: {
        uri: info.album.uri,
        name: info.album.name,
        images: info.album.images
      },
      artists: info.artists
    })
  }
  if (batch.length > 0) {
    handleSpotifyTrackDataV1(batch)
  }
  if (!fromCachedRehydration && (discoveredCanonicalToPin || batch.length > 0)) {
    recomputeMetaDemand()
  }
}

extendedMetadataFetcher.setTrackV4HydrationHandler((entries) => {
  hydrateTracksFromV4Entries(entries, false)
})

spotifyLookupService.setTrackV4HydrationCallback((entityUri, decoded) => {
  hydrateTracksFromV4Entries([{ entityUri, decoded }], false)
})

extendedMetadataCache.subscribe(() => {
  scheduleMetaBroadcast()
})

const broadcastDevicesUpdate = () => {
  const nextDevices = resolveEffectiveConnectDevices(applicationStore.getState())
  if (wss.clients.size === 0) {
    return
  }

  let patchPayload: string | null = null
  const fullPayloadByKey = new Map<string, string>()
  const metaByKey = new Map<string, WireMeta | undefined>()
  let terminatedAny = false

  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) {
      continue
    }
    const subscription = clientSubscriptions.get(client)
    if (!subscription || !subscription.options.devices) {
      continue
    }
    const maxBufferedBytes = getMaxBufferedBytes(subscription)
    if (client.bufferedAmount > maxBufferedBytes) {
      logger.warn('web-widget', 'Terminating slow WebSocket consumer exceeding backpressure limit')
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      continue
    }

    const isInitializedClient =
      initializedClients.has(client) && Boolean(subscription.lastProjected)
    if (!isInitializedClient) {
      continue
    }

    if (
      subscription.lastDevices !== undefined &&
      connectDevicesEqual(subscription.lastDevices, nextDevices)
    ) {
      subscription.lastDevices = nextDevices
      continue
    }

    try {
      let payload: string
      let nextMeta = subscription.lastMetaSnapshot
      if (subscription.disablePatches) {
        const fullKey = subscription.options.projectionKey
        let cachedFull = fullPayloadByKey.get(fullKey)
        if (cachedFull === undefined) {
          const projected = projectUserState(
            lastHealthyState,
            subscription.options,
            subscription.lastProjected
          )
          if (subscription.options.meta) {
            const mKey = subscription.options.metaProjectionKey
            if (metaByKey.has(mKey)) {
              nextMeta = metaByKey.get(mKey)
            } else {
              nextMeta = projectWireMeta(
                lastHealthyState,
                subscription.options,
                subscription.lastMetaSnapshot
              )
              metaByKey.set(mKey, nextMeta)
            }
          }
          cachedFull = JSON.stringify({
            command: 'state',
            value: buildWireState(projected, nextDevices, nextMeta)
          })
          fullPayloadByKey.set(fullKey, cachedFull)
        } else if (subscription.options.meta) {
          nextMeta = metaByKey.get(subscription.options.metaProjectionKey) ?? nextMeta
        }
        payload = cachedFull
      } else {
        if (patchPayload === null) {
          patchPayload = JSON.stringify({
            command: 'patch',
            value: { devices: nextDevices }
          })
        }
        payload = patchPayload
      }
      if (client.bufferedAmount + Buffer.byteLength(payload) > maxBufferedBytes) {
        logger.warn(
          'web-widget',
          'Terminating slow WebSocket consumer exceeding backpressure limit'
        )
        initializedClients.delete(client)
        clientSubscriptions.delete(client)
        client.terminate()
        terminatedAny = true
        continue
      }
      client.send(payload)
      subscription.lastDevices = nextDevices
      if (subscription.disablePatches) {
        subscription.lastMetaSnapshot = nextMeta
      }
    } catch (error) {
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      logger.warn('web-widget', 'Failed WS devices broadcast', error)
    }
  }

  if (terminatedAny) {
    recomputeMetaDemand()
  }
}

const broadcastStateUpdate = (nextState: UserExposedState) => {
  const fullDiff = diffUserState(lastHealthyState, nextState)
  if (!fullDiff) {
    return
  }
  lastHealthyState = nextState
  if (
    'current' in fullDiff ||
    'transition' in fullDiff ||
    'queue' in fullDiff ||
    'previous' in fullDiff ||
    'context' in fullDiff
  ) {
    recomputeMetaDemand()
  }

  if (wss.clients.size === 0) {
    return
  }

  const effectiveDevices = resolveEffectiveConnectDevices(applicationStore.getState())
  const projectedByKey = new Map<string, UserExposedState>()
  const metaByKey = new Map<string, WireMeta | undefined>()
  const fullPayloadByKey = new Map<string, string>()
  const patchPayloadCache = new Map<
    string,
    WeakMap<
      UserExposedState,
      Map<SpotilocalConnectDevice[] | undefined, Map<WireMeta | undefined, string | null>>
    >
  >()
  let terminatedAny = false

  for (const client of wss.clients) {
    if (client.readyState !== WebSocket.OPEN) {
      continue
    }
    const subscription = clientSubscriptions.get(client) ?? {
      disablePatches: false,
      options: DEFAULT_SUBSCRIPTION_OPTIONS
    }
    const maxBufferedBytes = getMaxBufferedBytes(subscription)
    if (client.bufferedAmount > maxBufferedBytes) {
      logger.warn('web-widget', 'Terminating slow WebSocket consumer exceeding backpressure limit')
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      continue
    }

    const pKey = subscription.options.projectionKey
    let nextProjected = projectedByKey.get(pKey)
    if (!nextProjected) {
      nextProjected = projectUserState(nextState, subscription.options, subscription.lastProjected)
      projectedByKey.set(pKey, nextProjected)
    }

    const nextDevices = subscription.options.devices ? effectiveDevices : undefined

    let nextMeta: WireMeta | undefined
    if (subscription.options.meta) {
      const mKey = subscription.options.metaProjectionKey
      if (metaByKey.has(mKey)) {
        nextMeta = metaByKey.get(mKey)
      } else {
        nextMeta = projectWireMeta(nextState, subscription.options, subscription.lastMetaSnapshot)
        metaByKey.set(mKey, nextMeta)
      }
    }

    const isInitializedClient =
      initializedClients.has(client) && Boolean(subscription.lastProjected)

    try {
      let payload: string | null = null
      let markInitialized = false
      if (!isInitializedClient || subscription.disablePatches) {
        let cachedFull = fullPayloadByKey.get(pKey)
        if (cachedFull === undefined) {
          const value = buildWireState(nextProjected, nextDevices, nextMeta)
          cachedFull = JSON.stringify({
            command: 'state',
            value
          })
          fullPayloadByKey.set(pKey, cachedFull)
        }
        payload = cachedFull
        markInitialized = true
      } else {
        const prevProjected = subscription.lastProjected!
        const prevDevices = subscription.lastDevices
        const prevMeta = subscription.lastMetaSnapshot
        let byProj = patchPayloadCache.get(pKey)
        if (!byProj) {
          byProj = new WeakMap()
          patchPayloadCache.set(pKey, byProj)
        }
        let byDevices = byProj.get(prevProjected)
        if (!byDevices) {
          byDevices = new Map()
          byProj.set(prevProjected, byDevices)
        }
        let byMeta = byDevices.get(prevDevices)
        if (!byMeta) {
          byMeta = new Map()
          byDevices.set(prevDevices, byMeta)
        }

        let cachedPatch = byMeta.get(prevMeta)
        if (cachedPatch === undefined) {
          const statePatch = diffUserState(prevProjected, nextProjected)
          const devicesChanged =
            nextDevices !== undefined &&
            (prevDevices === undefined || !connectDevicesEqual(prevDevices, nextDevices))
          const metaPatch = prevMeta && nextMeta ? diffWireMeta(prevMeta, nextMeta) : null
          if (!statePatch && !devicesChanged && !metaPatch && !(nextMeta && !prevMeta)) {
            cachedPatch = null
          } else {
            const combined: Record<string, unknown> = statePatch ? { ...statePatch } : {}
            if (devicesChanged) {
              combined.devices = nextDevices
            }
            if (nextMeta && !prevMeta) {
              combined.meta = nextMeta
            } else if (metaPatch) {
              combined.metaPatch = metaPatch
            }
            cachedPatch = JSON.stringify({
              command: 'patch',
              value: combined
            })
          }
          byMeta.set(prevMeta, cachedPatch)
        }

        if (cachedPatch === null) {
          subscription.lastProjected = nextProjected
          subscription.lastDevices = nextDevices
          subscription.lastMetaSnapshot = nextMeta
          continue
        }
        payload = cachedPatch
      }
      if (client.bufferedAmount + Buffer.byteLength(payload) > maxBufferedBytes) {
        logger.warn(
          'web-widget',
          'Terminating slow WebSocket consumer exceeding backpressure limit'
        )
        initializedClients.delete(client)
        clientSubscriptions.delete(client)
        client.terminate()
        terminatedAny = true
        continue
      }
      client.send(payload)
      if (markInitialized) {
        initializedClients.add(client)
      }
      subscription.lastProjected = nextProjected
      subscription.lastDevices = nextDevices
      subscription.lastMetaSnapshot = nextMeta
    } catch (error) {
      initializedClients.delete(client)
      clientSubscriptions.delete(client)
      client.terminate()
      terminatedAny = true
      logger.warn('web-widget', 'Failed WS broadcast', error)
    }
  }

  if (terminatedAny) {
    recomputeMetaDemand()
  }
}

applicationStore.subscribe((state) => {
  if (!state.isStateHealthy) {
    // Scrub cleared previous[] while unhealthy (e.g. startup or logged out), and keep
    // `state.device` in sync with cluster active-device changes even during cold track holds
    // so `state.device` and `state.devices` always update atomically and never contradict.
    const clearPrevious = state.previous.length === 0 && lastHealthyState.previous.length > 0
    const syncDevice = !Object.is(state.device, lastHealthyState.device)
    const syncRestrictions = !Object.is(state.restrictions, lastHealthyState.restrictions)
    if (clearPrevious || syncDevice || syncRestrictions) {
      broadcastStateUpdate({
        ...lastHealthyState,
        ...(clearPrevious ? { previous: [] } : {}),
        ...(syncDevice ? { device: state.device } : {}),
        ...(syncRestrictions ? { restrictions: state.restrictions } : {})
      })
    }
    return
  }
  broadcastStateUpdate(userStateSlice(state))
})

applicationStore.subscribe(
  (state) => state.connectDevices,
  () => {
    broadcastDevicesUpdate()
  }
)

spotifySession.subscribeLocalDeviceId(() => {
  broadcastDevicesUpdate()
})

applicationStore.subscribe(
  (state) => state.userSettings.allowExtraMetadata,
  (allowExtraMetadata) => {
    if (!allowExtraMetadata) {
      pendingTrackV4Rehydrations.clear()
    }
    extendedMetadataFetcher.onAllowExtraMetadataChanged(allowExtraMetadata)
    recomputeMetaDemand()
    scheduleMetaBroadcast()
  }
)

applicationStore.subscribe(
  (state) => state.userSettings.enableWebWidget,
  (enableWebWidget) => {
    if (!enableWebWidget) {
      pendingTrackV4Rehydrations.clear()
      extendedMetadataFetcher.onAllowExtraMetadataChanged(false)
      recomputeMetaDemand()
    } else {
      recomputeMetaDemand()
      extendedMetadataFetcher.onAuthReady()
    }
  }
)

applicationStore.subscribe(
  (state) => collectQueuePreresolveUris(state),
  () => {
    recomputeMetaDemand()
  },
  { equalityFn: shallow }
)

applicationStore.subscribe(
  (state) =>
    state.currentTrackUri &&
    (!state.isStateHealthy ||
      ((state.rawIsPlaying || state.rawIsBuffering) &&
        state.current?.type === 'track' &&
        state.current.uri !== state.currentTrackUri))
      ? state.currentTrackUri
      : undefined,
  () => {
    recomputeMetaDemand()
  }
)

applicationStore.subscribe(
  (state) => state.isLoggedIn,
  (isLoggedIn) => {
    if (isLoggedIn === true) {
      recomputeMetaDemand()
      extendedMetadataFetcher.onAuthReady()
      broadcastDevicesUpdate()
    } else if (isLoggedIn === false) {
      pendingTrackV4Rehydrations.clear()
      hasNonEmptyDemand = false
      spotifySession.reset({ wipeToken: true })
      extendedMetadataFetcher.resetSession({ wipeToken: true })
      broadcastDevicesUpdate()
    }
  }
)

applicationStore.subscribe(
  (state) => ({
    enableWebWidget: state.userSettings.enableWebWidget,
    allowPlaybackControl: state.userSettings.allowPlaybackControl,
    allowSearch: state.userSettings.allowSearch,
    allowExtraMetadata: state.userSettings.allowExtraMetadata
  }),
  (next, prev) => {
    if (
      (!next.enableWebWidget || !next.allowPlaybackControl) &&
      prev.enableWebWidget &&
      prev.allowPlaybackControl
    ) {
      spotifyCommandController.reset()
    }
    if (next.allowPlaybackControl !== prev.allowPlaybackControl) {
      broadcastDevicesUpdate()
    }
    if ((!next.enableWebWidget || !next.allowSearch) && prev.enableWebWidget && prev.allowSearch) {
      spotifySearchClient.reset()
    }
    const prevLookupEnabled = prev.enableWebWidget && (prev.allowSearch || prev.allowExtraMetadata)
    const nextLookupEnabled = next.enableWebWidget && (next.allowSearch || next.allowExtraMetadata)
    if (
      (!nextLookupEnabled && prevLookupEnabled) ||
      (!next.allowExtraMetadata && prev.allowExtraMetadata)
    ) {
      spotifyLookupService.reset()
    }
  },
  { equalityFn: shallow }
)

const isValidPort = (port: number): boolean => Number.isInteger(port) && port >= 1 && port <= 65535

const resolveCurrentState = async (
  state: Pick<ApplicationState, 'userSettings' | 'webWidgetPortError'>,
  previousPort?: number,
  previousEnabled?: boolean
) => {
  const { enableWebWidget, webWidgetPort } = state.userSettings

  // Clear port error whenever the user changes the port OR toggles Local Server off/on
  // so an occupied port can be retried cleanly once freed.
  if (
    state.webWidgetPortError &&
    ((previousPort !== undefined && previousPort !== webWidgetPort) ||
      (previousEnabled !== undefined && previousEnabled !== enableWebWidget))
  ) {
    applicationStore.setState({ webWidgetPortError: false })
    return
  }

  if (server.listening) {
    const boundPort = (server.address() as AddressInfo | null)?.port ?? null
    if (!enableWebWidget || (boundPort !== null && webWidgetPort !== boundPort)) {
      if (isClosingServer) {
        return
      }
      isClosingServer = true
      terminateAllClientsAndClose()
    }
    return
  }

  if (
    !isInitialized ||
    !enableWebWidget ||
    isAllocatingPort ||
    isStartingServer ||
    isClosingServer
  ) {
    return
  }

  if (webWidgetPort <= 0) {
    isAllocatingPort = true
    try {
      const newPort = await getPort({ port: [SPOTILOCAL_DEFAULT_PORT] })
      isAllocatingPort = false
      if (!isInitialized) {
        return
      }
      const latest = applicationStore.getState()
      if (latest.userSettings.webWidgetPort <= 0) {
        applicationStore.setState((current) => ({
          userSettings: { ...current.userSettings, webWidgetPort: newPort }
        }))
      } else {
        void resolveCurrentState(latest)
      }
    } catch (error) {
      isAllocatingPort = false
      if (!isInitialized || !applicationStore.getState().userSettings.enableWebWidget) {
        return
      }
      logger.error('web-widget', 'Failed to allocate web widget port', error)
      applicationStore.setState({ webWidgetPortError: true })
    }
    return
  }

  if (!isValidPort(webWidgetPort)) {
    applicationStore.setState({ webWidgetPortError: true })
    return
  }

  if (!applicationStore.getState().webWidgetPortError) {
    isStartingServer = true
    activeListenPort = webWidgetPort
    try {
      server.listen(webWidgetPort, BIND_HOST)
    } catch (error) {
      isStartingServer = false
      activeListenPort = null
      logger.error('web-widget', `Failed to listen on port ${webWidgetPort}`, error)
      applicationStore.setState({ webWidgetPortError: true })
    }
  }
}

export const initWebWidget = () => {
  if (isInitialized) {
    return
  }
  isInitialized = true
  unsubscribeWidgetSettings = applicationStore.subscribe(
    (state) => ({
      enableWebWidget: state.userSettings.enableWebWidget,
      webWidgetPort: state.userSettings.webWidgetPort,
      webWidgetPortError: state.webWidgetPortError
    }),
    (slice, prevSlice) => {
      if (!isInitialized) {
        return
      }
      void resolveCurrentState(
        {
          userSettings: {
            ...applicationStore.getState().userSettings,
            enableWebWidget: slice.enableWebWidget,
            webWidgetPort: slice.webWidgetPort
          },
          webWidgetPortError: slice.webWidgetPortError
        },
        prevSlice.webWidgetPort,
        prevSlice.enableWebWidget
      )
    },
    { equalityFn: shallow }
  )
  void resolveCurrentState(applicationStore.getState())
}

export const closeWebWidget = (): Promise<void> => {
  isInitialized = false
  if (unsubscribeWidgetSettings) {
    unsubscribeWidgetSettings()
    unsubscribeWidgetSettings = null
  }
  stopHeartbeatInterval()
  if (isClosingServer || isStartingServer) {
    const listenForError = isStartingServer
    return new Promise((resolve) => {
      let settled = false
      const cleanup = () => {
        server.off('close', onDone)
        if (listenForError) {
          server.off('error', onDone)
        }
      }
      const onDone = () => {
        if (settled) {
          return
        }
        settled = true
        cleanup()
        resolve()
      }
      server.once('close', onDone)
      if (listenForError) {
        server.once('error', onDone)
      }
    })
  }
  if (!server.listening) {
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    isClosingServer = true
    let settled = false
    const cleanup = () => {
      server.off('close', onDone)
      server.off('error', onDone)
    }
    const onDone = () => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve()
    }
    server.once('close', onDone)
    server.once('error', onDone)
    terminateAllClientsAndClose()
  })
}

export const getActiveWebWidgetPort = (): number | null => {
  if (!server.listening) {
    return null
  }
  const addr = server.address() as AddressInfo | null
  return addr && typeof addr.port === 'number' && addr.port > 0 ? addr.port : null
}

export const getWebWidgetServer = () => server
export const getWebWidgetApp = () => app
export const getWebWidgetWss = () => wss
