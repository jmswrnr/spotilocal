import {
  applySpotilocalMessage,
  decodeSpotilocalMeta,
  getPlaybackFrame,
  parseSpotilocalMessage,
  parseSpotifyUri,
  type SpotilocalPlaybackFrame,
  type SpotilocalPlaybackFrameOptions
} from './helpers.js'
import {
  SPOTILOCAL_DEFAULT_PORT,
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalApiErrorCode,
  type SpotilocalCommand,
  type SpotilocalHealthResponse,
  type SpotilocalLookupMetaField,
  type SpotilocalLookupResponse,
  type SpotilocalMetaField,
  type SpotilocalMetaFieldSpec,
  type SpotilocalMetaScope,
  type SpotilocalQueueAddResult,
  type SpotilocalQueuePlacement,
  type SpotilocalQueuePosition,
  type SpotilocalRepeatMode,
  type SpotilocalSearchResponse,
  type SpotilocalShuffleMode,
  type SpotilocalState
} from './types.js'

export type SpotilocalConnectionStatus = 'disconnected' | 'connecting' | 'connected'

export type SpotilocalClientErrorCode =
  'incompatible_version' | 'invalid_message' | 'socket_error' | 'no_websocket' | 'http_error'

export interface SpotilocalClientErrorDetails {
  apiCode?: SpotilocalApiErrorCode
  retryAfterMs?: number
  upstreamStatus?: number
}

export class SpotilocalClientError extends Error {
  public readonly status?: number
  public readonly apiCode?: SpotilocalApiErrorCode
  public readonly retryAfterMs?: number
  public readonly upstreamStatus?: number

  constructor(
    public readonly code: SpotilocalClientErrorCode,
    message: string,
    public readonly cause?: unknown,
    status?: number,
    details?: SpotilocalClientErrorDetails
  ) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'SpotilocalClientError'
    if (status !== undefined) {
      this.status = status
    }
    if (details?.apiCode !== undefined) {
      this.apiCode = details.apiCode
    }
    if (details?.retryAfterMs !== undefined) {
      this.retryAfterMs = details.retryAfterMs
    }
    if (details?.upstreamStatus !== undefined) {
      this.upstreamStatus = details.upstreamStatus
    }
  }
}

