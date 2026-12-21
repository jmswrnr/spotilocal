import { randomBytes } from 'node:crypto'
import type {
  ApplicationState,
  ContextTrack,
  SpotilocalCommand,
  SpotilocalConnectDevice,
  SpotilocalQueuePosition,
  SpotilocalRepeatMode,
  SpotilocalShuffleMode
} from '@shared/types/state'
import { logger } from '../logger'
import { applicationStore } from '../state'
import {
  cancelResponseBody,
  monotonicNow,
  parseUpstreamRetryAfterMs,
  readBoundedResponseText,
  resolveSpotifyFetch,
  SpotifyApiError,
  type SpotifyFetchImpl
} from './api-error'
import { handleSpotifyPlayerState } from './api-handlers'
import {
  isNonAudibleQueueMarker,
  isOmittedFromExposedQueue,
  normalizeTrackUid,
  parsePlaybackSource
} from './queue-helpers'
import { spotifySession, type SpotifySessionStore } from './session'

const COMMAND_TIMEOUT_MS = 10_000
const CLUSTER_REFRESH_TIMEOUT_MS = 3_000
const QUEUE_REVISION_SYNC_TIMEOUT_MS = 1_000
const POST_COMMAND_RECONCILE_DELAY_MS = 450
const MAX_CONTROL_RESPONSE_BYTES = 256 * 1024 // 256 KB
const MAX_CLUSTER_RESPONSE_BYTES = 4 * 1024 * 1024 // 4 MB (wrapped Mixed playlists exceed 256 KB)
const MAX_PENDING_QUEUE_OPERATIONS = 16
const MAX_IN_FLIGHT_COMMANDS = 16
const MAX_SPOTIFY_VOLUME = 65_535
const SKIP_PREV_RESTART_THRESHOLD_MS = 3_000

const SINGLE_PLAYABLE_URI_RE = /^spotify:(track|episode|chapter):[A-Za-z0-9]+$/
const STANDARD_CONTEXT_URI_RE = /^spotify:(album|playlist|artist|show|audiobook):[A-Za-z0-9]+$/
const GENRE_CONTEXT_URI_RE = /^spotify:genre:[A-Za-z0-9_-]+$/
const USER_PLAYLIST_URI_RE = /^spotify:user:[A-Za-z0-9_.+~%-]+:playlist:[A-Za-z0-9]+$/
const USER_COLLECTION_URI_RE =
  /^spotify:user:[A-Za-z0-9_.+~%-]+:collection(?::(tracks|your-episodes))?$/
const COLLECTION_URI_RE = /^spotify:collection:(tracks|your-episodes)$/
const STATION_URI_RE = /^spotify:station:[A-Za-z0-9_.:-]+$/
const VALID_CONNECT_DEVICE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const FORBIDDEN_DEVICE_IDS = new Set(['.', '..', '__proto__', 'constructor', 'prototype'])
const RESTRICTION_BODY_RE =
  /restricted|restriction|disallow|not_allowed|cannot_perform|queue_operation_forbidden/i

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isSinglePlayableUri = (value: string): boolean => SINGLE_PLAYABLE_URI_RE.test(value)

const isValidContextUri = (value: string): boolean =>
  STANDARD_CONTEXT_URI_RE.test(value) ||
  GENRE_CONTEXT_URI_RE.test(value) ||
  USER_PLAYLIST_URI_RE.test(value) ||
  USER_COLLECTION_URI_RE.test(value) ||
  COLLECTION_URI_RE.test(value) ||
  STATION_URI_RE.test(value)

const isValidPlayUri = (value: string): boolean =>
  isSinglePlayableUri(value) || isValidContextUri(value)

const validateNonEmptyString = (value: unknown, field: string): string => {
  if (typeof value !== 'string') {
    throw new SpotifyApiError(400, 'invalid_request', `${field} must be a string`)
  }
  const trimmed = value.trim()
  if (!trimmed) {
    throw new SpotifyApiError(400, 'invalid_request', `${field} must be a non-empty string`)
  }
  return trimmed
}

const validateUidField = (value: unknown, field: string): string => {
  const trimmed = validateNonEmptyString(value, field)
  if (trimmed.toLowerCase().startsWith('spotify:')) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      `${field} must be a queue item uid from state.queue, not a Spotify URI`
    )
  }
  return trimmed
}

const validateDeviceId = (value: unknown, field = 'deviceId'): string => {
  const trimmed = validateNonEmptyString(value, field)
  if (
    FORBIDDEN_DEVICE_IDS.has(trimmed) ||
    trimmed.toLowerCase().startsWith('hobs_') ||
    !VALID_CONNECT_DEVICE_ID_RE.test(trimmed)
  ) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      `${field} must be a valid Spotify Connect device ID`
    )
  }
  return trimmed
}

const validateNonNegativePositionMs = (value: unknown, field: string): number => {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > Number.MAX_SAFE_INTEGER
  ) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      `${field} must be a non-negative finite number within safe integer bounds`
    )
  }
  return Math.round(value)
}

const validateQueuePosition = (value: unknown): SpotilocalQueuePosition => {
  if (value !== 'front' && value !== 'end') {
    throw new SpotifyApiError(400, 'invalid_request', "position must be 'front' or 'end'")
  }
  return value
}

const validateShuffleMode = (value: unknown): SpotilocalShuffleMode => {
  if (value !== 'off' && value !== 'on' && value !== 'smart') {
    throw new SpotifyApiError(400, 'invalid_request', "mode must be 'off', 'on', or 'smart'")
  }
  return value
}

const validateRepeatMode = (value: unknown): SpotilocalRepeatMode => {
  if (value !== 'off' && value !== 'context' && value !== 'track') {
    throw new SpotifyApiError(400, 'invalid_request', "mode must be 'off', 'context', or 'track'")
  }
  return value
}

const validatePlacementFields = (
  body: Record<string, unknown>,
  required: boolean
): { position: SpotilocalQueuePosition } | { beforeUid: string } | { afterUid: string } | null => {
  const hasPosition = body.position !== undefined
  const hasBefore = body.beforeUid !== undefined
  const hasAfter = body.afterUid !== undefined
  const count = Number(hasPosition) + Number(hasBefore) + Number(hasAfter)
  if (count > 1) {
    throw new SpotifyApiError(
      400,
      'invalid_request',
      'Specify at most one of position, beforeUid, or afterUid'
    )
  }
  if (count === 0) {
    if (required) {
      throw new SpotifyApiError(
        400,
        'invalid_request',
        'Specify exactly one of position, beforeUid, or afterUid'
      )
    }
    return null
  }
  if (hasPosition) {
    return { position: validateQueuePosition(body.position) }
  }
  if (hasBefore) {
    return { beforeUid: validateUidField(body.beforeUid, 'beforeUid') }
  }
  return { afterUid: validateUidField(body.afterUid, 'afterUid') }
}