export interface SpotilocalWebSocketLike {
  readyState: number
  binaryType?: string
  close(code?: number, reason?: string): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'close', listener: () => void): void
  addEventListener(type: 'error', listener: (event: unknown) => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

export type SpotilocalWebSocketConstructor = new (url: string) => SpotilocalWebSocketLike

export interface SpotilocalStateQueryOptions {
  /** Include Mix/Crossfade transition data (default `true`; set `false` to opt out). */
  transitions?: boolean
  /** Opt in to Spotify Mix `curves` and `effects` polylines on `transition` (default `false`). */
  curves?: boolean
  /** Opt in to upcoming `queue` items: `false`/`0` (default), `true` (`5` items), or `1..20`. */
  queue?: boolean | number
  /** Opt in to recently played `previous` items: `false`/`0` (default), `true` (`5` items), or `1..20`. */
  previous?: boolean | number
  /** Opt in to online Spotify Connect devices (`state.devices`, requires *Allow playback control*; default `false`). */
  devices?: boolean
  /**
   * Opt in to extended metadata (`state.meta`): `true` (all fields), array of field specs
   * (e.g. `['colors', 'audio', 'waveform:next', 'artist']`), or field-to-scope map.
   */
  meta?:
    | boolean
    | readonly SpotilocalMetaFieldSpec[]
    | Partial<Record<SpotilocalMetaField, boolean | SpotilocalMetaScope>>
  /** Downsample `waveform` and `vocals` to `1..4096` max-pooled bins on the server. */
  waveformBins?: number
}

export interface SpotilocalClientOptions extends SpotilocalStateQueryOptions {
  /** Full WebSocket URL (overrides `host` and `port`, and derives HTTP `baseUrl` if omitted). */
  url?: string
  /** Base HTTP URL (overrides `host` and `port`, and derives WS `url` if omitted), e.g. `http://127.0.0.1:24872`. */
  baseUrl?: string
  /** Hostname to connect to (default `'127.0.0.1'`). */
  host?: string
  /** Port to connect to (default `24872`). */
  port?: number
  /** Custom `fetch` implementation for HTTP helpers/methods. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch
  /** Custom WebSocket constructor (e.g. `ws` on Node 20). Defaults to `globalThis.WebSocket`. */
  WebSocket?: SpotilocalWebSocketConstructor
  /** Automatically reconnect on close with exponential backoff (default `true`). */
  reconnect?: boolean
  /** Initial reconnect delay in ms (default `1000`). */
  reconnectMinDelayMs?: number
  /** Maximum reconnect delay in ms (default `15000`). */
  reconnectMaxDelayMs?: number
  /**
   * Maximum time in ms to wait for a socket to open and receive its initial `'state'` snapshot
   * before closing and reconnecting (default `10000`; pass `0` to disable).
   */
  connectTimeoutMs?: number
  /** Optional immediate state listener. */
  onState?: (state: SpotilocalState) => void
  /** Optional immediate connection status listener. */
  onStatusChange?: (status: SpotilocalConnectionStatus) => void
  /** Optional immediate error listener. */
  onError?: (error: SpotilocalClientError) => void
}

export type SpotilocalUriTarget = string | { uri: string }

export interface SpotilocalRequestOptions {
  signal?: AbortSignal
}

export interface SpotilocalDeviceTargetOptions extends SpotilocalRequestOptions {
  /** Optional Spotify Connect target device ID from `state.devices`. */
  deviceId?: string
}

export interface SpotilocalPlayOptions extends SpotilocalDeviceTargetOptions {
  contextUri?: SpotilocalUriTarget
  positionMs?: number
}

export interface SpotilocalTransferOptions extends SpotilocalRequestOptions {
  /**
   * Playback behavior after transferring:
   * - `true`: resume playback on the target device (`restore_paused: 'resume'`)
   * - `false`: transfer paused (`restore_paused: 'pause'`)
   * - omitted: preserve current play/pause state (`restore_paused: 'restore'`)
   */
  play?: boolean
}

export interface SpotilocalSkipPreviousOptions extends SpotilocalRequestOptions {
  /**
   * When `true` (default, matching Spotify's Previous button), restarts the current track from
   * `0:00` if past ~3 seconds; when `false`, always skips to the previous track.
   */
  allowSeeking?: boolean
}

export type SpotilocalQueueAddOptions = SpotilocalRequestOptions & {
  /**
   * Whether to wait (up to 10 s) for Spotify to confirm the queued item's `uid` (default `true`).
   * Pass `false` for instant fire-and-forget once Spotify accepts the command (`Promise<void>`).
   */
  waitForUid?: boolean
} & (
    | { position?: SpotilocalQueuePosition; beforeUid?: never; afterUid?: never }
    | { beforeUid: string; position?: never; afterUid?: never }
    | { afterUid: string; position?: never; beforeUid?: never }
  )

export type SpotilocalQueueMoveOptions = SpotilocalRequestOptions & SpotilocalQueuePlacement

export interface SpotilocalSearchOptions extends SpotilocalRequestOptions {
  /** Number of tracks to return (`1..50`, default `10`). */
  limit?: number
  /** Pagination offset (`0..1000`, default `0`). */
  offset?: number
}

export interface SpotilocalLookupOptions extends SpotilocalRequestOptions {
  /**
   * Opt in to extended metadata (`res.meta`): `true` (all track/album/artist fields),
   * an array of fields (e.g. `['artist', 'catalog', 'album']`), or a field map.
   * Requires *Allow fetching extra metadata* in Preferences.
   */
  meta?:
    | boolean
    | readonly SpotilocalLookupMetaField[]
    | Partial<Record<SpotilocalLookupMetaField, boolean>>
  /** Downsample `waveform` and `vocals` to `1..4096` max-pooled bins on the server. */
  waveformBins?: number
}

export interface SpotilocalQueueController {
  /**
   * Add a track, episode, or chapter URI (or `{ uri }` object) to the queue without waiting for
   * Spotify's `uid` echo (fire-and-forget). Use `toSpotifyUri()` first for `open.spotify.com` links.
   */
  add(
    target: SpotilocalUriTarget,
    options: SpotilocalQueueAddOptions & { waitForUid: false }
  ): Promise<void>
  /**
   * Add a track, episode, or chapter URI (or `{ uri }` object) to the queue and wait (up to 10 s)
   * for Spotify to confirm its queue `uid`. Use `toSpotifyUri()` first for `open.spotify.com` links.
   *
   * Returns `{ uid: null }` (without throwing) if Spotify accepted the add (`200 OK`) but no `uid`
   * was echoed (e.g. appended beyond Spotify Connect's rolling visible queue window, or the active
   * device did not respond within 10 s). Do not retry on `uid: null`.
   */
  add(
    target: SpotilocalUriTarget,
    options?: SpotilocalQueueAddOptions & { waitForUid?: true }
  ): Promise<SpotilocalQueueAddResult>
  add(
    target: SpotilocalUriTarget,
    options?: SpotilocalQueueAddOptions
  ): Promise<SpotilocalQueueAddResult | void>
  move(uid: string, options: SpotilocalQueueMoveOptions): Promise<void>
  remove(uid: string, options?: SpotilocalRequestOptions): Promise<void>
  clear(options?: SpotilocalRequestOptions): Promise<void>
}

export interface SpotilocalSubscribeOptions {
  /**
   * When `true`, immediately invokes the listener with the last cached state even
   * while disconnected. Defaults to `false` (waits for a fresh live snapshot when disconnected;
   * always replays immediately when connected with a live snapshot).
   */
  replayStale?: boolean
}

export interface SpotilocalOnFrameOptions {
  /**
   * Fixed polling interval in ms (e.g. `250` for Node.js scripts or hardware controllers
   * where `requestAnimationFrame` is unavailable). When omitted, uses `requestAnimationFrame`
   * in browsers and emits only on state changes in non-browser runtimes.
   */
  intervalMs?: number
  /**
   * Point during an active transition at which `frame.item` and `frame.progress` switch from
   * `from` to `to`: a normalized `[0, 1]` number (defaults to `0`, matching `state.current` 1:1)
   * or `'handoff'` to switch automatically at `transition.handoffProgress`.
   */
  switchAt?: number | 'handoff'
}

export interface SpotilocalClient {
  connect(): void
  disconnect(): void
  /** Latest received `SpotilocalState` snapshot (retains last cached state across disconnects), or `null`. */
  getState(): SpotilocalState | null
  /**
   * Compute a live playback frame (`item`, `progress`, `transition`, etc.) from the active live
   * snapshot, or `null` when disconnected or before the first snapshot arrives.
   */
  getFrame(nowOrOptions?: number | SpotilocalPlaybackFrameOptions): SpotilocalPlaybackFrame | null
  getStatus(): SpotilocalConnectionStatus
  /**
   * Subscribe to discrete `SpotilocalState` updates. Replays immediately when connected with a
   * live snapshot; pass `{ replayStale: true }` to also replay cached state while disconnected.
   */
  subscribe(
    listener: (state: SpotilocalState) => void,
    options?: SpotilocalSubscribeOptions
  ): () => void
  /**
   * Subscribe to live playback frames (`item`, `progress`, `transition`).
   * Runs at 60fps via `requestAnimationFrame` in browsers (or every `options.intervalMs` ms in Node.js),
   * sleeps at 0% CPU when paused or disconnected, and returns an unsubscribe function.
   */
  onFrame(
    listener: (frame: SpotilocalPlaybackFrame, state: SpotilocalState) => void,
    options?: SpotilocalOnFrameOptions
  ): () => void
  onStatusChange(listener: (status: SpotilocalConnectionStatus) => void): () => void
  onError(listener: (error: SpotilocalClientError) => void): () => void
  /** Start playing a track, album, playlist, episode, or other playable Spotify URI (or `{ uri }` object). Convert links with `toSpotifyUri()` first. */
  play(target: SpotilocalUriTarget, options?: SpotilocalPlayOptions): Promise<void>
  /** Resume paused playback on the active (or specified) Spotify Connect device. */
  resume(options?: SpotilocalDeviceTargetOptions): Promise<void>
  /** Pause playback on the active Connect device. */
  pause(options?: SpotilocalRequestOptions): Promise<void>
  /**
   * Toggle between playing and paused on the active device. When a non-active `deviceId` is
   * provided, transfers and resumes playback on that device even if another device is playing.
   */
  togglePlay(options?: SpotilocalDeviceTargetOptions): Promise<void>
  /** Skip to the next track. */
  skipNext(options?: SpotilocalRequestOptions): Promise<void>
  /** Skip to the previous track (or restart the current track when `allowSeeking` is `true`, the default). */
  skipPrevious(options?: SpotilocalSkipPreviousOptions): Promise<void>
  /** Jump playback directly to an upcoming item in `state.queue` by its `uid`. */
  skipTo(uid: string, options?: SpotilocalRequestOptions): Promise<void>
  /** Seek to `positionMs` (`>= 0`) in the current item. */
  seek(positionMs: number, options?: SpotilocalRequestOptions): Promise<void>
  /** Set normalized `[0, 1]` playback volume on the active (or specified) Spotify Connect device. */
  setVolume(volume: number, options?: SpotilocalDeviceTargetOptions): Promise<void>
  /** Set shuffle mode (`boolean` or `'off' | 'on' | 'smart'`). */
  setShuffle(
    mode: boolean | SpotilocalShuffleMode,
    options?: SpotilocalRequestOptions
  ): Promise<void>
  /** Set repeat mode (`'off' | 'context' | 'track'`). */
  setRepeat(mode: SpotilocalRepeatMode, options?: SpotilocalRequestOptions): Promise<void>
  /** Transfer playback to another Spotify Connect device by its `id` from `state.devices`. */
  transfer(deviceId: string, options?: SpotilocalTransferOptions): Promise<void>
  /** Queue management methods (`add`, `move`, `remove`, `clear`). */
  readonly queue: SpotilocalQueueController
  /** Search Spotify's track catalog (requires *Allow catalog search* in Preferences). */
  search(query: string, options?: SpotilocalSearchOptions): Promise<SpotilocalSearchResponse>
  /**
   * Look up a single Spotify track by its `spotify:track:...` URI (or `{ uri }` object) with
   * optional extended metadata (`options.meta`). Convert links with `toSpotifyUri()` first.
   */
  lookup(
    target: SpotilocalUriTarget,
    options?: SpotilocalLookupOptions
  ): Promise<SpotilocalLookupResponse>
  /** Send a raw `SpotilocalCommand` payload to `POST /api/command`. */
  sendCommand(
    command: Extract<SpotilocalCommand, { command: 'queue_add' }> & { waitForUid: false },
    options?: SpotilocalRequestOptions
  ): Promise<void>
  sendCommand(
    command: Extract<SpotilocalCommand, { command: 'queue_add' }> & { waitForUid?: true },
    options?: SpotilocalRequestOptions
  ): Promise<SpotilocalQueueAddResult>
  sendCommand(
    command: Exclude<SpotilocalCommand, { command: 'queue_add' }>,
    options?: SpotilocalRequestOptions
  ): Promise<void>
  sendCommand(
    command: SpotilocalCommand,
    options?: SpotilocalRequestOptions
  ): Promise<SpotilocalQueueAddResult | void>
  /** Fetch `/health` using this client's configured HTTP endpoint. */
  fetchHealth(options?: SpotilocalRequestOptions): Promise<SpotilocalHealthResponse>
  /** Fetch `/api/state` using this client's configured HTTP endpoint and default state query options. */
  fetchState(
    options?: SpotilocalStateQueryOptions & SpotilocalRequestOptions
  ): Promise<SpotilocalState>
}

interface InternalFrameLoop {
  wake(): void
  stop(): void
}

const createInternalFrameLoop = (
  getState: () => SpotilocalState | null,
  subscribe: (listener: () => void) => () => void,
  onFrame: (frame: SpotilocalPlaybackFrame, state: SpotilocalState) => void,
  options?: SpotilocalOnFrameOptions
): InternalFrameLoop => {
  const intervalMs =
    typeof options?.intervalMs === 'number' &&
    Number.isFinite(options.intervalMs) &&
    options.intervalMs > 0
      ? options.intervalMs
      : null
  const switchAt = options?.switchAt
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let stopped = false

  const emitOnce = (): SpotilocalState | null => {
    const state = getState()
    if (!state) {
      return null
    }
    const now = Date.now()
    const frame =
      switchAt !== undefined
        ? getPlaybackFrame(state, { switchAt, now })
        : getPlaybackFrame(state, now)
    try {
      onFrame(frame, state)
    } catch {
      // Isolate consumer frame callback exceptions so one faulty frame cannot kill the loop.
    }
    return getState()
  }

  const cancel = () => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
    rafId = null
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }

  const scheduleNext = (state: SpotilocalState | null) => {
    if (
      stopped ||
      rafId !== null ||
      timerId !== null ||
      !state?.isPlaying ||
      typeof state.lastUpdatedAt !== 'number' ||
      !Number.isFinite(state.lastUpdatedAt)
    ) {
      return
    }
    if (intervalMs !== null) {
      timerId = setTimeout(tick, intervalMs)
    } else if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(tick)
    }
  }

  const tick = () => {
    rafId = null
    timerId = null
    if (stopped) {
      return
    }
    const state = emitOnce()
    scheduleNext(state)
  }

  let hasWoken = false
  const wake = () => {
    if (stopped) {
      return
    }
    hasWoken = true
    cancel()
    const state = emitOnce()
    scheduleNext(state)
  }

  const unsubscribe = subscribe(wake)
  if (!hasWoken) {
    wake()
  }

  return {
    wake,
    stop: () => {
      if (stopped) {
        return
      }
      stopped = true
      cancel()
      unsubscribe()
    }
  }
}

let cachedTextDecoder: TextDecoder | null = null
const getTextDecoder = (): TextDecoder => (cachedTextDecoder ??= new TextDecoder())

const decodeMessageData = (data: unknown): string | unknown => {
  if (typeof data === 'string') {
    return data
  }
  if (data instanceof ArrayBuffer) {
    return getTextDecoder().decode(data)
  }
  if (ArrayBuffer.isView(data)) {
    return getTextDecoder().decode(data)
  }
  return String(data)
}

const formatUrlHost = (host: string): string =>
  host.includes(':') && !host.startsWith('[') && !host.endsWith(']') ? `[${host}]` : host

const serializeMetaOption = (meta: SpotilocalStateQueryOptions['meta']): string | null => {
  if (!meta) {
    return null
  }
  if (meta === true) {
    return 'all'
  }
  if (Array.isArray(meta)) {
    const specs = meta.filter(
      (spec): spec is string => typeof spec === 'string' && spec.trim().length > 0
    )
    return specs.length > 0 ? specs.join(',') : null
  }
  if (typeof meta === 'object') {
    const specs: string[] = []
    for (const [field, value] of Object.entries(meta)) {
      if (value === true) {
        specs.push(field)
      } else if (typeof value === 'string' && value.trim().length > 0) {
        specs.push(`${field}:${value.trim()}`)
      }
    }
    return specs.length > 0 ? specs.join(',') : null
  }
  return null
}