export const validateSpotilocalCommand = (raw: unknown): SpotilocalCommand => {
  if (!isRecord(raw)) {
    throw new SpotifyApiError(400, 'invalid_request', 'Command body must be a JSON object')
  }
  const command = raw.command
  if (typeof command !== 'string' || !command.trim()) {
    throw new SpotifyApiError(400, 'invalid_request', 'Missing command field')
  }

  switch (command) {
    case 'pause':
    case 'skip_next':
    case 'queue_clear':
      return { command }

    case 'resume': {
      const deviceId =
        raw.deviceId !== undefined ? validateDeviceId(raw.deviceId, 'deviceId') : undefined
      return {
        command: 'resume',
        ...(deviceId !== undefined ? { deviceId } : {})
      }
    }

    case 'toggle_play': {
      const deviceId =
        raw.deviceId !== undefined ? validateDeviceId(raw.deviceId, 'deviceId') : undefined
      return {
        command: 'toggle_play',
        ...(deviceId !== undefined ? { deviceId } : {})
      }
    }

    case 'transfer': {
      const deviceId = validateDeviceId(raw.deviceId, 'deviceId')
      if (raw.play !== undefined && typeof raw.play !== 'boolean') {
        throw new SpotifyApiError(400, 'invalid_request', 'play must be a boolean')
      }
      return {
        command: 'transfer',
        deviceId,
        ...(raw.play !== undefined ? { play: raw.play } : {})
      }
    }

    case 'play': {
      const uri = validateNonEmptyString(raw.uri, 'uri')
      if (uri.startsWith('spotify:local:') || uri.startsWith('spotify:ad:')) {
        throw new SpotifyApiError(400, 'invalid_request', 'Cannot play local file or ad URIs')
      }
      if (!isValidPlayUri(uri)) {
        throw new SpotifyApiError(
          400,
          'invalid_request',
          'uri must be a valid playable Spotify URI'
        )
      }
      let contextUri: string | undefined
      if (raw.contextUri !== undefined) {
        contextUri = validateNonEmptyString(raw.contextUri, 'contextUri')
        if (!isValidContextUri(contextUri)) {
          throw new SpotifyApiError(
            400,
            'invalid_request',
            'contextUri must be a valid Spotify context URI'
          )
        }
        if (!isSinglePlayableUri(uri)) {
          throw new SpotifyApiError(
            400,
            'invalid_request',
            'uri must be a track, episode, or chapter URI when contextUri is provided'
          )
        }
      }
      const positionMs =
        raw.positionMs !== undefined
          ? validateNonNegativePositionMs(raw.positionMs, 'positionMs')
          : undefined
      const deviceId =
        raw.deviceId !== undefined ? validateDeviceId(raw.deviceId, 'deviceId') : undefined
      return {
        command: 'play',
        uri,
        ...(contextUri !== undefined ? { contextUri } : {}),
        ...(positionMs !== undefined ? { positionMs } : {}),
        ...(deviceId !== undefined ? { deviceId } : {})
      }
    }

    case 'skip_prev': {
      if (raw.allowSeeking !== undefined && typeof raw.allowSeeking !== 'boolean') {
        throw new SpotifyApiError(400, 'invalid_request', 'allowSeeking must be a boolean')
      }
      return {
        command: 'skip_prev',
        ...(raw.allowSeeking !== undefined ? { allowSeeking: raw.allowSeeking } : {})
      }
    }

    case 'skip_to': {
      const uid = validateUidField(raw.uid, 'uid')
      return { command: 'skip_to', uid }
    }

    case 'seek': {
      const positionMs = validateNonNegativePositionMs(raw.positionMs, 'positionMs')
      return { command: 'seek', positionMs }
    }

    case 'set_volume': {
      if (
        typeof raw.volume !== 'number' ||
        !Number.isFinite(raw.volume) ||
        raw.volume < 0 ||
        raw.volume > 1
      ) {
        throw new SpotifyApiError(
          400,
          'invalid_request',
          'volume must be between 0 and 1 (normalized, not 0-100)'
        )
      }
      const deviceId =
        raw.deviceId !== undefined ? validateDeviceId(raw.deviceId, 'deviceId') : undefined
      return {
        command: 'set_volume',
        volume: raw.volume,
        ...(deviceId !== undefined ? { deviceId } : {})
      }
    }

    case 'set_shuffle': {
      return { command: 'set_shuffle', mode: validateShuffleMode(raw.mode) }
    }

    case 'set_repeat': {
      return { command: 'set_repeat', mode: validateRepeatMode(raw.mode) }
    }

    case 'queue_add': {
      const uri = validateNonEmptyString(raw.uri, 'uri')
      if (!isSinglePlayableUri(uri)) {
        throw new SpotifyApiError(
          400,
          'invalid_request',
          'uri must be a Spotify track, episode, or chapter URI'
        )
      }
      const placement = validatePlacementFields(raw, false)
      return placement ? { command: 'queue_add', uri, ...placement } : { command: 'queue_add', uri }
    }

    case 'queue_move': {
      const uid = validateUidField(raw.uid, 'uid')
      const placement = validatePlacementFields(raw, true)!
      if (
        ('beforeUid' in placement && placement.beforeUid === uid) ||
        ('afterUid' in placement && placement.afterUid === uid)
      ) {
        throw new SpotifyApiError(
          400,
          'invalid_request',
          'Cannot move a queue item relative to itself'
        )
      }
      return { command: 'queue_move', uid, ...placement }
    }

    case 'queue_remove': {
      const uid = validateUidField(raw.uid, 'uid')
      return { command: 'queue_remove', uid }
    }

    default:
      throw new SpotifyApiError(400, 'invalid_request', `Unknown command: ${command}`)
  }
}

const computeQueueSignature = (tracks: ContextTrack[] | undefined): string => {
  if (!tracks || tracks.length === 0) {
    return ''
  }
  return tracks
    .map(
      (item) =>
        `${item.uri}\0${item.uid ?? ''}\0${item.provider ?? ''}\0${item.metadata?.iteration ?? ''}`
    )
    .join('\n')
}

const isQueuedContextTrack = (item: ContextTrack): boolean =>
  parsePlaybackSource(item.provider, item.metadata) === 'queue'

const createQueuedTrackEntry = (uri: string): ContextTrack => ({
  uri,
  provider: 'queue',
  metadata: { is_queued: 'true' }
})

const serializeContextTrack = (item: ContextTrack): Record<string, unknown> => {
  const out: Record<string, unknown> = { uri: item.uri }
  if (item.uid !== undefined) {
    out.uid = item.uid
  }
  if (item.provider !== undefined) {
    out.provider = item.provider
  }
  if (item.removed !== undefined && item.removed.length > 0) {
    out.removed = item.removed
  }
  if (item.metadata !== undefined) {
    out.metadata = item.metadata
  }
  return out
}

const findAudibleTrackIndexByUid = (
  tracks: ContextTrack[],
  targetUid: string,
  repeatMode: ApplicationState['repeatMode']
): number => {
  for (let i = 0; i < tracks.length; i++) {
    const entry = tracks[i]
    if (isOmittedFromExposedQueue(entry, repeatMode)) {
      continue
    }
    const normalized = normalizeTrackUid(entry.uid, entry.metadata)
    if (normalized === targetUid) {
      return i
    }
  }
  return -1
}