const appendStateQueryParams = (baseUrl: string, options: SpotilocalStateQueryOptions): string => {
  const params: Array<[string, string]> = []
  if (options.transitions === false) {
    params.push(['transitions', 'false'])
  } else if (options.curves === true) {
    params.push(['curves', 'true'])
  }
  if (options.queue === true) {
    params.push(['queue', 'true'])
  } else if (typeof options.queue === 'number' && Number.isFinite(options.queue)) {
    const count = Math.min(20, Math.floor(options.queue))
    if (count >= 1) {
      params.push(['queue', String(count)])
    }
  }
  if (options.previous === true) {
    params.push(['previous', 'true'])
  } else if (typeof options.previous === 'number' && Number.isFinite(options.previous)) {
    const count = Math.min(20, Math.floor(options.previous))
    if (count >= 1) {
      params.push(['previous', String(count)])
    }
  }
  if (options.devices === true) {
    params.push(['devices', 'true'])
  }
  const serializedMeta = serializeMetaOption(options.meta)
  if (serializedMeta) {
    params.push(['meta', serializedMeta])
  }
  if (
    typeof options.waveformBins === 'number' &&
    Number.isFinite(options.waveformBins) &&
    options.waveformBins >= 1
  ) {
    params.push(['waveformBins', String(Math.min(4096, Math.floor(options.waveformBins)))])
  }
  if (params.length === 0) {
    return baseUrl
  }
  try {
    const parsed = new URL(baseUrl)
    for (const [k, v] of params) {
      if (!parsed.searchParams.has(k)) {
        parsed.searchParams.set(k, v)
      }
    }
    return parsed.toString()
  } catch {
    const sep = baseUrl.includes('?') ? '&' : '?'
    return `${baseUrl}${sep}${params.map(([k, v]) => `${k}=${v}`).join('&')}`
  }
}

const deriveHttpBaseUrlFromWsUrl = (wsUrl: string): string => {
  try {
    const parsed = new URL(wsUrl)
    if (parsed.protocol === 'ws:') {
      parsed.protocol = 'http:'
    } else if (parsed.protocol === 'wss:') {
      parsed.protocol = 'https:'
    }
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return wsUrl
      .replace(/^ws:/i, 'http:')
      .replace(/^wss:/i, 'https:')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
  }
}

const normalizeHttpBaseUrl = (httpBaseUrl: string): string => {
  try {
    const parsed = new URL(httpBaseUrl)
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return httpBaseUrl.replace(/[?#].*$/, '').replace(/\/+$/, '')
  }
}

const deriveWsUrlFromHttpBaseUrl = (httpBaseUrl: string): string => {
  const normalized = normalizeHttpBaseUrl(httpBaseUrl)
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'ws:'
    } else if (parsed.protocol === 'https:') {
      parsed.protocol = 'wss:'
    }
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return normalized
      .replace(/^http:/i, 'ws:')
      .replace(/^https:/i, 'wss:')
      .replace(/\/+$/, '')
  }
}

const resolveUriTarget = (target: SpotilocalUriTarget): string => {
  const raw = typeof target === 'string' ? target : target?.uri
  if (typeof raw !== 'string') {
    return ''
  }
  const trimmed = raw.trim()
  if (trimmed.toLowerCase().startsWith('spotify:')) {
    return parseSpotifyUri(trimmed)?.uri ?? trimmed
  }
  return trimmed
}

const serializeLookupMetaQuery = (meta: SpotilocalLookupOptions['meta']): string | null => {
  if (!meta) return null
  if (meta === true) return 'all'
  if (Array.isArray(meta)) {
    const parts: string[] = []
    for (const field of meta) {
      if (typeof field !== 'string') continue
      const trimmed = field.trim()
      if (trimmed) parts.push(trimmed)
    }
    return parts.length > 0 ? parts.join(',') : null
  }
  if (typeof meta === 'object') {
    const parts: string[] = []
    for (const [field, enabled] of Object.entries(meta)) {
      if (enabled === true) {
        parts.push(field)
      }
    }
    return parts.length > 0 ? parts.join(',') : null
  }
  return null
}

export const createSpotilocalClient = (options: SpotilocalClientOptions = {}): SpotilocalClient => {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? SPOTILOCAL_DEFAULT_PORT
  const wsBaseUrl =
    options.url ??
    (options.baseUrl
      ? deriveWsUrlFromHttpBaseUrl(options.baseUrl)
      : `ws://${formatUrlHost(host)}:${port}`)
  const httpBaseUrl = options.baseUrl
    ? normalizeHttpBaseUrl(options.baseUrl)
    : options.url
      ? deriveHttpBaseUrlFromWsUrl(options.url)
      : `http://${formatUrlHost(host)}:${port}`
  const defaultStateQueryOptions: SpotilocalStateQueryOptions = {
    transitions: options.transitions,
    curves: options.curves,
    queue: options.queue,
    previous: options.previous,
    devices: options.devices,
    meta: options.meta,
    waveformBins: options.waveformBins
  }
  const buildHttpOptions = (reqOptions?: SpotilocalRequestOptions): SpotilocalHttpOptions => ({
    baseUrl: httpBaseUrl,
    fetch: options.fetch,
    signal: reqOptions?.signal
  })
  const url = appendStateQueryParams(wsBaseUrl, options)
  const reconnect = options.reconnect ?? true
  const minDelay =
    typeof options.reconnectMinDelayMs === 'number' &&
    Number.isFinite(options.reconnectMinDelayMs) &&
    options.reconnectMinDelayMs > 0
      ? options.reconnectMinDelayMs
      : 1000
  const maxDelay =
    typeof options.reconnectMaxDelayMs === 'number' &&
    Number.isFinite(options.reconnectMaxDelayMs) &&
    options.reconnectMaxDelayMs >= minDelay
      ? options.reconnectMaxDelayMs
      : Math.max(minDelay, 15000)
  const connectTimeoutMs =
    options.connectTimeoutMs === 0
      ? 0
      : typeof options.connectTimeoutMs === 'number' &&
          Number.isFinite(options.connectTimeoutMs) &&
          options.connectTimeoutMs > 0
        ? options.connectTimeoutMs
        : 10_000

  const stateListeners = new Set<(state: SpotilocalState) => void>()
  const statusListeners = new Set<(status: SpotilocalConnectionStatus) => void>()
  const errorListeners = new Set<(error: SpotilocalClientError) => void>()
  const frameLoops = new Set<InternalFrameLoop>()

  if (options.onState) stateListeners.add(options.onState)
  if (options.onStatusChange) statusListeners.add(options.onStatusChange)
  if (options.onError) errorListeners.add(options.onError)

  let currentState: SpotilocalState | null = null
  let hasLiveSnapshot = false
  let status: SpotilocalConnectionStatus = 'disconnected'
  let socket: SpotilocalWebSocketLike | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let connectTimer: ReturnType<typeof setTimeout> | null = null
  let attempt = 0
  let shouldStayConnected = false

  const pauseFrameLoops = () => {
    for (const loop of [...frameLoops]) {
      loop.wake()
    }
  }

  const notifyListeners = <T>(listeners: Set<(value: T) => void>, value: T) => {
    for (const listener of [...listeners]) {
      try {
        listener(value)
      } catch {
        // Isolate consumer callback exceptions so one faulty listener cannot
        // starve other subscribers or break the reconnect lifecycle.
      }
    }
  }

  const setStatus = (next: SpotilocalConnectionStatus) => {
    if (status === next) return
    status = next
    notifyListeners(statusListeners, next)
  }

  const emitError = (error: SpotilocalClientError) => {
    notifyListeners(errorListeners, error)
  }

  const emitState = (next: SpotilocalState) => {
    notifyListeners(stateListeners, next)
  }

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const scheduleReconnect = () => {
    if (!reconnect || !shouldStayConnected || socket !== null) {
      return
    }
    clearReconnectTimer()
    const baseDelay = Math.min(maxDelay, minDelay * Math.pow(2, attempt))
    const delay = Math.max(1, Math.round(baseDelay * (0.5 + 0.5 * Math.random())))
    attempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      openSocket()
    }, delay)
  }

  const startConnectTimer = (ws: SpotilocalWebSocketLike) => {
    if (connectTimeoutMs <= 0) {
      return
    }
    clearConnectTimer()
    connectTimer = setTimeout(() => {
      connectTimer = null
      if (socket !== ws || !shouldStayConnected || hasLiveSnapshot) {
        return
      }
      socket = null
      hasLiveSnapshot = false
      pauseFrameLoops()
      try {
        ws.close()
      } catch {
        // Ignore errors from closing an unresponsive socket.
      }
      setStatus('disconnected')
      emitError(
        new SpotilocalClientError(
          'socket_error',
          `WebSocket connection timed out after ${connectTimeoutMs}ms on ${url}`
        )
      )
      scheduleReconnect()
    }, connectTimeoutMs)
  }

  const openSocket = () => {
    if (!shouldStayConnected || socket !== null) {
      return
    }
    const WS =
      options.WebSocket ??
      (globalThis.WebSocket as unknown as SpotilocalWebSocketConstructor | undefined)
    if (!WS) {
      emitError(
        new SpotilocalClientError(
          'no_websocket',
          'No WebSocket implementation found. Pass `WebSocket` (e.g. from `ws`) in options.'
        )
      )
      setStatus('disconnected')
      return
    }

    setStatus('connecting')
    // A synchronous onStatusChange('connecting') listener may have called disconnect() or connect().
    if (!shouldStayConnected || socket !== null) {
      return
    }
    let ws: SpotilocalWebSocketLike
    try {
      ws = new WS(url)
      try {
        ws.binaryType = 'arraybuffer'
      } catch {
        // Ignore read-only or unsupported binaryType on custom WebSocket implementations.
      }
    } catch (cause) {
      setStatus('disconnected')
      emitError(new SpotilocalClientError('socket_error', `Failed to connect to ${url}`, cause))
      if (shouldStayConnected && socket === null) {
        scheduleReconnect()
      }
      return
    }

    socket = ws
    hasLiveSnapshot = false
    startConnectTimer(ws)

    ws.addEventListener('open', () => {
      if (socket !== ws) return
      setStatus('connected')
    })

    ws.addEventListener('message', (event) => {
      if (socket !== ws) return
      const result = parseSpotilocalMessage(decodeMessageData(event.data))
      if (!result.ok) {
        if (result.reason === 'incompatible_version') {
          clearConnectTimer()
        }
        emitError(
          new SpotilocalClientError(
            result.reason === 'incompatible_version' ? 'incompatible_version' : 'invalid_message',
            result.message
          )
        )
        return
      }
      const nextState = applySpotilocalMessage(
        hasLiveSnapshot ? currentState : null,
        result.message
      )
      if (!nextState) {
        emitError(
          new SpotilocalClientError(
            'invalid_message',
            'Received patch message before initial state snapshot'
          )
        )
        return
      }
      if (result.message.command === 'state') {
        clearConnectTimer()
        attempt = 0
      }
      hasLiveSnapshot = true
      currentState = nextState
      emitState(currentState)
    })

    ws.addEventListener('error', (event) => {
      if (socket !== ws) return
      emitError(new SpotilocalClientError('socket_error', `WebSocket error on ${url}`, event))
    })

    ws.addEventListener('close', () => {
      if (socket !== ws) return
      clearConnectTimer()
      socket = null
      hasLiveSnapshot = false
      pauseFrameLoops()
      setStatus('disconnected')
      scheduleReconnect()
    })
  }

  const connect = () => {
    shouldStayConnected = true
    if (socket) {
      return
    }
    clearReconnectTimer()
    openSocket()
  }

  const disconnect = () => {
    shouldStayConnected = false
    hasLiveSnapshot = false
    clearConnectTimer()
    clearReconnectTimer()
    attempt = 0
    pauseFrameLoops()
    const active = socket
    socket = null
    if (active) {
      try {
        active.close()
      } catch {
        // Ignore errors from closing an already-closed socket.
      }
    }
    setStatus('disconnected')
  }

  return {
    connect,
    disconnect,
    getState: () => currentState,
    getFrame: (nowOrOptions) =>
      getPlaybackFrame(hasLiveSnapshot ? currentState : null, nowOrOptions),
    getStatus: () => status,
    subscribe: (listener, subscribeOptions) => {
      stateListeners.add(listener)
      if (currentState && (hasLiveSnapshot || subscribeOptions?.replayStale)) {
        try {
          listener(currentState)
        } catch {
          // Isolate immediate replay errors so unsubscribe is still returned.
        }
      }
      return () => {
        stateListeners.delete(listener)
      }
    },
    onFrame: (listener, frameOptions) => {
      const loop = createInternalFrameLoop(
        () => (hasLiveSnapshot ? currentState : null),
        (stateListener) => {
          stateListeners.add(stateListener)
          return () => {
            stateListeners.delete(stateListener)
          }
        },
        listener,
        frameOptions
      )
      frameLoops.add(loop)
      return () => {
        frameLoops.delete(loop)
        loop.stop()
      }
    },
    onStatusChange: (listener) => {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    },
    onError: (listener) => {
      errorListeners.add(listener)
      return () => {
        errorListeners.delete(listener)
      }
    },
    play: (target, playOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'play' }> = {
        command: 'play',
        uri: resolveUriTarget(target)
      }
      if (playOptions?.contextUri !== undefined) {
        command.contextUri = resolveUriTarget(playOptions.contextUri)
      }
      if (playOptions?.positionMs !== undefined) {
        command.positionMs = playOptions.positionMs
      }
      if (playOptions?.deviceId !== undefined) {
        command.deviceId = playOptions.deviceId
      }
      return sendSpotilocalCommand(command, buildHttpOptions(playOptions))
    },
    resume: (resumeOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'resume' }> = { command: 'resume' }
      if (resumeOptions?.deviceId !== undefined) {
        command.deviceId = resumeOptions.deviceId
      }
      return sendSpotilocalCommand(command, buildHttpOptions(resumeOptions))
    },
    pause: (reqOptions) =>
      sendSpotilocalCommand({ command: 'pause' }, buildHttpOptions(reqOptions)),
    togglePlay: (toggleOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'toggle_play' }> = {
        command: 'toggle_play'
      }
      if (toggleOptions?.deviceId !== undefined) {
        command.deviceId = toggleOptions.deviceId
      }
      return sendSpotilocalCommand(command, buildHttpOptions(toggleOptions))
    },
    skipNext: (reqOptions) =>
      sendSpotilocalCommand({ command: 'skip_next' }, buildHttpOptions(reqOptions)),
    skipPrevious: (skipOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'skip_prev' }> = {
        command: 'skip_prev'
      }
      if (skipOptions?.allowSeeking !== undefined) {
        command.allowSeeking = skipOptions.allowSeeking
      }
      return sendSpotilocalCommand(command, buildHttpOptions(skipOptions))
    },
    skipTo: (uid, reqOptions) =>
      sendSpotilocalCommand({ command: 'skip_to', uid }, buildHttpOptions(reqOptions)),
    seek: (positionMs, reqOptions) =>
      sendSpotilocalCommand({ command: 'seek', positionMs }, buildHttpOptions(reqOptions)),
    setVolume: (volume, volumeOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'set_volume' }> = {
        command: 'set_volume',
        volume
      }
      if (volumeOptions?.deviceId !== undefined) {
        command.deviceId = volumeOptions.deviceId
      }
      return sendSpotilocalCommand(command, buildHttpOptions(volumeOptions))
    },
    setShuffle: (mode, reqOptions) => {
      const normalizedMode: SpotilocalShuffleMode =
        typeof mode === 'boolean' ? (mode ? 'on' : 'off') : mode
      return sendSpotilocalCommand(
        { command: 'set_shuffle', mode: normalizedMode },
        buildHttpOptions(reqOptions)
      )
    },
    setRepeat: (mode, reqOptions) =>
      sendSpotilocalCommand({ command: 'set_repeat', mode }, buildHttpOptions(reqOptions)),
    transfer: (deviceId, transferOptions) => {
      const command: Extract<SpotilocalCommand, { command: 'transfer' }> = {
        command: 'transfer',
        deviceId
      }
      if (transferOptions?.play !== undefined) {
        command.play = transferOptions.play
      }
      return sendSpotilocalCommand(command, buildHttpOptions(transferOptions))
    },
    queue: {
      add: ((target: SpotilocalUriTarget, addOptions?: SpotilocalQueueAddOptions) => {
        const uri = resolveUriTarget(target)
        const payload: Record<string, unknown> = { command: 'queue_add', uri }
        if (addOptions && typeof addOptions === 'object') {
          if ('beforeUid' in addOptions && addOptions.beforeUid !== undefined) {
            payload.beforeUid = addOptions.beforeUid
          }
          if ('afterUid' in addOptions && addOptions.afterUid !== undefined) {
            payload.afterUid = addOptions.afterUid
          }
          if ('position' in addOptions && addOptions.position !== undefined) {
            payload.position = addOptions.position
          }
          if (addOptions.waitForUid !== undefined) {
            payload.waitForUid = addOptions.waitForUid
          }
        }
        return sendSpotilocalCommand(
          payload as unknown as Extract<SpotilocalCommand, { command: 'queue_add' }>,
          buildHttpOptions(addOptions)
        )
      }) as SpotilocalQueueController['add'],
      move: (uid, moveOptions) => {
        const payload: Record<string, unknown> = { command: 'queue_move', uid }
        if (moveOptions && typeof moveOptions === 'object') {
          if ('beforeUid' in moveOptions && moveOptions.beforeUid !== undefined) {
            payload.beforeUid = moveOptions.beforeUid
          }
          if ('afterUid' in moveOptions && moveOptions.afterUid !== undefined) {
            payload.afterUid = moveOptions.afterUid
          }
          if ('position' in moveOptions && moveOptions.position !== undefined) {
            payload.position = moveOptions.position
          }
        }
        return sendSpotilocalCommand(
          payload as unknown as Extract<SpotilocalCommand, { command: 'queue_move' }>,
          buildHttpOptions(moveOptions)
        )
      },
      remove: (uid, reqOptions) =>
        sendSpotilocalCommand({ command: 'queue_remove', uid }, buildHttpOptions(reqOptions)),
      clear: (reqOptions) =>
        sendSpotilocalCommand({ command: 'queue_clear' }, buildHttpOptions(reqOptions))
    },
    search: (query, searchOptions) =>
      searchSpotilocal(query, {
        ...buildHttpOptions(searchOptions),
        limit: searchOptions?.limit,
        offset: searchOptions?.offset
      }),
    lookup: (target, lookupOptions) =>
      lookupSpotilocal(target, {
        ...buildHttpOptions(lookupOptions),
        meta: lookupOptions?.meta,
        waveformBins: lookupOptions?.waveformBins
      }),
    sendCommand: ((command: SpotilocalCommand, reqOptions?: SpotilocalRequestOptions) =>
      sendSpotilocalCommand(
        command,
        buildHttpOptions(reqOptions)
      )) as SpotilocalClient['sendCommand'],
    fetchHealth: (reqOptions) => fetchSpotilocalHealth(buildHttpOptions(reqOptions)),
    fetchState: (stateOptions) =>
      fetchSpotilocalState({
        ...defaultStateQueryOptions,
        ...stateOptions,
        ...buildHttpOptions(stateOptions)
      })
  }
}