const findFirstAudibleIndex = (
  tracks: ContextTrack[],
  repeatMode: ApplicationState['repeatMode']
): number => {
  for (let i = 0; i < tracks.length; i++) {
    if (!isNonAudibleQueueMarker(tracks[i], repeatMode)) {
      return i
    }
  }
  return tracks.length
}

const findLastQueuedAudibleIndex = (
  tracks: ContextTrack[],
  repeatMode: ApplicationState['repeatMode']
): number => {
  let lastIdx = -1
  for (let i = 0; i < tracks.length; i++) {
    const entry = tracks[i]
    if (isOmittedFromExposedQueue(entry, repeatMode)) {
      continue
    }
    if (isQueuedContextTrack(entry)) {
      lastIdx = i
    }
  }
  return lastIdx
}

const interpolateCurrentPositionMs = (state: ApplicationState, nowMs: number): number => {
  const base = Number.isFinite(state.rawPositionMs) ? Math.max(0, state.rawPositionMs) : 0
  if (
    !state.rawIsPlaying ||
    typeof state.lastUpdatedAt !== 'number' ||
    !Number.isFinite(state.lastUpdatedAt)
  ) {
    return base
  }
  const speed =
    Number.isFinite(state.rawPlaybackSpeed) && state.rawPlaybackSpeed > 0
      ? state.rawPlaybackSpeed
      : 1
  const elapsed = Math.max(0, nowMs - state.lastUpdatedAt)
  return Math.round(base + elapsed * speed)
}

const isQueueSerializedCommand = (command: SpotilocalCommand): boolean =>
  command.command === 'play' ||
  command.command === 'skip_next' ||
  command.command === 'skip_prev' ||
  command.command === 'skip_to' ||
  command.command === 'seek' ||
  command.command === 'queue_add' ||
  command.command === 'queue_move' ||
  command.command === 'queue_remove' ||
  command.command === 'queue_clear'

const getTrackIdentityKey = (state: ApplicationState): string =>
  `${state.currentPlaybackId ?? ''}\0${state.currentTrackUri ?? ''}`

type CommandStoreAdapter = {
  getState: () => ApplicationState
  subscribe: (selector: (state: ApplicationState) => unknown, listener: () => void) => () => void
}

type ConnectCommandContext = {
  state: ApplicationState
  targetDeviceId: string
  targetDeviceAliasId: string | null
  targetDevice: SpotilocalConnectDevice | null
  isExplicitTarget: boolean
  senderDeviceId: string
  spclientOrigin: string
}

type PendingStateBaseline = {
  queueRevision: string | undefined
  queueSignature: string
  trackKey?: string
  prevSignature?: string
}

export class SpotifyCommandController {
  private readonly activeControllers = new Set<AbortController>()
  private readonly activeWaiterCancels = new Set<() => void>()
  private queueMutex: Promise<void> = Promise.resolve()
  private pendingQueueOperations = 0
  private retryAfterUntil = 0
  private pendingStateBaseline: PendingStateBaseline | null = null
  private pendingSeekOverride: {
    positionMs: number
    sentAtMs: number
    trackKey: string
    serverLastUpdatedAt: number | undefined
    rawPositionMs: number
    lastUpdatedAt: number | null
  } | null = null
  private generation = 0
  private pendingReconcileTimer: ReturnType<typeof setTimeout> | null = null
  private pendingReconcileUnsubscribe: (() => void) | null = null

  constructor(
    private readonly session: SpotifySessionStore = spotifySession,
    private readonly fetchImpl?: SpotifyFetchImpl,
    private readonly store: CommandStoreAdapter = {
      getState: () => applicationStore.getState(),
      subscribe: (selector, listener) => applicationStore.subscribe(selector, listener)
    },
    private readonly nowMs: () => number = () => Date.now(),
    private readonly queueSyncTimeoutMs: number = QUEUE_REVISION_SYNC_TIMEOUT_MS,
    private readonly postCommandReconcileDelayMs: number = POST_COMMAND_RECONCILE_DELAY_MS,
    private readonly applyClusterState: (playerState: unknown, cluster: unknown) => void = (
      playerState,
      cluster
    ) => handleSpotifyPlayerState(playerState, cluster, 'http')
  ) {}

  private cancelPendingReconcile(): void {
    if (this.pendingReconcileTimer !== null) {
      clearTimeout(this.pendingReconcileTimer)
      this.pendingReconcileTimer = null
    }
    if (this.pendingReconcileUnsubscribe) {
      this.pendingReconcileUnsubscribe()
      this.pendingReconcileUnsubscribe = null
    }
  }

  private captureReconcileBaseline(state: ApplicationState): string {
    const devicesSig = (state.connectDevices ?? [])
      .map((d) => `${d.id}:${d.isActive ? 1 : 0}:${d.volume ?? ''}`)
      .join(',')
    return `${state.serverLastUpdatedAt ?? ''}|${state.activeDeviceId ?? ''}|${state.device?.volume ?? ''}|${devicesSig}|${state.repeatMode}|${state.shuffleMode}|${state.rawIsPlaying}|${state.queueRevision ?? ''}`
  }

  private schedulePostCommandReconcile(expectedGen: number, preSendBaseline: string): void {
    if (this.generation !== expectedGen || this.postCommandReconcileDelayMs <= 0) {
      return
    }
    this.cancelPendingReconcile()
    if (this.captureReconcileBaseline(this.store.getState()) !== preSendBaseline) {
      return
    }
    const onStateChanged = () => {
      if (
        this.generation !== expectedGen ||
        this.captureReconcileBaseline(this.store.getState()) !== preSendBaseline
      ) {
        this.cancelPendingReconcile()
      }
    }
    this.pendingReconcileUnsubscribe = this.store.subscribe(
      (s) => this.captureReconcileBaseline(s),
      onStateChanged
    )
    if (this.captureReconcileBaseline(this.store.getState()) !== preSendBaseline) {
      this.cancelPendingReconcile()
      return
    }
    this.pendingReconcileTimer = setTimeout(() => {
      this.cancelPendingReconcile()
      if (this.generation === expectedGen) {
        void this.tryRefreshClusterState(expectedGen)
      }
    }, this.postCommandReconcileDelayMs)
    this.pendingReconcileTimer.unref?.()
  }

  reset(): void {
    this.generation += 1
    this.pendingQueueOperations = 0
    this.retryAfterUntil = 0
    this.pendingStateBaseline = null
    this.pendingSeekOverride = null
    this.cancelPendingReconcile()
    for (const controller of [...this.activeControllers]) {
      try {
        controller.abort()
      } catch {
        // Ignore abort errors.
      }
    }
    this.activeControllers.clear()
    for (const cancel of [...this.activeWaiterCancels]) {
      try {
        cancel()
      } catch {
        // Ignore cancel errors.
      }
    }
    this.activeWaiterCancels.clear()
  }