export interface SpotilocalHttpOptions {
  /** Base HTTP URL (overrides `host` and `port`), e.g. `http://127.0.0.1:24872`. */
  baseUrl?: string
  host?: string
  port?: number
  fetch?: typeof globalThis.fetch
  signal?: AbortSignal
}

const resolveBaseUrl = (options: SpotilocalHttpOptions = {}): string => {
  if (options.baseUrl) {
    return normalizeHttpBaseUrl(options.baseUrl)
  }
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? SPOTILOCAL_DEFAULT_PORT
  return `http://${formatUrlHost(host)}:${port}`
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const parseJsonResponse = async (response: Response, endpoint: string): Promise<unknown> => {
  try {
    return await response.json()
  } catch (cause) {
    throw new SpotilocalClientError(
      'invalid_message',
      `Spotilocal ${endpoint} returned invalid JSON`,
      cause
    )
  }
}

const parseRetryAfterHeaderMs = (headerValue: string | null): number | undefined => {
  if (!headerValue) {
    return undefined
  }
  const trimmed = headerValue.trim()
  if (!trimmed) {
    return undefined
  }
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000)
  }
  const retryAtMs = Date.parse(trimmed)
  if (Number.isFinite(retryAtMs)) {
    return Math.max(0, Math.round(retryAtMs - Date.now()))
  }
  return undefined
}

const createHttpErrorFromResponse = async (
  response: Response,
  endpoint: string
): Promise<SpotilocalClientError> => {
  const defaultMessage = `Spotilocal ${endpoint} returned HTTP ${response.status}`
  const headerRetryAfterMs = parseRetryAfterHeaderMs(response.headers?.get?.('retry-after') ?? null)
  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    const details: SpotilocalClientErrorDetails | undefined =
      headerRetryAfterMs !== undefined ? { retryAfterMs: headerRetryAfterMs } : undefined
    return new SpotilocalClientError(
      'http_error',
      defaultMessage,
      undefined,
      response.status,
      details
    )
  }

  if (isRecord(parsed) && parsed.ok === false && isRecord(parsed.error)) {
    const apiCode =
      typeof parsed.error.code === 'string'
        ? (parsed.error.code as SpotilocalApiErrorCode)
        : undefined
    const message =
      typeof parsed.error.message === 'string' && parsed.error.message.trim()
        ? parsed.error.message.trim()
        : defaultMessage
    const retryAfterMs =
      typeof parsed.error.retryAfterMs === 'number' &&
      Number.isFinite(parsed.error.retryAfterMs) &&
      parsed.error.retryAfterMs >= 0
        ? parsed.error.retryAfterMs
        : headerRetryAfterMs
    const upstreamStatus =
      typeof parsed.error.upstreamStatus === 'number' &&
      Number.isFinite(parsed.error.upstreamStatus)
        ? parsed.error.upstreamStatus
        : undefined
    return new SpotilocalClientError('http_error', message, undefined, response.status, {
      apiCode,
      retryAfterMs,
      upstreamStatus
    })
  }

  const details: SpotilocalClientErrorDetails | undefined =
    headerRetryAfterMs !== undefined ? { retryAfterMs: headerRetryAfterMs } : undefined
  return new SpotilocalClientError(
    'http_error',
    defaultMessage,
    undefined,
    response.status,
    details
  )
}

export const fetchSpotilocalHealth = async (
  options: SpotilocalHttpOptions = {}
): Promise<SpotilocalHealthResponse> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const response = await fetchImpl(`${resolveBaseUrl(options)}/health`, {
    signal: options.signal
  })
  if (!response.ok) {
    throw await createHttpErrorFromResponse(response, '/health')
  }
  const json = await parseJsonResponse(response, '/health')
  if (
    !isRecord(json) ||
    json.ok !== true ||
    typeof json.version !== 'string' ||
    typeof json.schemaVersion !== 'number' ||
    (json.serverTime !== undefined &&
      (typeof json.serverTime !== 'number' || !Number.isFinite(json.serverTime))) ||
    typeof json.isPlaying !== 'boolean' ||
    (json.isLoggedIn !== null && typeof json.isLoggedIn !== 'boolean') ||
    !isRecord(json.capabilities) ||
    typeof json.capabilities.extraMetadata !== 'boolean' ||
    typeof json.capabilities.passiveLyrics !== 'boolean' ||
    (json.capabilities.playbackControl !== undefined &&
      typeof json.capabilities.playbackControl !== 'boolean') ||
    (json.capabilities.search !== undefined && typeof json.capabilities.search !== 'boolean') ||
    (json.capabilities.lookup !== undefined && typeof json.capabilities.lookup !== 'boolean')
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /health returned an invalid health payload'
    )
  }
  return {
    ok: true,
    version: json.version,
    schemaVersion: json.schemaVersion as typeof SPOTILOCAL_SCHEMA_VERSION,
    ...(typeof json.serverTime === 'number' ? { serverTime: json.serverTime } : {}),
    isLoggedIn: json.isLoggedIn,
    isPlaying: json.isPlaying,
    capabilities: {
      extraMetadata: json.capabilities.extraMetadata,
      passiveLyrics: json.capabilities.passiveLyrics,
      playbackControl: json.capabilities.playbackControl === true,
      search: json.capabilities.search === true,
      lookup: json.capabilities.lookup === true
    }
  }
}