  private throwResetError(): never {
    const state = this.store.getState()
    if (state.userSettings?.allowPlaybackControl === false) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Playback control is disabled in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }
    throw new SpotifyApiError(503, 'session_not_ready', 'Spotify session was reset')
  }

  async execute(rawCommand: unknown): Promise<void> {
    const command = validateSpotilocalCommand(rawCommand)
    const expectedGen = this.generation
    if (isQueueSerializedCommand(command)) {
      this.assertSessionReady()
      if (this.pendingQueueOperations >= MAX_PENDING_QUEUE_OPERATIONS) {
        throw new SpotifyApiError(429, 'rate_limited', 'Too many pending playback commands', {
          retryAfterMs: 1_000
        })
      }
      return this.runSerializedQueueOperation(expectedGen, () =>
        this.executeValidated(command, expectedGen)
      )
    }
    return this.executeValidated(command, expectedGen)
  }

  private runSerializedQueueOperation<T>(expectedGen: number, task: () => Promise<T>): Promise<T> {
    this.pendingQueueOperations += 1
    const wrapped = async (): Promise<T> => {
      try {
        if (this.generation !== expectedGen) {
          this.throwResetError()
        }
        return await task()
      } finally {
        if (this.generation === expectedGen) {
          this.pendingQueueOperations = Math.max(0, this.pendingQueueOperations - 1)
        }
      }
    }
    const run = this.queueMutex.then(wrapped, wrapped)
    this.queueMutex = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private assertSessionReady(): {
    state: ApplicationState
    spclientOrigin: string
  } {
    const state = this.store.getState()
    if (state.userSettings?.allowPlaybackControl === false) {
      throw new SpotifyApiError(
        403,
        'feature_disabled',
        'Playback control is disabled in Spotilocal Preferences'
      )
    }
    if (state.isLoggedIn === false) {
      throw new SpotifyApiError(503, 'not_logged_in', 'Spotify session is not logged in')
    }
    const snap = this.session.getSnapshot()
    if (state.isLoggedIn !== true || !snap.accessToken) {
      throw new SpotifyApiError(
        503,
        'session_not_ready',
        'Spotify session credentials are not ready yet'
      )
    }
    const now = monotonicNow()
    if (this.retryAfterUntil > now) {
      const remainingMs = Math.max(1_000, Math.ceil(this.retryAfterUntil - now))
      throw new SpotifyApiError(429, 'rate_limited', 'Spotify rate limit is active', {
        retryAfterMs: remainingMs
      })
    }
    return {
      state,
      spclientOrigin: snap.spclientOrigin
    }
  }

  private assertReadyForConnect(explicitDeviceId?: string): ConnectCommandContext {
    const { state, spclientOrigin } = this.assertSessionReady()
    if (explicitDeviceId !== undefined) {
      const targetDevice =
        (state.connectDevices ?? []).find((d) => d.id === explicitDeviceId) ?? null
      const aliasFromMap =
        state.connectDeviceAliasMap && Object.hasOwn(state.connectDeviceAliasMap, explicitDeviceId)
          ? state.connectDeviceAliasMap[explicitDeviceId]
          : null
      const targetDeviceAliasId =
        aliasFromMap ??
        (explicitDeviceId === state.activeDeviceId ? (state.activeDeviceAliasId ?? null) : null)
      return {
        state,
        targetDeviceId: explicitDeviceId,
        targetDeviceAliasId,
        targetDevice,
        isExplicitTarget: true,
        senderDeviceId: this.session.getSenderDeviceId(explicitDeviceId),
        spclientOrigin
      }
    }
    if (!state.activeDeviceId) {
      throw new SpotifyApiError(
        409,
        'no_active_device',
        'No active Spotify Connect device is currently available'
      )
    }
    const targetDevice =
      (state.connectDevices ?? []).find((d) => d.id === state.activeDeviceId) ?? null
    const aliasFromMap =
      state.connectDeviceAliasMap &&
      Object.hasOwn(state.connectDeviceAliasMap, state.activeDeviceId)
        ? state.connectDeviceAliasMap[state.activeDeviceId]
        : null
    return {
      state,
      targetDeviceId: state.activeDeviceId,
      targetDeviceAliasId: state.activeDeviceAliasId ?? aliasFromMap ?? null,
      targetDevice,
      isExplicitTarget: false,
      senderDeviceId: this.session.getSenderDeviceId(state.activeDeviceId),
      spclientOrigin
    }
  }

  private assertDeviceNotRestricted(ctx: ConnectCommandContext): void {
    if (ctx.targetDevice?.isRestricted) {
      throw new SpotifyApiError(
        409,
        'command_restricted',
        'Target Spotify Connect device is restricted from remote control'
      )
    }
  }

  private assertNotLocalHiddenPlayer(ctx: ConnectCommandContext): void {
    if (this.session.isLocalDevice(ctx.targetDeviceId)) {
      throw new SpotifyApiError(
        409,
        'command_restricted',
        "Spotilocal's hidden Web Player cannot play audio; transfer playback to another Spotify Connect device"
      )
    }
  }

  private recordSeekOverride(
    state: ApplicationState,
    positionMs: number,
    expectedGen: number
  ): void {
    if (this.generation !== expectedGen) {
      return
    }
    this.pendingSeekOverride = {
      positionMs,
      sentAtMs: this.nowMs(),
      trackKey: getTrackIdentityKey(state),
      serverLastUpdatedAt: state.serverLastUpdatedAt,
      rawPositionMs: state.rawPositionMs,
      lastUpdatedAt: state.lastUpdatedAt
    }
  }

  private resolveEffectivePositionMs(state: ApplicationState, nowMs: number): number {
    const override = this.pendingSeekOverride
    if (override) {
      const stateUnchanged =
        override.trackKey === getTrackIdentityKey(state) &&
        override.serverLastUpdatedAt === state.serverLastUpdatedAt &&
        override.rawPositionMs === state.rawPositionMs &&
        (override.serverLastUpdatedAt !== undefined ||
          override.lastUpdatedAt === state.lastUpdatedAt)
      if (stateUnchanged) {
        return interpolateCurrentPositionMs(
          {
            ...state,
            rawPositionMs: override.positionMs,
            lastUpdatedAt: override.sentAtMs
          },
          nowMs
        )
      }
      this.pendingSeekOverride = null
    }
    return interpolateCurrentPositionMs(state, nowMs)
  }

  private recordQueueMutationBaseline(
    state: ApplicationState,
    expectedGen: number,
    options?: { includeTrackIdentity?: boolean }
  ): void {
    if (this.generation !== expectedGen) {
      return
    }
    const baseline: PendingStateBaseline = {
      queueRevision: state.queueRevision,
      queueSignature: computeQueueSignature(state.queueNextTracks)
    }
    if (options?.includeTrackIdentity) {
      baseline.trackKey = getTrackIdentityKey(state)
      baseline.prevSignature = computeQueueSignature(state.queuePrevTracks)
    }
    this.pendingStateBaseline = baseline
  }

  private clearSeekOverride(expectedGen: number): void {
    if (this.generation === expectedGen) {
      this.pendingSeekOverride = null
    }
  }

  private hasStateAdvancedFromBaseline(
    baseline: PendingStateBaseline,
    state: ApplicationState
  ): boolean {
    if (state.queueRevision !== baseline.queueRevision) {
      return true
    }
    if (computeQueueSignature(state.queueNextTracks) !== baseline.queueSignature) {
      return true
    }
    if (baseline.trackKey !== undefined && getTrackIdentityKey(state) !== baseline.trackKey) {
      return true
    }
    if (
      baseline.prevSignature !== undefined &&
      computeQueueSignature(state.queuePrevTracks) !== baseline.prevSignature
    ) {
      return true
    }
    return false
  }

  private async waitForFreshQueueState(expectedGen: number): Promise<ApplicationState> {
    if (this.generation !== expectedGen) {
      this.throwResetError()
    }
    const initial = this.store.getState()
    const baseline = this.pendingStateBaseline
    if (!baseline || this.hasStateAdvancedFromBaseline(baseline, initial)) {
      this.pendingStateBaseline = null
      return initial
    }

    const selectWatchKey = (s: ApplicationState): string =>
      baseline.trackKey !== undefined
        ? `${s.queueRevision ?? ''}\0${computeQueueSignature(s.queueNextTracks)}\0${getTrackIdentityKey(s)}\0${computeQueueSignature(s.queuePrevTracks)}`
        : `${s.queueRevision ?? ''}\0${computeQueueSignature(s.queueNextTracks)}`

    const advanced = await new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null

      const finish = (didAdvance: boolean) => {
        if (settled) return
        settled = true
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (unsubscribe) {
          unsubscribe()
          unsubscribe = null
        }
        this.activeWaiterCancels.delete(onCancel)
        resolve(didAdvance)
      }

      const onCancel = () => finish(false)
      this.activeWaiterCancels.add(onCancel)

      const checkAdvanced = () => {
        if (this.generation !== expectedGen) {
          finish(false)
          return
        }
        if (this.hasStateAdvancedFromBaseline(baseline, this.store.getState())) {
          finish(true)
        }
      }

      unsubscribe = this.store.subscribe(selectWatchKey, checkAdvanced)

      // Check once after subscribing in case state changed synchronously.
      checkAdvanced()
      if (!settled) {
        timer = setTimeout(() => finish(false), this.queueSyncTimeoutMs)
        timer.unref?.()
      }
    })

    if (this.generation !== expectedGen) {
      this.throwResetError()
    }

    if (!advanced) {
      await this.tryRefreshClusterState(expectedGen)
    }

    if (this.generation !== expectedGen) {
      this.throwResetError()
    }

    this.pendingStateBaseline = null
    return this.store.getState()
  }

  private async tryRefreshClusterState(expectedGen: number = this.generation): Promise<void> {
    const snap = this.session.getSnapshot()
    if (!snap.accessToken || this.generation !== expectedGen) {
      return
    }
    const controller = new AbortController()
    this.activeControllers.add(controller)
    const timer = setTimeout(() => controller.abort(), CLUSTER_REFRESH_TIMEOUT_MS)
    timer.unref?.()
    try {
      const fetchFn = resolveSpotifyFetch(this.fetchImpl)
      const response = await fetchFn(`${snap.spclientOrigin}/connect-state/v1/cluster`, {
        method: 'GET',
        headers: this.session.buildSpotifyHeaders(),
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal
      })
      if (!response.ok) {
        cancelResponseBody(response)
        return
      }
      const text = await readBoundedResponseText(response, MAX_CLUSTER_RESPONSE_BYTES)
      if (!text || this.generation !== expectedGen) {
        return
      }
      const parsed = JSON.parse(text) as Record<string, unknown>
      if (
        this.generation === expectedGen &&
        this.store.getState().isLoggedIn === true &&
        parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed)
      ) {
        const playerState = parsed.player_state
        if (playerState) {
          this.applyClusterState(playerState, parsed)
        } else if ('active_device_id' in parsed || 'devices' in parsed) {
          this.applyClusterState(undefined, parsed)
        }
      }
    } catch {
      // Best-effort refresh only; proceed with latest local snapshot on failure.
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }
  }

  private async sendConnectRequest(
    method: 'POST' | 'PUT',
    url: string,
    payload: Record<string, unknown>,
    options?: { isExplicitTarget?: boolean; expectedGen?: number }
  ): Promise<void> {
    const expectedGen = options?.expectedGen ?? this.generation
    if (this.generation !== expectedGen) {
      this.throwResetError()
    }
    if (this.activeControllers.size >= MAX_IN_FLIGHT_COMMANDS) {
      throw new SpotifyApiError(429, 'rate_limited', 'Too many concurrent playback commands', {
        retryAfterMs: 1_000
      })
    }
    const preSendBaseline = this.captureReconcileBaseline(this.store.getState())
    const controller = new AbortController()
    this.activeControllers.add(controller)
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, COMMAND_TIMEOUT_MS)
    timer.unref?.()

    let responseStatus: number
    let errorBody = ''
    try {
      const fetchFn = resolveSpotifyFetch(this.fetchImpl)
      const response = await fetchFn(url, {
        method,
        headers: this.session.buildSpotifyHeaders({ contentType: 'application/json' }),
        body: JSON.stringify(payload),
        credentials: 'omit',
        redirect: 'manual',
        signal: controller.signal
      })

      responseStatus = response.status

      if (responseStatus >= 200 && responseStatus < 300) {
        cancelResponseBody(response)
        this.schedulePostCommandReconcile(expectedGen, preSendBaseline)
        return
      }

      if (responseStatus >= 300 && responseStatus < 400) {
        cancelResponseBody(response)
        throw new SpotifyApiError(
          502,
          'upstream_error',
          `Spotify Connect returned unexpected redirect (${responseStatus})`,
          { upstreamStatus: responseStatus }
        )
      }

      if (responseStatus === 429) {
        const retryAfterMs = parseUpstreamRetryAfterMs(
          response.headers?.get?.('retry-after') ?? null
        )
        cancelResponseBody(response)
        if (this.generation === expectedGen) {
          this.retryAfterUntil = monotonicNow() + retryAfterMs
        }
        throw new SpotifyApiError(429, 'rate_limited', 'Spotify rate limited playback control', {
          retryAfterMs,
          upstreamStatus: 429
        })
      }

      errorBody = (await readBoundedResponseText(response, MAX_CONTROL_RESPONSE_BYTES)) ?? ''
    } catch (error) {
      if (error instanceof SpotifyApiError) {
        throw error
      }
      if (timedOut) {
        throw new SpotifyApiError(504, 'upstream_timeout', 'Spotify Connect request timed out')
      }
      if (this.generation !== expectedGen) {
        this.throwResetError()
      }
      if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new SpotifyApiError(503, 'session_not_ready', 'Spotify Connect request was aborted')
      }
      logger.warn('spotify-commands', 'Connect request network error', error)
      throw new SpotifyApiError(502, 'upstream_error', 'Failed to reach Spotify Connect')
    } finally {
      clearTimeout(timer)
      this.activeControllers.delete(controller)
    }

    logger.warn(
      'spotify-commands',
      `Spotify Connect ${method} returned HTTP ${responseStatus}`,
      errorBody ? errorBody.slice(0, 500) : undefined
    )

    if (responseStatus === 401) {
      throw new SpotifyApiError(
        502,
        'upstream_auth_error',
        'Spotify rejected the session access token',
        { upstreamStatus: 401 }
      )
    }

    if (responseStatus === 403) {
      if (RESTRICTION_BODY_RE.test(errorBody)) {
        throw new SpotifyApiError(
          409,
          'command_restricted',
          'Spotify disallowed this playback command in the current state',
          { upstreamStatus: 403 }
        )
      }
      throw new SpotifyApiError(
        502,
        'upstream_auth_error',
        'Spotify rejected authorization for this command',
        { upstreamStatus: 403 }
      )
    }

    if (responseStatus === 404) {
      throw new SpotifyApiError(
        409,
        'no_active_device',
        options?.isExplicitTarget
          ? 'Target Spotify Connect device is not available'
          : 'Active Spotify Connect device is no longer available',
        { upstreamStatus: 404 }
      )
    }

    throw new SpotifyApiError(
      502,
      'upstream_error',
      `Spotify Connect returned HTTP ${responseStatus}`,
      { upstreamStatus: responseStatus }
    )
  }

  private async sendPlayerCommand(
    ctx: ConnectCommandContext,
    endpoint: string,
    args: Record<string, unknown> = {},
    expectedGen?: number
  ): Promise<void> {
    const senderId = encodeURIComponent(ctx.senderDeviceId)
    const targetId = encodeURIComponent(ctx.targetDeviceId)
    const url = `${ctx.spclientOrigin}/connect-state/v1/player/command/from/${senderId}/to/${targetId}`
    const commandBody: Record<string, unknown> = {
      ...args,
      endpoint,
      logging_params: {
        page_instance_ids: [],
        interaction_ids: [],
        command_id: randomBytes(16).toString('hex')
      }
    }
    const payload: Record<string, unknown> = { command: commandBody }
    if (ctx.targetDeviceAliasId) {
      payload.target_alias_id = ctx.targetDeviceAliasId
    }
    await this.sendConnectRequest('POST', url, payload, {
      isExplicitTarget: ctx.isExplicitTarget,
      expectedGen
    })
  }

  private async sendTransfer(
    ctx: ConnectCommandContext,
    play?: boolean,
    expectedGen?: number
  ): Promise<void> {
    const senderId = encodeURIComponent(ctx.senderDeviceId)
    const targetId = encodeURIComponent(ctx.targetDeviceId)
    const url = `${ctx.spclientOrigin}/connect-state/v1/connect/transfer/from/${senderId}/to/${targetId}`
    const restorePaused = play === true ? 'resume' : play === false ? 'pause' : 'restore'
    const payload: Record<string, unknown> = {
      command_id: randomBytes(16).toString('hex'),
      transfer_options: {
        restore_paused: restorePaused
      }
    }
    if (ctx.targetDeviceAliasId) {
      payload.target_alias_id = ctx.targetDeviceAliasId
    }
    await this.sendConnectRequest('POST', url, payload, {
      isExplicitTarget: ctx.isExplicitTarget,
      expectedGen
    })
  }

  private async executeValidated(command: SpotilocalCommand, expectedGen: number): Promise<void> {
    switch (command.command) {
      case 'transfer': {
        const ctx = this.assertReadyForConnect(command.deviceId)
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        await this.sendTransfer(ctx, command.play, expectedGen)
        return
      }

      case 'resume': {
        const ctx = this.assertReadyForConnect(command.deviceId)
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        if (command.deviceId !== undefined && command.deviceId !== ctx.state.activeDeviceId) {
          await this.sendTransfer(ctx, true, expectedGen)
        } else {
          await this.sendPlayerCommand(ctx, 'resume', {}, expectedGen)
        }
        return
      }

      case 'pause': {
        const ctx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(ctx)
        await this.sendPlayerCommand(ctx, 'pause', {}, expectedGen)
        return
      }

      case 'toggle_play': {
        const ctx = this.assertReadyForConnect(command.deviceId)
        this.assertDeviceNotRestricted(ctx)
        if (command.deviceId !== undefined && command.deviceId !== ctx.state.activeDeviceId) {
          this.assertNotLocalHiddenPlayer(ctx)
          await this.sendTransfer(ctx, true, expectedGen)
          return
        }
        const shouldPause =
          Boolean(ctx.state.activeDeviceId) && (ctx.state.rawIsPlaying || ctx.state.rawIsBuffering)
        if (!shouldPause) {
          this.assertNotLocalHiddenPlayer(ctx)
        }
        await this.sendPlayerCommand(ctx, shouldPause ? 'pause' : 'resume', {}, expectedGen)
        return
      }

      case 'play': {
        if (command.deviceId !== undefined && this.session.isLocalDevice(command.deviceId)) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            "Spotilocal's hidden Web Player cannot play audio; transfer playback to another Spotify Connect device"
          )
        }
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect(command.deviceId)
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        const targetContextUri = command.contextUri ?? command.uri
        const options: Record<string, unknown> = {
          initially_paused: false
        }
        if (command.contextUri) {
          options.skip_to = { track_uri: command.uri }
        }
        if (command.positionMs !== undefined) {
          options.seek_to = command.positionMs
        }
        await this.sendPlayerCommand(
          freshCtx,
          'play',
          {
            context: {
              uri: targetContextUri,
              url: `context://${targetContextUri}`,
              metadata: {}
            },
            options,
            play_origin: { feature_identifier: 'harmony' }
          },
          expectedGen
        )
        this.clearSeekOverride(expectedGen)
        this.recordQueueMutationBaseline(freshState, expectedGen, { includeTrackIdentity: true })
        return
      }

      case 'skip_next': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        await this.sendPlayerCommand(freshCtx, 'skip_next', {}, expectedGen)
        this.clearSeekOverride(expectedGen)
        this.recordQueueMutationBaseline(freshState, expectedGen, { includeTrackIdentity: true })
        return
      }

      case 'skip_prev': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        const allowSeeking = command.allowSeeking !== false
        if (!allowSeeking) {
          await this.sendPlayerCommand(
            freshCtx,
            'skip_prev',
            {
              options: { allow_seeking: false }
            },
            expectedGen
          )
          this.clearSeekOverride(expectedGen)
          this.recordQueueMutationBaseline(freshState, expectedGen, { includeTrackIdentity: true })
          return
        }
        const disallowSeeking = freshState.playerRestrictions?.disallowSeeking === true
        const currentPosMs = this.resolveEffectivePositionMs(freshState, this.nowMs())
        const audiblePrevCount = (freshState.queuePrevTracks ?? []).filter(
          (entry) => !isOmittedFromExposedQueue(entry, freshState.repeatMode)
        ).length
        const shouldRestart =
          !disallowSeeking &&
          (currentPosMs >= SKIP_PREV_RESTART_THRESHOLD_MS ||
            (audiblePrevCount === 0 && freshState.repeatMode !== 'context'))
        if (shouldRestart) {
          await this.sendPlayerCommand(freshCtx, 'seek_to', { value: 0 }, expectedGen)
          this.recordSeekOverride(freshState, 0, expectedGen)
        } else {
          await this.sendPlayerCommand(freshCtx, 'skip_prev', {}, expectedGen)
          this.clearSeekOverride(expectedGen)
          this.recordQueueMutationBaseline(freshState, expectedGen, { includeTrackIdentity: true })
        }
        return
      }

      case 'skip_to': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        const tracks = freshState.queueNextTracks
        if (tracks === undefined) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Queue state has not been received from Spotify yet'
          )
        }
        const index = findAudibleTrackIndexByUid(tracks, command.uid, freshState.repeatMode)
        if (index === -1) {
          throw new SpotifyApiError(
            404,
            'queue_item_not_found',
            `Queue item not found for uid: ${command.uid}`
          )
        }
        await this.sendPlayerCommand(
          freshCtx,
          'skip_next',
          {
            track: serializeContextTrack(tracks[index])
          },
          expectedGen
        )
        this.clearSeekOverride(expectedGen)
        this.recordQueueMutationBaseline(freshState, expectedGen, { includeTrackIdentity: true })
        return
      }

      case 'seek': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const ctx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        if (freshState.playerRestrictions?.disallowSeeking) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Seeking is not allowed in the current playback context'
          )
        }
        await this.sendPlayerCommand(ctx, 'seek_to', { value: command.positionMs }, expectedGen)
        this.recordSeekOverride(freshState, command.positionMs, expectedGen)
        return
      }

      case 'set_volume': {
        const ctx = this.assertReadyForConnect(command.deviceId)
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        const targetVolumeUnsupported = ctx.targetDevice
          ? ctx.targetDevice.supportsVolume === false
          : ctx.targetDeviceId === ctx.state.activeDeviceId &&
            ctx.state.device?.supportsVolume === false
        if (targetVolumeUnsupported) {
          throw new SpotifyApiError(
            409,
            'volume_unsupported',
            ctx.isExplicitTarget
              ? 'Target Spotify Connect device does not support remote volume control'
              : 'Active Spotify Connect device does not support remote volume control'
          )
        }
        const senderId = encodeURIComponent(ctx.senderDeviceId)
        const targetId = encodeURIComponent(ctx.targetDeviceId)
        const url = `${ctx.spclientOrigin}/connect-state/v1/connect/volume/from/${senderId}/to/${targetId}`
        const payload: Record<string, unknown> = {
          volume: Math.round(command.volume * MAX_SPOTIFY_VOLUME)
        }
        if (ctx.targetDeviceAliasId) {
          payload.command_options = { target_alias_id: ctx.targetDeviceAliasId }
        }
        await this.sendConnectRequest('PUT', url, payload, {
          isExplicitTarget: ctx.isExplicitTarget,
          expectedGen
        })
        return
      }

      case 'set_shuffle': {
        const ctx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        const { state } = ctx
        const restrictions = state.playerRestrictions
        if (restrictions?.disallowTogglingShuffle) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Shuffle cannot be modified in the current playback context'
          )
        }
        if (command.mode === 'smart') {
          if (restrictions?.disallowSmartShuffle) {
            throw new SpotifyApiError(
              409,
              'command_restricted',
              'Smart Shuffle is not allowed in the current playback context'
            )
          }
          await this.sendPlayerCommand(
            ctx,
            'set_options',
            {
              shuffling_context: true,
              modes: { context_enhancement: 'RECOMMENDATION' }
            },
            expectedGen
          )
          return
        }
        const optionArgs: Record<string, unknown> = {
          shuffling_context: command.mode === 'on'
        }
        if (state.shuffleMode === 'smart') {
          optionArgs.modes = { context_enhancement: 'NONE' }
        }
        await this.sendPlayerCommand(ctx, 'set_options', optionArgs, expectedGen)
        return
      }

      case 'set_repeat': {
        const ctx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(ctx)
        this.assertNotLocalHiddenPlayer(ctx)
        const { state } = ctx
        const restrictions = state.playerRestrictions
        if (command.mode === 'context') {
          if (restrictions?.disallowTogglingRepeatContext) {
            throw new SpotifyApiError(
              409,
              'command_restricted',
              'Context repeat is not allowed in the current playback context'
            )
          }
          await this.sendPlayerCommand(
            ctx,
            'set_options',
            {
              repeating_context: true,
              repeating_track: false
            },
            expectedGen
          )
          return
        }
        if (command.mode === 'track') {
          if (restrictions?.disallowTogglingRepeatTrack) {
            throw new SpotifyApiError(
              409,
              'command_restricted',
              'Track repeat is not allowed in the current playback context'
            )
          }
          const optionArgs: Record<string, unknown> = { repeating_track: true }
          if (!restrictions?.disallowTogglingRepeatContext) {
            optionArgs.repeating_context = true
          }
          await this.sendPlayerCommand(ctx, 'set_options', optionArgs, expectedGen)
          return
        }
        await this.sendPlayerCommand(
          ctx,
          'set_options',
          {
            repeating_context: false,
            repeating_track: false
          },
          expectedGen
        )
        return
      }

      case 'queue_add': {
        const isDefaultEnd =
          !('beforeUid' in command && command.beforeUid !== undefined) &&
          !('afterUid' in command && command.afterUid !== undefined) &&
          (!('position' in command) || command.position === undefined || command.position === 'end')

        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)

        if (isDefaultEnd) {
          if (freshState.playerRestrictions?.disallowAddToQueue) {
            throw new SpotifyApiError(
              409,
              'command_restricted',
              'Adding to queue is not allowed in the current playback context'
            )
          }
          await this.sendPlayerCommand(
            freshCtx,
            'add_to_queue',
            {
              track: serializeContextTrack(createQueuedTrackEntry(command.uri))
            },
            expectedGen
          )
          this.recordQueueMutationBaseline(freshState, expectedGen)
          return
        }

        if (freshState.playerRestrictions?.disallowSetQueue) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Modifying queue placement is not allowed in the current playback context'
          )
        }
        const currentTracks = freshState.queueNextTracks
        if (currentTracks === undefined) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Queue state has not been received from Spotify yet'
          )
        }

        const nextTracks = [...currentTracks]
        const newEntry = createQueuedTrackEntry(command.uri)
        let insertIndex: number
        if ('beforeUid' in command && command.beforeUid !== undefined) {
          const anchorIdx = findAudibleTrackIndexByUid(
            currentTracks,
            command.beforeUid,
            freshState.repeatMode
          )
          if (anchorIdx === -1) {
            throw new SpotifyApiError(
              404,
              'queue_item_not_found',
              `Queue item not found for beforeUid: ${command.beforeUid}`
            )
          }
          if (!isQueuedContextTrack(currentTracks[anchorIdx])) {
            throw new SpotifyApiError(
              400,
              'invalid_request',
              "beforeUid must reference a user-queued item (source: 'queue')"
            )
          }
          insertIndex = anchorIdx
        } else if ('afterUid' in command && command.afterUid !== undefined) {
          const anchorIdx = findAudibleTrackIndexByUid(
            currentTracks,
            command.afterUid,
            freshState.repeatMode
          )
          if (anchorIdx === -1) {
            throw new SpotifyApiError(
              404,
              'queue_item_not_found',
              `Queue item not found for afterUid: ${command.afterUid}`
            )
          }
          if (!isQueuedContextTrack(currentTracks[anchorIdx])) {
            throw new SpotifyApiError(
              400,
              'invalid_request',
              "afterUid must reference a user-queued item (source: 'queue')"
            )
          }
          insertIndex = anchorIdx + 1
        } else {
          // position === 'front'
          insertIndex = findFirstAudibleIndex(currentTracks, freshState.repeatMode)
        }

        nextTracks.splice(insertIndex, 0, newEntry)
        await this.sendSetQueue(freshCtx, freshState, nextTracks, expectedGen)
        return
      }

      case 'queue_move': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        if (freshState.playerRestrictions?.disallowSetQueue) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Reordering the queue is not allowed in the current playback context'
          )
        }
        const currentTracks = freshState.queueNextTracks
        if (currentTracks === undefined) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Queue state has not been received from Spotify yet'
          )
        }

        const sourceIdx = findAudibleTrackIndexByUid(
          currentTracks,
          command.uid,
          freshState.repeatMode
        )
        if (sourceIdx === -1) {
          throw new SpotifyApiError(
            404,
            'queue_item_not_found',
            `Queue item not found for uid: ${command.uid}`
          )
        }
        if (!isQueuedContextTrack(currentTracks[sourceIdx])) {
          throw new SpotifyApiError(
            400,
            'invalid_request',
            "queue_move uid must reference a user-queued item (source: 'queue')"
          )
        }

        const nextTracks = [...currentTracks]
        const [movedItem] = nextTracks.splice(sourceIdx, 1)

        let insertIndex: number
        if ('beforeUid' in command && command.beforeUid !== undefined) {
          const anchorIdx = findAudibleTrackIndexByUid(
            nextTracks,
            command.beforeUid,
            freshState.repeatMode
          )
          if (anchorIdx === -1) {
            throw new SpotifyApiError(
              404,
              'queue_item_not_found',
              `Queue item not found for beforeUid: ${command.beforeUid}`
            )
          }
          if (!isQueuedContextTrack(nextTracks[anchorIdx])) {
            throw new SpotifyApiError(
              400,
              'invalid_request',
              "beforeUid must reference a user-queued item (source: 'queue')"
            )
          }
          insertIndex = anchorIdx
        } else if ('afterUid' in command && command.afterUid !== undefined) {
          const anchorIdx = findAudibleTrackIndexByUid(
            nextTracks,
            command.afterUid,
            freshState.repeatMode
          )
          if (anchorIdx === -1) {
            throw new SpotifyApiError(
              404,
              'queue_item_not_found',
              `Queue item not found for afterUid: ${command.afterUid}`
            )
          }
          if (!isQueuedContextTrack(nextTracks[anchorIdx])) {
            throw new SpotifyApiError(
              400,
              'invalid_request',
              "afterUid must reference a user-queued item (source: 'queue')"
            )
          }
          insertIndex = anchorIdx + 1
        } else if (command.position === 'front') {
          insertIndex = findFirstAudibleIndex(nextTracks, freshState.repeatMode)
        } else {
          // position === 'end' of user queue
          const lastQueuedIdx = findLastQueuedAudibleIndex(nextTracks, freshState.repeatMode)
          insertIndex =
            lastQueuedIdx >= 0
              ? lastQueuedIdx + 1
              : findFirstAudibleIndex(nextTracks, freshState.repeatMode)
        }

        nextTracks.splice(insertIndex, 0, movedItem)
        const unchanged =
          nextTracks.length === currentTracks.length &&
          nextTracks.every((item, idx) => item === currentTracks[idx])
        if (unchanged) {
          return
        }
        await this.sendSetQueue(freshCtx, freshState, nextTracks, expectedGen)
        return
      }

      case 'queue_remove': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        if (freshState.playerRestrictions?.disallowSetQueue) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Removing items from the queue is not allowed in the current playback context'
          )
        }
        const currentTracks = freshState.queueNextTracks
        if (currentTracks === undefined) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Queue state has not been received from Spotify yet'
          )
        }

        const idx = findAudibleTrackIndexByUid(currentTracks, command.uid, freshState.repeatMode)
        if (idx === -1) {
          throw new SpotifyApiError(
            404,
            'queue_item_not_found',
            `Queue item not found for uid: ${command.uid}`
          )
        }
        const nextTracks = [...currentTracks]
        nextTracks.splice(idx, 1)
        await this.sendSetQueue(freshCtx, freshState, nextTracks, expectedGen)
        return
      }

      case 'queue_clear': {
        const freshState = await this.waitForFreshQueueState(expectedGen)
        const freshCtx = this.assertReadyForConnect()
        this.assertDeviceNotRestricted(freshCtx)
        this.assertNotLocalHiddenPlayer(freshCtx)
        if (freshState.playerRestrictions?.disallowSetQueue) {
          throw new SpotifyApiError(
            409,
            'command_restricted',
            'Clearing the queue is not allowed in the current playback context'
          )
        }
        const currentTracks = freshState.queueNextTracks
        if (currentTracks === undefined) {
          throw new SpotifyApiError(
            503,
            'session_not_ready',
            'Queue state has not been received from Spotify yet'
          )
        }

        const remaining = currentTracks.filter((item) => !isQueuedContextTrack(item))
        if (remaining.length === currentTracks.length) {
          return
        }
        await this.sendSetQueue(freshCtx, freshState, remaining, expectedGen)
        return
      }
    }
  }

  private async sendSetQueue(
    ctx: ConnectCommandContext,
    state: ApplicationState,
    nextTracks: ContextTrack[],
    expectedGen: number
  ): Promise<void> {
    const args: Record<string, unknown> = {
      next_tracks: nextTracks.map(serializeContextTrack),
      prev_tracks: (state.queuePrevTracks ?? []).map(serializeContextTrack)
    }
    if (state.queueRevision) {
      args.queue_revision = state.queueRevision
    }
    await this.sendPlayerCommand(ctx, 'set_queue', args, expectedGen)
    this.recordQueueMutationBaseline(state, expectedGen)
  }
}

export const spotifyCommandController = new SpotifyCommandController()
spotifySession.subscribeReset(() => {
  spotifyCommandController.reset()
})