export interface SpotilocalFetchStateOptions
  extends SpotilocalHttpOptions, SpotilocalStateQueryOptions {}

export const fetchSpotilocalState = async (
  options: SpotilocalFetchStateOptions = {}
): Promise<SpotilocalState> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const url = appendStateQueryParams(`${resolveBaseUrl(options)}/api/state`, options)
  const response = await fetchImpl(url, {
    signal: options.signal
  })
  if (!response.ok) {
    throw await createHttpErrorFromResponse(response, '/api/state')
  }
  const json = await parseJsonResponse(response, '/api/state')
  if (!isRecord(json)) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/state returned a non-object payload'
    )
  }
  if (json.schemaVersion !== SPOTILOCAL_SCHEMA_VERSION) {
    throw new SpotilocalClientError(
      'incompatible_version',
      `Spotilocal returned incompatible schemaVersion (expected ${SPOTILOCAL_SCHEMA_VERSION})`
    )
  }
  if (
    typeof json.isPlaying !== 'boolean' ||
    !Array.isArray(json.queue) ||
    !Array.isArray(json.previous) ||
    ('devices' in json && json.devices !== undefined && !Array.isArray(json.devices))
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/state returned an incomplete state payload'
    )
  }
  const decoded =
    'meta' in json && json.meta !== undefined
      ? { ...json, meta: decodeSpotilocalMeta(json.meta) }
      : json
  return decoded as unknown as SpotilocalState
}

export function sendSpotilocalCommand(
  command: Extract<SpotilocalCommand, { command: 'queue_add' }> & { waitForUid: false },
  options?: SpotilocalHttpOptions
): Promise<void>
export function sendSpotilocalCommand(
  command: Extract<SpotilocalCommand, { command: 'queue_add' }> & { waitForUid?: true },
  options?: SpotilocalHttpOptions
): Promise<SpotilocalQueueAddResult>
export function sendSpotilocalCommand(
  command: Exclude<SpotilocalCommand, { command: 'queue_add' }>,
  options?: SpotilocalHttpOptions
): Promise<void>
export function sendSpotilocalCommand(
  command: SpotilocalCommand,
  options?: SpotilocalHttpOptions
): Promise<SpotilocalQueueAddResult | void>
export async function sendSpotilocalCommand(
  command: SpotilocalCommand,
  options: SpotilocalHttpOptions = {}
): Promise<SpotilocalQueueAddResult | void> {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const response = await fetchImpl(`${resolveBaseUrl(options)}/api/command`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
    signal: options.signal
  })
  if (!response.ok) {
    throw await createHttpErrorFromResponse(response, '/api/command')
  }
  const json = await parseJsonResponse(response, '/api/command')
  if (!isRecord(json) || json.ok !== true) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/command returned an invalid command response'
    )
  }
  if (command.command === 'queue_add' && command.waitForUid !== false) {
    const uid = typeof json.uid === 'string' && json.uid.length > 0 ? json.uid : null
    return { uid }
  }
}

export interface SpotilocalFetchSearchOptions
  extends SpotilocalHttpOptions, SpotilocalSearchOptions {}

export const searchSpotilocal = async (
  query: string,
  options: SpotilocalFetchSearchOptions = {}
): Promise<SpotilocalSearchResponse> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const params = new URLSearchParams()
  params.set('q', query)
  if (options.limit !== undefined) {
    params.set('limit', String(options.limit))
  }
  if (options.offset !== undefined) {
    params.set('offset', String(options.offset))
  }
  const response = await fetchImpl(`${resolveBaseUrl(options)}/api/search?${params.toString()}`, {
    signal: options.signal
  })
  if (!response.ok) {
    throw await createHttpErrorFromResponse(response, '/api/search')
  }
  const json = await parseJsonResponse(response, '/api/search')
  if (
    !isRecord(json) ||
    typeof json.query !== 'string' ||
    typeof json.offset !== 'number' ||
    typeof json.limit !== 'number' ||
    typeof json.total !== 'number' ||
    typeof json.hasMore !== 'boolean' ||
    !Array.isArray(json.items)
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/search returned an invalid search payload'
    )
  }
  return json as unknown as SpotilocalSearchResponse
}

export interface SpotilocalFetchLookupOptions
  extends SpotilocalHttpOptions, SpotilocalLookupOptions {}

/**
 * Look up a single Spotify track by its `spotify:track:...` URI (or `{ uri }` object) via
 * `GET /api/lookup`, auto-decoding any Base64 `waveform`, `beats`, and `vocals` timelines.
 * Convert `open.spotify.com` share links with `toSpotifyUri()` first.
 */
export const lookupSpotilocal = async (
  target: SpotilocalUriTarget,
  options: SpotilocalFetchLookupOptions = {}
): Promise<SpotilocalLookupResponse> => {
  const fetchImpl = options.fetch ?? globalThis.fetch
  const params = new URLSearchParams()
  params.set('uri', resolveUriTarget(target))
  const serializedMeta = serializeLookupMetaQuery(options.meta)
  if (serializedMeta) {
    params.set('meta', serializedMeta)
  }
  if (
    typeof options.waveformBins === 'number' &&
    Number.isFinite(options.waveformBins) &&
    options.waveformBins >= 1
  ) {
    params.set('waveformBins', String(Math.min(4096, Math.floor(options.waveformBins))))
  }
  const response = await fetchImpl(`${resolveBaseUrl(options)}/api/lookup?${params.toString()}`, {
    signal: options.signal
  })
  if (!response.ok) {
    throw await createHttpErrorFromResponse(response, '/api/lookup')
  }
  const json = await parseJsonResponse(response, '/api/lookup')
  if (
    !isRecord(json) ||
    !isRecord(json.item) ||
    json.item.type !== 'track' ||
    typeof json.item.uri !== 'string'
  ) {
    throw new SpotilocalClientError(
      'invalid_message',
      'Spotilocal /api/lookup returned an invalid lookup payload'
    )
  }
  const decoded =
    'meta' in json && json.meta !== undefined
      ? { ...json, meta: decodeSpotilocalMeta(json.meta) }
      : json
  return decoded as unknown as SpotilocalLookupResponse
}
