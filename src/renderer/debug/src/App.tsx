import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  createSpotilocalClient,
  getAlbumMeta,
  getArtistMeta,
  getArtworkUrl,
  getDisplaySubtitle,
  getPositionMs,
  getTrackMeta,
  SPOTILOCAL_DEFAULT_PORT,
  SpotilocalClientError,
  toSpotifyUri,
  type SpotilocalClient,
  type SpotilocalCommand,
  type SpotilocalConnectionStatus,
  type SpotilocalHealthResponse,
  type SpotilocalLookupMetaField,
  type SpotilocalLookupResponse,
  type SpotilocalMetaField,
  type SpotilocalRepeatMode,
  type SpotilocalSearchResponse,
  type SpotilocalShuffleMode,
  type SpotilocalState
} from '@spotilocal/client'

const ALL_META_FIELDS: ReadonlyArray<SpotilocalMetaField> = [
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

const ALL_LOOKUP_META_FIELDS: ReadonlyArray<SpotilocalLookupMetaField> = [
  'artist',
  'catalog',
  'album',
  'audio',
  'stats',
  'genres',
  'colors',
  'widescreen',
  'canvas',
  'waveform',
  'beats',
  'vocals',
  'lyrics'
]

const HEALTH_POLL_INTERVAL_MS = 3_000

type LogEntry = {
  id: number
  ts: string
  ok: boolean
  label: string
  detail: string
}

type ToolTab = 'log' | 'state' | 'raw' | 'ws'

const resolveInitialPort = (): number => {
  if (typeof window === 'undefined') {
    return SPOTILOCAL_DEFAULT_PORT
  }
  const params = new URLSearchParams(window.location.search)
  const raw = params.get('__wsport') ?? params.get('port')
  if (raw && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10)
    if (parsed >= 1 && parsed <= 65535) {
      return parsed
    }
  }
  if (
    (window.location.protocol === 'http:' || window.location.protocol === 'https:') &&
    /^\d+$/.test(window.location.port)
  ) {
    const locPort = Number.parseInt(window.location.port, 10)
    if (locPort >= 1 && locPort <= 65535) {
      return locPort
    }
  }
  return SPOTILOCAL_DEFAULT_PORT
}

const formatMs = (ms: number | null | undefined): string => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    return '0:00'
  }
  const totalSec = Math.floor(ms / 1000)
  const min = Math.floor(totalSec / 60)
  const sec = totalSec % 60
  return `${min}:${String(sec).padStart(2, '0')}`
}

const summarizeLargeValue = (key: string, value: unknown): unknown => {
  if (Array.isArray(value) && value.length > 24) {
    if (
      key === 'peaks' ||
      key === 'lows' ||
      key === 'mids' ||
      key === 'highs' ||
      key === 'bars' ||
      key === 'beats' ||
      key === 'segments' ||
      key === 'lines'
    ) {
      return `[Array(${value.length})]`
    }
  }
  if (ArrayBuffer.isView(value)) {
    const typed = value as unknown as { length?: number; byteLength: number }
    return `[${value.constructor.name}(${typed.length ?? typed.byteLength})]`
  }
  return value
}

const formatJsonSummary = (value: unknown): string => {
  try {
    return JSON.stringify(value, summarizeLargeValue, 2)
  } catch {
    return String(value)
  }
}

const describeError = (error: unknown): string => {
  if (error instanceof SpotilocalClientError) {
    const parts: string[] = []
    if (error.status !== undefined) parts.push(`${error.status}`)
    parts.push(error.apiCode ?? error.code)
    if (error.retryAfterMs !== undefined) parts.push(`retry ${error.retryAfterMs}ms`)
    if (error.upstreamStatus !== undefined) parts.push(`upstream ${error.upstreamStatus}`)
    return `${parts.join(' · ')} — ${error.message}`
  }
  return error instanceof Error ? error.message : String(error)
}

export interface DebugAppProps {
  initialState?: SpotilocalState | null
  initialHealth?: SpotilocalHealthResponse | null
  initialSelectedDeviceId?: string
  initialIncludeDevices?: boolean
}

export const deriveDebugControlState = (
  state: SpotilocalState | null,
  health: SpotilocalHealthResponse | null,
  selectedDeviceId: string,
  includeDevices = true
) => {
  const isServerUp = health !== null
  const isLoggedIn = health?.isLoggedIn === true
  const hasPlaybackCap = health?.capabilities.playbackControl === true
  const hasSearchCap = health?.capabilities.search === true
  const hasLookupCap =
    health?.capabilities.lookup === true ||
    health?.capabilities.search === true ||
    health?.capabilities.extraMetadata === true
  const hasExtraMetaCap = health?.capabilities.extraMetadata === true
  const hasActiveDevice = Boolean(state?.device)
  const devices = includeDevices ? (state?.devices ?? []) : []

  const canControlDevices = isLoggedIn && hasPlaybackCap
  const effectiveTargetDevice =
    canControlDevices && selectedDeviceId
      ? (devices.find((d) => d.id === selectedDeviceId && !d.isRestricted) ?? null)
      : null
  const effectiveTargetDeviceId = effectiveTargetDevice?.id
  const targetOpts = effectiveTargetDeviceId ? { deviceId: effectiveTargetDeviceId } : undefined

  const canControl = canControlDevices && hasActiveDevice
  const canTargetPlay = canControlDevices && (hasActiveDevice || Boolean(effectiveTargetDevice))
  const isTargetPlaying = effectiveTargetDevice
    ? effectiveTargetDevice.isActive && Boolean(state?.isPlaying)
    : hasActiveDevice && Boolean(state?.isPlaying)
  const volumeTargetDevice = effectiveTargetDevice ?? state?.device ?? null
  const canControlVolume = canTargetPlay && volumeTargetDevice?.supportsVolume !== false
  const canRawCommand = canControlDevices
  const canSearch = isLoggedIn && hasSearchCap
  const canLookup = isLoggedIn && hasLookupCap

  const deviceLockReason = !isServerUp
    ? 'Server offline'
    : !isLoggedIn
      ? 'Not logged in to Spotify'
      : !hasPlaybackCap
        ? 'Enable "Allow playback control" in Preferences'
        : null

  const controlLockReason =
    deviceLockReason ?? (!hasActiveDevice ? 'No active Spotify Connect device' : null)

  const targetPlayLockReason =
    deviceLockReason ?? (!canTargetPlay ? 'No active device — pick a device below' : null)

  const searchLockReason = !isServerUp
    ? 'Server offline'
    : !isLoggedIn
      ? 'Not logged in to Spotify'
      : !hasSearchCap
        ? 'Enable "Allow catalog search" in Preferences'
        : null

  const lookupLockReason = !isServerUp
    ? 'Server offline'
    : !isLoggedIn
      ? 'Not logged in to Spotify'
      : !hasLookupCap
        ? 'Enable "Allow catalog search" or "Allow fetching extra metadata" in Preferences'
        : null

  return {
    isServerUp,
    isLoggedIn,
    hasPlaybackCap,
    hasSearchCap,
    hasLookupCap,
    hasExtraMetaCap,
    hasActiveDevice,
    devices,
    canControlDevices,
    effectiveTargetDevice,
    effectiveTargetDeviceId,
    targetOpts,
    canControl,
    canTargetPlay,
    isTargetPlaying,
    volumeTargetDevice,
    canControlVolume,
    canRawCommand,
    canSearch,
    canLookup,
    deviceLockReason,
    controlLockReason,
    targetPlayLockReason,
    searchLockReason,
    lookupLockReason
  }
}

export default function App({
  initialState = null,
  initialHealth = null,
  initialSelectedDeviceId = '',
  initialIncludeDevices = true
}: DebugAppProps = {}) {
  const [port] = useState<number>(resolveInitialPort)
  const [wsStatus, setWsStatus] = useState<SpotilocalConnectionStatus>('disconnected')
  const [state, setState] = useState<SpotilocalState | null>(initialState)
  const [httpStateSnapshot, setHttpStateSnapshot] = useState<SpotilocalState | null>(null)
  const [health, setHealth] = useState<SpotilocalHealthResponse | null>(initialHealth)
  const [liveNow, setLiveNow] = useState<number>(() => Date.now())

  // WS subscription options (tucked in WS tab)
  const [queueLimit, setQueueLimit] = useState<number>(20)
  const [previousLimit, setPreviousLimit] = useState<number>(5)
  const [includeTransitions, setIncludeTransitions] = useState<boolean>(true)
  const [includeCurves, setIncludeCurves] = useState<boolean>(false)
  const [includeDevices, setIncludeDevices] = useState<boolean>(initialIncludeDevices)
  const [selectedMeta, setSelectedMeta] = useState<SpotilocalMetaField[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(initialSelectedDeviceId)

  // Playback inputs
  const [playUri, setPlayUri] = useState<string>('')
  const [playContextUri, setPlayContextUri] = useState<string>('')
  const [playPositionMs, setPlayPositionMs] = useState<string>('')
  const [allowSeeking, setAllowSeeking] = useState<boolean>(true)
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null)
  const [seekDraft, setSeekDraft] = useState<number | null>(null)

  // Queue inputs
  const [queueAddUri, setQueueAddUri] = useState<string>('')
  const [queueAddMode, setQueueAddMode] = useState<'end' | 'front' | 'beforeUid' | 'afterUid'>(
    'end'
  )
  const [queueAnchorUid, setQueueAnchorUid] = useState<string>('')
  const [queueWaitForUid, setQueueWaitForUid] = useState<boolean>(true)

  // Search inputs
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [searchLimit, setSearchLimit] = useState<number>(8)
  const [searchOffset, setSearchOffset] = useState<number>(0)
  const [searchResult, setSearchResult] = useState<SpotilocalSearchResponse | null>(null)

  // Track lookup inputs
  const [lookupInput, setLookupInput] = useState<string>('')
  const [lookupMeta, setLookupMeta] = useState<SpotilocalLookupMetaField[]>(['artist', 'catalog'])
  const [lookupResult, setLookupResult] = useState<SpotilocalLookupResponse | null>(null)

  // Bottom drawer state
  const [toolTab, setToolTab] = useState<ToolTab>('log')
  const [inspectorView, setInspectorView] = useState<'ws' | 'meta' | 'http'>('ws')
  const [rawCommandJson, setRawCommandJson] = useState<string>('{\n  "command": "resume"\n}')
  const [logs, setLogs] = useState<LogEntry[]>([])
  const logSeqRef = useRef(0)

  const pushLog = useCallback((ok: boolean, label: string, detail: string) => {
    const id = ++logSeqRef.current
    const ts = new Date().toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    setLogs((prev) => [{ id, ts, ok, label, detail }, ...prev].slice(0, 50))
  }, [])

  const clientRef = useRef<SpotilocalClient | null>(null)

  const metaOption = useMemo(
    () => (selectedMeta.length > 0 ? selectedMeta : undefined),
    [selectedMeta]
  )

  useEffect(() => {
    const client = createSpotilocalClient({
      host: '127.0.0.1',
      port,
      queue: queueLimit > 0 ? queueLimit : false,
      previous: previousLimit > 0 ? previousLimit : false,
      transitions: includeTransitions,
      curves: includeCurves,
      devices: includeDevices,
      meta: metaOption,
      onState: (next) => setState(next),
      onStatusChange: (next) => setWsStatus(next),
      onError: (err) => pushLog(false, 'ws', describeError(err))
    })
    clientRef.current = client
    client.connect()

    const cleanup = () => {
      client.disconnect()
      if (clientRef.current === client) {
        clientRef.current = null
      }
    }

    if (import.meta.hot) {
      import.meta.hot.dispose(cleanup)
    }

    return cleanup
  }, [
    port,
    queueLimit,
    previousLimit,
    includeTransitions,
    includeCurves,
    includeDevices,
    metaOption,
    pushLog
  ])

  // Smooth live progress tick while playing
  useEffect(() => {
    if (!state?.isPlaying || seekDraft !== null) {
      return
    }
    setLiveNow(Date.now())
    const timer = window.setInterval(() => {
      setLiveNow(Date.now())
    }, 250)
    return () => window.clearInterval(timer)
  }, [state?.isPlaying, state?.lastUpdatedAt, seekDraft])

  const fetchHealthSilent = useCallback(async () => {
    const client = clientRef.current
    if (!client) return
    try {
      const next = await client.fetchHealth()
      setHealth(next)
    } catch {
      setHealth(null)
    }
  }, [])

  // Keep capabilities live as Preferences toggles change
  useEffect(() => {
    void fetchHealthSilent()
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchHealthSilent()
      }
    }, HEALTH_POLL_INTERVAL_MS)
    const onFocus = () => void fetchHealthSilent()
    window.addEventListener('focus', onFocus)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [port, wsStatus, fetchHealthSilent])

  const runAction = useCallback(
    async <T,>(label: string, fn: (client: SpotilocalClient) => Promise<T>): Promise<T | null> => {
      const client = clientRef.current
      if (!client) {
        pushLog(false, label, 'Client not initialized')
        return null
      }
      const started = performance.now()
      try {
        const result = await fn(client)
        const elapsed = Math.round(performance.now() - started)
        const uidSuffix =
          result && typeof result === 'object' && 'uid' in result
            ? ` · uid=${String((result as { uid: string | null }).uid)}`
            : ''
        pushLog(true, label, `OK${uidSuffix} · ${elapsed}ms`)
        return result
      } catch (error) {
        const elapsed = Math.round(performance.now() - started)
        pushLog(false, label, `${describeError(error)} (${elapsed}ms)`)
        if (error instanceof SpotilocalClientError && error.apiCode === 'feature_disabled') {
          void fetchHealthSilent()
        }
        return null
      }
    },
    [pushLog, fetchHealthSilent]
  )

  const refreshHealth = useCallback(async () => {
    const res = await runAction('GET /health', (client) => client.fetchHealth())
    setHealth(res)
  }, [runAction])

  const runSearch = useCallback(
    async (nextOffset: number) => {
      const q = searchQuery.trim()
      if (!q) return
      const res = await runAction(`search "${q}"`, (client) =>
        client.search(q, { limit: searchLimit, offset: nextOffset })
      )
      if (res) {
        setSearchOffset(nextOffset)
        setSearchResult(res)
      }
    },
    [searchQuery, searchLimit, runAction]
  )

  const toggleMetaField = (field: SpotilocalMetaField) => {
    setSelectedMeta((prev) =>
      prev.includes(field) ? prev.filter((item) => item !== field) : [...prev, field]
    )
  }

  const toggleLookupMetaField = (field: SpotilocalLookupMetaField) => {
    setLookupMeta((prev) =>
      prev.includes(field) ? prev.filter((item) => item !== field) : [...prev, field]
    )
  }

  // Derived capability gates
  const {
    hasPlaybackCap,
    hasSearchCap,
    hasExtraMetaCap,
    hasActiveDevice,
    devices,
    canControlDevices,
    effectiveTargetDevice,
    effectiveTargetDeviceId,
    targetOpts,
    canControl,
    canTargetPlay,
    isTargetPlaying,
    volumeTargetDevice,
    canControlVolume,
    canRawCommand,
    canSearch,
    canLookup,
    deviceLockReason,
    controlLockReason,
    targetPlayLockReason,
    searchLockReason,
    lookupLockReason
  } = deriveDebugControlState(state, health, selectedDeviceId, includeDevices)

  const runLookup = useCallback(
    async (rawInput: string) => {
      const normalized = toSpotifyUri(rawInput) ?? rawInput.trim()
      if (!normalized) return
      const meta = hasExtraMetaCap && lookupMeta.length > 0 ? lookupMeta : undefined
      const res = await runAction(`lookup(${normalized})`, (client) =>
        client.lookup(normalized, meta ? { meta } : undefined)
      )
      if (res) {
        setLookupResult(res)
      }
    },
    [hasExtraMetaCap, lookupMeta, runAction]
  )

  const activeRestrictionNames = useMemo(() => {
    const r = state?.restrictions
    if (!r) return []
    const names: string[] = []
    if (r.disallowSeeking) names.push('seek')
    if (r.disallowTogglingShuffle) names.push('shuffle')
    if (r.disallowSmartShuffle) names.push('smartShuffle')
    if (r.disallowTogglingRepeatContext) names.push('repeatContext')
    if (r.disallowTogglingRepeatTrack) names.push('repeatTrack')
    if (r.disallowAddToQueue) names.push('addToQueue')
    if (r.disallowSetQueue) names.push('setQueue')
    return names
  }, [state?.restrictions])

  // Clear stale target selection when the device goes offline, becomes restricted, or devices are disabled
  useEffect(() => {
    if (selectedDeviceId && !effectiveTargetDevice) {
      setSelectedDeviceId('')
      setVolumeDraft(null)
    }
  }, [selectedDeviceId, effectiveTargetDevice])

  const targetLogSuffix = effectiveTargetDevice ? ` · ${effectiveTargetDevice.name}` : ''

  const currentVolume = volumeDraft ?? volumeTargetDevice?.volume ?? 0
  const currentDurationMs = state?.durationMs ?? 0
  const livePositionMs = state ? getPositionMs(state, liveNow) : 0
  const displaySeekPos = seekDraft ?? livePositionMs
  const currentArtwork = state?.current ? getArtworkUrl(state.current, 'small') : null

  const commitSeek = () => {
    if (seekDraft === null) return
    const target = Math.round(seekDraft)
    setSeekDraft(null)
    void runAction(`seek(${formatMs(target)})`, (c) => c.seek(target))
  }

  const commitVolume = () => {
    if (volumeDraft === null) return
    const target = volumeDraft
    setVolumeDraft(null)
    void runAction(`setVolume(${Math.round(target * 100)}%${targetLogSuffix})`, (c) =>
      c.setVolume(target, targetOpts)
    )
  }

  const showAnchorControls = queueAddMode === 'beforeUid' || queueAddMode === 'afterUid'

  return (
    <div className="debug-app">
      <header className="topbar">
        <div className="topbar-left">
          <h1>Spotilocal API Playground</h1>
          <span className="status-pill" title={`WebSocket: ${wsStatus}`}>
            <span className={`dot ${wsStatus === 'connected' ? 'on' : 'warn'}`} />
            {wsStatus}
          </span>
          <span className="port-badge" title="Configured in Spotilocal Preferences">
            127.0.0.1:<span className="port-value">{port}</span>
          </span>
        </div>

        <div className="topbar-right">
          <span
            className="cap-pill"
            title={
              hasPlaybackCap
                ? 'Playback control enabled'
                : 'Playback control disabled in Preferences'
            }
          >
            <span className={`dot ${hasPlaybackCap ? 'on' : 'off'}`} />
            Control
          </span>
          <span
            className="cap-pill"
            title={
              hasSearchCap ? 'Catalog search enabled' : 'Catalog search disabled in Preferences'
            }
          >
            <span className={`dot ${hasSearchCap ? 'on' : 'off'}`} />
            Search
          </span>
          <span
            className="cap-pill"
            title={
              health?.capabilities.extraMetadata
                ? 'Extra metadata enabled'
                : 'Extra metadata disabled'
            }
          >
            <span className={`dot ${health?.capabilities.extraMetadata ? 'on' : 'off'}`} />
            Meta
          </span>
          <button type="button" className="ghost" onClick={() => void refreshHealth()}>
            Refresh
          </button>
        </div>
      </header>

      <main className="columns">
        {/* Left Column: Player & Search */}
        <div className="column">
          <section className="card">
            <div className="card-header">
              <h2>Playback</h2>
              {effectiveTargetDevice && !hasActiveDevice ? (
                <span className="subtle">Target: {effectiveTargetDevice.name}</span>
              ) : controlLockReason ? (
                <span className="lock-note">{controlLockReason}</span>
              ) : (
                <span className="subtle">{state?.device?.name}</span>
              )}
            </div>

            <div className="now-playing">
              {currentArtwork ? (
                <img className="artwork" src={currentArtwork} alt="" />
              ) : (
                <div className="artwork placeholder" />
              )}
              <div className="track-info">
                <div className="track-title">
                  {state?.current?.name ?? (state ? 'Nothing playing' : 'Waiting for state…')}
                </div>
                <div className="track-sub">
                  {state?.current ? getDisplaySubtitle(state.current) : '—'}
                </div>
              </div>
            </div>

            <div className="slider-row">
              <span className="time">{formatMs(displaySeekPos)}</span>
              <input
                aria-label="Seek position"
                type="range"
                min={0}
                max={Math.max(1000, currentDurationMs)}
                step={500}
                disabled={!canControl || currentDurationMs <= 0}
                title={controlLockReason ?? undefined}
                value={Math.min(displaySeekPos, Math.max(1000, currentDurationMs))}
                onChange={(e) => setSeekDraft(Number(e.target.value))}
                onPointerUp={commitSeek}
                onKeyUp={commitSeek}
              />
              <span className="time right">{formatMs(currentDurationMs)}</span>
            </div>

            <div className="transport-row">
              <div className="btn-group">
                <button
                  type="button"
                  disabled={!canControl}
                  title={controlLockReason ?? 'Skip previous'}
                  onClick={() =>
                    void runAction('skipPrevious', (c) => c.skipPrevious({ allowSeeking }))
                  }
                >
                  Prev
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!canTargetPlay}
                  title={
                    targetPlayLockReason ??
                    (effectiveTargetDevice
                      ? effectiveTargetDevice.isActive
                        ? `Toggle play/pause on ${effectiveTargetDevice.name}`
                        : hasActiveDevice
                          ? `Transfer and play on ${effectiveTargetDevice.name}`
                          : `Wake and play on ${effectiveTargetDevice.name}`
                      : 'Toggle play/pause')
                  }
                  onClick={() =>
                    void runAction(`togglePlay${targetLogSuffix}`, (c) => c.togglePlay(targetOpts))
                  }
                >
                  {isTargetPlaying ? 'Pause' : 'Play'}
                </button>
                <button
                  type="button"
                  disabled={!canControl}
                  title={controlLockReason ?? 'Skip next'}
                  onClick={() => void runAction('skipNext', (c) => c.skipNext())}
                >
                  Next
                </button>
              </div>

              <div className="btn-group">
                <button
                  type="button"
                  className="ghost"
                  disabled={!canTargetPlay}
                  title={
                    targetPlayLockReason ??
                    (effectiveTargetDevice
                      ? `Resume on ${effectiveTargetDevice.name}`
                      : 'Send explicit resume command')
                  }
                  onClick={() =>
                    void runAction(`resume${targetLogSuffix}`, (c) => c.resume(targetOpts))
                  }
                >
                  Resume
                </button>
                <button
                  type="button"
                  className="ghost"
                  disabled={!canControl}
                  title={controlLockReason ?? 'Send explicit pause command'}
                  onClick={() => void runAction('pause', (c) => c.pause())}
                >
                  Pause
                </button>
              </div>
            </div>

            <div className="controls-footer">
              <div className="volume-row">
                <span className="field-label">Vol</span>
                <input
                  aria-label="Volume"
                  type="range"
                  min={0}
                  max={1}
                  step={0.01}
                  disabled={!canControlVolume}
                  title={
                    !canTargetPlay
                      ? (targetPlayLockReason ?? undefined)
                      : volumeTargetDevice?.supportsVolume === false
                        ? 'Target device does not support remote volume'
                        : effectiveTargetDevice
                          ? `Adjust volume on ${effectiveTargetDevice.name}`
                          : undefined
                  }
                  value={currentVolume}
                  onChange={(e) => setVolumeDraft(Number(e.target.value))}
                  onPointerUp={commitVolume}
                  onKeyUp={commitVolume}
                />
                <span className="time right">{Math.round(currentVolume * 100)}%</span>
              </div>

              <div className="modes-row">
                <div className="segmented" role="group" aria-label="Shuffle mode">
                  <span className="field-label">Shuffle</span>
                  {(['off', 'on', 'smart'] as SpotilocalShuffleMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={state?.shuffleMode === mode ? 'active' : ''}
                      disabled={!canControl}
                      title={controlLockReason ?? undefined}
                      onClick={() =>
                        void runAction(`setShuffle(${mode})`, (c) => c.setShuffle(mode))
                      }
                    >
                      {mode}
                    </button>
                  ))}
                </div>

                <div className="segmented" role="group" aria-label="Repeat mode">
                  <span className="field-label">Repeat</span>
                  {(['off', 'context', 'track'] as SpotilocalRepeatMode[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      className={state?.repeatMode === mode ? 'active' : ''}
                      disabled={!canControl}
                      title={controlLockReason ?? undefined}
                      onClick={() => void runAction(`setRepeat(${mode})`, (c) => c.setRepeat(mode))}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="devices-section">
              <div className="devices-header">
                <span className="field-label">
                  Devices{includeDevices ? ` (${devices.length})` : ''}
                </span>
                {!includeDevices ? (
                  <span className="subtle">Opted out in WS Options</span>
                ) : deviceLockReason ? (
                  <span className="lock-note">{deviceLockReason}</span>
                ) : (
                  <select
                    aria-label="Target device for Play, Resume, Toggle Play, and Volume"
                    className="device-target-select"
                    disabled={!canControlDevices || devices.length === 0}
                    value={effectiveTargetDeviceId ?? ''}
                    onChange={(e) => {
                      setSelectedDeviceId(e.target.value)
                      setVolumeDraft(null)
                    }}
                  >
                    <option value="">Target: Active device</option>
                    {devices.map((d) => (
                      <option key={d.id} value={d.id} disabled={d.isRestricted}>
                        Target: {d.name}
                        {d.isActive ? ' (active)' : d.isRestricted ? ' (restricted)' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              {includeDevices && canControlDevices ? (
                devices.length > 0 ? (
                  <div className="device-list">
                    {devices.map((d) => {
                      const disabled = !canControlDevices || d.isRestricted
                      return (
                        <div key={d.id} className={`device-row${d.isActive ? ' active' : ''}`}>
                          <span className={`dot ${d.isActive ? 'on' : 'off'}`} />
                          <div className="row-info">
                            <div className="row-title">
                              <span className="device-name">{d.name}</span>
                              <span className="tag">{d.type}</span>
                              {d.isActive ? <span className="tag accent">active</span> : null}
                              {d.isRestricted ? <span className="tag">restricted</span> : null}
                            </div>
                            <div className="row-sub" title={d.id}>
                              {d.supportsVolume && d.volume !== null
                                ? `Vol ${Math.round(d.volume * 100)}%`
                                : 'Fixed vol'}
                              {' · '}
                              {d.id.length > 8 ? `${d.id.slice(0, 8)}…` : d.id}
                            </div>
                          </div>
                          {!d.isActive ? (
                            <div className="row-actions">
                              <button
                                type="button"
                                className="ghost"
                                disabled={disabled}
                                title={
                                  d.isRestricted
                                    ? 'Device is restricted from remote control'
                                    : 'Transfer playback (preserve play/pause state)'
                                }
                                onClick={() =>
                                  void runAction(`transfer("${d.name}")`, (c) => c.transfer(d.id))
                                }
                              >
                                Switch
                              </button>
                              <button
                                type="button"
                                className="ghost"
                                disabled={disabled}
                                title={
                                  d.isRestricted
                                    ? 'Device is restricted from remote control'
                                    : 'Transfer playback and start playing'
                                }
                                onClick={() =>
                                  void runAction(`transfer("${d.name}", play)`, (c) =>
                                    c.transfer(d.id, { play: true })
                                  )
                                }
                              >
                                Play
                              </button>
                              <button
                                type="button"
                                className="ghost"
                                disabled={disabled}
                                title={
                                  d.isRestricted
                                    ? 'Device is restricted from remote control'
                                    : 'Transfer playback paused'
                                }
                                onClick={() =>
                                  void runAction(`transfer("${d.name}", pause)`, (c) =>
                                    c.transfer(d.id, { play: false })
                                  )
                                }
                              >
                                Pause
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  <div className="empty compact">No online Connect devices.</div>
                )
              ) : null}
            </div>

            <details className="disclosure">
              <summary>Play URI &amp; Options</summary>
              <div className="disclosure-body">
                <div className="inline-form">
                  <input
                    className="grow"
                    type="text"
                    placeholder="Spotify URI or open.spotify.com link"
                    disabled={!canTargetPlay}
                    value={playUri}
                    onChange={(e) => setPlayUri(e.target.value)}
                  />
                  <button
                    type="button"
                    className="primary"
                    disabled={!canTargetPlay || !playUri.trim()}
                    title={targetPlayLockReason ?? undefined}
                    onClick={() => {
                      const targetUri = toSpotifyUri(playUri) ?? playUri.trim()
                      const opts: {
                        contextUri?: string
                        positionMs?: number
                        deviceId?: string
                      } = {}
                      if (playContextUri.trim()) {
                        opts.contextUri = toSpotifyUri(playContextUri) ?? playContextUri.trim()
                      }
                      if (playPositionMs.trim()) opts.positionMs = Number(playPositionMs.trim())
                      if (effectiveTargetDeviceId) opts.deviceId = effectiveTargetDeviceId
                      void runAction(`play(${targetUri}${targetLogSuffix})`, (c) =>
                        c.play(targetUri, opts)
                      )
                    }}
                  >
                    Play
                  </button>
                </div>
                <div className="inline-form">
                  <input
                    className="grow"
                    type="text"
                    placeholder="Optional contextUri (playlist/album)"
                    disabled={!canTargetPlay}
                    value={playContextUri}
                    onChange={(e) => setPlayContextUri(e.target.value)}
                  />
                  <input
                    style={{ width: 96 }}
                    type="text"
                    placeholder="pos ms"
                    disabled={!canTargetPlay}
                    value={playPositionMs}
                    onChange={(e) => setPlayPositionMs(e.target.value)}
                  />
                  {state?.context?.uri ? (
                    <button
                      type="button"
                      className="ghost"
                      disabled={!canTargetPlay}
                      onClick={() => setPlayContextUri(state.context?.uri ?? '')}
                    >
                      Current ctx
                    </button>
                  ) : null}
                </div>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allowSeeking}
                    onChange={(e) => setAllowSeeking(e.target.checked)}
                  />
                  Restart track on Prev past 3s (allowSeeking)
                </label>
              </div>
            </details>
          </section>

          <section className="card">
            <div className="card-header">
              <h2>Search</h2>
              {searchLockReason ? (
                <span className="lock-note">{searchLockReason}</span>
              ) : searchResult ? (
                <span className="subtle">
                  {searchResult.items.length === 0
                    ? `0 of ${searchResult.total}`
                    : `${searchResult.offset + 1}–${searchResult.offset + searchResult.items.length} of ${searchResult.total}`}
                </span>
              ) : null}
            </div>

            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                void runSearch(0)
              }}
            >
              <input
                className="grow"
                type="text"
                placeholder="Search Spotify tracks…"
                disabled={!canSearch}
                title={searchLockReason ?? undefined}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
              <button
                type="submit"
                className="primary"
                disabled={!canSearch || !searchQuery.trim()}
                title={searchLockReason ?? undefined}
              >
                Search
              </button>
            </form>

            {searchResult ? (
              <>
                <div className="list">
                  {searchResult.items.map((track) => {
                    const thumb = getArtworkUrl(track, 'small')
                    return (
                      <div key={track.uri} className="list-row">
                        {thumb ? <img className="thumb" src={thumb} alt="" /> : null}
                        <div className="row-info">
                          <div className="row-title">
                            {track.name}
                            {track.isExplicit ? <span className="tag">E</span> : null}
                          </div>
                          <div className="row-sub">
                            {getDisplaySubtitle(track)} · {formatMs(track.durationMs)}
                          </div>
                        </div>
                        <div className="row-actions">
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canTargetPlay}
                            title={
                              targetPlayLockReason ??
                              (effectiveTargetDevice
                                ? `Play track on ${effectiveTargetDevice.name}`
                                : 'Play track')
                            }
                            onClick={() =>
                              void runAction(`play "${track.name}"${targetLogSuffix}`, (c) =>
                                c.play(track, targetOpts)
                              )
                            }
                          >
                            Play
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canControl}
                            title={controlLockReason ?? 'Play next'}
                            onClick={() =>
                              void runAction(`queue.add("${track.name}", front)`, async (c) =>
                                queueWaitForUid
                                  ? c.queue.add(track, { position: 'front' })
                                  : c.queue.add(track, { position: 'front', waitForUid: false })
                              )
                            }
                          >
                            Next
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canLookup}
                            title={lookupLockReason ?? 'Inspect track via GET /api/lookup'}
                            onClick={() => {
                              setLookupInput(track.uri)
                              void runLookup(track.uri)
                            }}
                          >
                            Lookup
                          </button>
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canControl}
                            title={controlLockReason ?? 'Add to end of user queue'}
                            onClick={() =>
                              void runAction(`queue.add("${track.name}")`, async (c) =>
                                queueWaitForUid
                                  ? c.queue.add(track)
                                  : c.queue.add(track, { waitForUid: false })
                              )
                            }
                          >
                            +Queue
                          </button>
                        </div>
                      </div>
                    )
                  })}
                  {searchResult.items.length === 0 ? (
                    <div className="empty">No matching tracks.</div>
                  ) : null}
                </div>

                {(searchOffset > 0 || searchResult.hasMore) && (
                  <div className="pager">
                    <button
                      type="button"
                      className="ghost"
                      disabled={!canSearch || searchOffset <= 0}
                      onClick={() => void runSearch(Math.max(0, searchOffset - searchLimit))}
                    >
                      Previous
                    </button>
                    <button
                      type="button"
                      className="ghost"
                      disabled={!canSearch || !searchResult.hasMore}
                      onClick={() => void runSearch(searchOffset + searchLimit)}
                    >
                      Next
                    </button>
                  </div>
                )}
              </>
            ) : null}
          </section>

          <section className="card">
            <div className="card-header">
              <h2>Track Lookup</h2>
              {lookupLockReason ? <span className="lock-note">{lookupLockReason}</span> : null}
            </div>

            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                void runLookup(lookupInput)
              }}
            >
              <input
                className="grow"
                type="text"
                placeholder="Track URI or open.spotify.com/track/… link"
                disabled={!canLookup}
                title={lookupLockReason ?? undefined}
                value={lookupInput}
                onChange={(e) => setLookupInput(e.target.value)}
              />
              <button
                type="submit"
                className="primary"
                disabled={!canLookup || !lookupInput.trim()}
                title={lookupLockReason ?? undefined}
              >
                Lookup
              </button>
            </form>

            {hasExtraMetaCap ? (
              <div className="meta-chips">
                {ALL_LOOKUP_META_FIELDS.map((field) => {
                  const active = lookupMeta.includes(field)
                  return (
                    <button
                      key={field}
                      type="button"
                      className={`chip ${active ? 'active' : ''}`}
                      onClick={() => toggleLookupMetaField(field)}
                    >
                      {field}
                    </button>
                  )
                })}
              </div>
            ) : null}

            {lookupResult ? (
              <div className="stack">
                {(() => {
                  const item = lookupResult.item
                  const thumb = getArtworkUrl(item, 'small')
                  const artistMeta = getArtistMeta(lookupResult)
                  const catalogMeta = getTrackMeta(lookupResult)?.catalog
                  const albumMeta = getAlbumMeta(lookupResult)
                  return (
                    <div className="list-row">
                      {thumb ? <img className="thumb" src={thumb} alt="" /> : null}
                      <div className="row-info">
                        <div className="row-title">
                          {item.name}
                          {item.isExplicit ? <span className="tag">E</span> : null}
                          {item.isPlayable === false ? (
                            <span className="tag">unplayable</span>
                          ) : null}
                          {artistMeta?.aiPersona ? (
                            <span className="tag accent">AI: {artistMeta.aiPersona}</span>
                          ) : null}
                        </div>
                        <div className="row-sub">
                          {getDisplaySubtitle(item)} · {formatMs(item.durationMs)}
                          {catalogMeta?.versionTitle ? ` · ${catalogMeta.versionTitle}` : ''}
                          {albumMeta?.discCount ? ` · ${albumMeta.discCount} disc(s)` : ''}
                        </div>
                      </div>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="ghost"
                          disabled={!canTargetPlay}
                          onClick={() =>
                            void runAction(`play("${item.name}"${targetLogSuffix})`, (c) =>
                              c.play(item, targetOpts)
                            )
                          }
                        >
                          Play
                        </button>
                        <button
                          type="button"
                          className="ghost"
                          disabled={!canControl}
                          onClick={() =>
                            void runAction(`queue.add("${item.name}")`, async (c) =>
                              queueWaitForUid
                                ? c.queue.add(item)
                                : c.queue.add(item, { waitForUid: false })
                            )
                          }
                        >
                          +Queue
                        </button>
                      </div>
                    </div>
                  )
                })()}
                <pre className="json">{formatJsonSummary(lookupResult)}</pre>
              </div>
            ) : null}
          </section>
        </div>

        {/* Right Column: Queue & Tools Drawer */}
        <div className="column">
          <section className="card">
            <div className="card-header">
              <h2>Queue ({state?.queue.length ?? 0})</h2>
              <div className="row-actions">
                {activeRestrictionNames.length > 0 ? (
                  <span
                    className="tag"
                    title={`Active Spotify restrictions: ${activeRestrictionNames.join(', ')}`}
                  >
                    restricted: {activeRestrictionNames.join(', ')}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="ghost danger"
                  disabled={
                    !canControl || !(state?.queue.some((i) => i.source === 'queue') ?? false)
                  }
                  title={controlLockReason ?? 'Clear user-queued tracks'}
                  onClick={() => void runAction('queue.clear()', (c) => c.queue.clear())}
                >
                  Clear Queue
                </button>
              </div>
            </div>

            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault()
                const uri = toSpotifyUri(queueAddUri) ?? queueAddUri.trim()
                if (!uri) return
                const placement =
                  queueAddMode === 'beforeUid'
                    ? { beforeUid: queueAnchorUid.trim() }
                    : queueAddMode === 'afterUid'
                      ? { afterUid: queueAnchorUid.trim() }
                      : { position: queueAddMode }
                void runAction(`queue.add(${queueAddMode})`, async (c) =>
                  queueWaitForUid
                    ? c.queue.add(uri, placement)
                    : c.queue.add(uri, { ...placement, waitForUid: false })
                )
              }}
            >
              <input
                className="grow"
                type="text"
                placeholder="Track/episode URI or link…"
                disabled={!canControl}
                title={controlLockReason ?? undefined}
                value={queueAddUri}
                onChange={(e) => setQueueAddUri(e.target.value)}
              />
              <select
                aria-label="Queue placement"
                disabled={!canControl}
                value={queueAddMode}
                onChange={(e) =>
                  setQueueAddMode(e.target.value as 'end' | 'front' | 'beforeUid' | 'afterUid')
                }
              >
                <option value="end">End</option>
                <option value="front">Front</option>
                <option value="beforeUid">Before UID</option>
                <option value="afterUid">After UID</option>
              </select>
              {showAnchorControls ? (
                <input
                  style={{ width: 112 }}
                  type="text"
                  placeholder="anchor uid"
                  disabled={!canControl}
                  value={queueAnchorUid}
                  onChange={(e) => setQueueAnchorUid(e.target.value)}
                />
              ) : null}
              <button
                type="submit"
                className="primary"
                disabled={!canControl || !queueAddUri.trim()}
                title={controlLockReason ?? undefined}
              >
                Add
              </button>
            </form>
            <label className="check">
              <input
                type="checkbox"
                checked={queueWaitForUid}
                onChange={(e) => setQueueWaitForUid(e.target.checked)}
              />
              Wait for confirmed queue UID (waitForUid)
            </label>

            <div className="list">
              {(state?.queue ?? []).map((item, idx) => {
                const thumb = getArtworkUrl(item, 'small')
                return (
                  <div key={`${item.uid ?? item.uri}-${idx}`} className="list-row">
                    <span className="row-index">{idx + 1}</span>
                    {thumb ? (
                      <img className="thumb" src={thumb} alt="" />
                    ) : (
                      <div className="thumb placeholder" />
                    )}
                    <div className="row-info">
                      <div className="row-title">
                        {item.name ?? item.uri}
                        {item.source === 'queue' ? (
                          <span className="tag accent">queued</span>
                        ) : null}
                      </div>
                      <div className="row-sub">
                        {getDisplaySubtitle(item) || item.source}
                        {item.transitionIn
                          ? ` · ${item.transitionIn.kind} ${item.transitionIn.durationMs}ms`
                          : ''}
                      </div>
                    </div>
                    {item.uid ? (
                      <div className="row-actions">
                        {showAnchorControls ? (
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canControl}
                            title={`Use uid ${item.uid} as anchor`}
                            onClick={() => setQueueAnchorUid(item.uid!)}
                          >
                            Anchor
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ghost"
                          disabled={!canControl}
                          title={controlLockReason ?? `Skip to uid ${item.uid}`}
                          onClick={() =>
                            void runAction(`skipTo(${item.name ?? item.uid})`, (c) =>
                              c.skipTo(item.uid!)
                            )
                          }
                        >
                          Play
                        </button>
                        {item.source === 'queue' ? (
                          <button
                            type="button"
                            className="ghost"
                            disabled={!canControl}
                            title={controlLockReason ?? 'Move to front of queue'}
                            onClick={() =>
                              void runAction(`queue.move(front)`, (c) =>
                                c.queue.move(item.uid!, { position: 'front' })
                              )
                            }
                          >
                            ↑
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="ghost danger"
                          disabled={!canControl}
                          title={controlLockReason ?? 'Remove from queue'}
                          onClick={() =>
                            void runAction(`queue.remove(${item.name ?? item.uid})`, (c) =>
                              c.queue.remove(item.uid!)
                            )
                          }
                        >
                          ×
                        </button>
                      </div>
                    ) : null}
                  </div>
                )
              })}
              {!state?.queue.length ? <div className="empty">Queue is empty.</div> : null}
            </div>
          </section>

          <section className="card">
            <div className="card-header">
              <div className="tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={toolTab === 'log'}
                  className={toolTab === 'log' ? 'active' : ''}
                  onClick={() => setToolTab('log')}
                >
                  Log{logs.length > 0 ? ` (${logs.length})` : ''}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={toolTab === 'state'}
                  className={toolTab === 'state' ? 'active' : ''}
                  onClick={() => setToolTab('state')}
                >
                  State
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={toolTab === 'raw'}
                  className={toolTab === 'raw' ? 'active' : ''}
                  onClick={() => setToolTab('raw')}
                >
                  Raw API
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={toolTab === 'ws'}
                  className={toolTab === 'ws' ? 'active' : ''}
                  onClick={() => setToolTab('ws')}
                >
                  WS Options
                </button>
              </div>

              {toolTab === 'log' && logs.length > 0 ? (
                <button type="button" className="ghost" onClick={() => setLogs([])}>
                  Clear
                </button>
              ) : null}
              {toolTab === 'state' ? (
                <button
                  type="button"
                  className="ghost"
                  onClick={async () => {
                    const snap = await runAction('GET /api/state', (c) => c.fetchState())
                    if (snap) {
                      setHttpStateSnapshot(snap)
                      setInspectorView('http')
                    }
                  }}
                >
                  Fetch HTTP
                </button>
              ) : null}
            </div>

            {toolTab === 'log' ? (
              <div className="list log-list">
                {logs.map((entry) => (
                  <div key={entry.id} className="log-row">
                    <span className={`dot ${entry.ok ? 'on' : 'err'}`} />
                    <span className="log-ts">{entry.ts}</span>
                    <span className="log-label">{entry.label}</span>
                    <span className="log-detail">{entry.detail}</span>
                  </div>
                ))}
                {logs.length === 0 ? <div className="empty">No actions yet.</div> : null}
              </div>
            ) : null}

            {toolTab === 'state' ? (
              <div className="stack">
                <div className="segmented">
                  <button
                    type="button"
                    className={inspectorView === 'ws' ? 'active' : ''}
                    onClick={() => setInspectorView('ws')}
                  >
                    Live WS
                  </button>
                  <button
                    type="button"
                    className={inspectorView === 'meta' ? 'active' : ''}
                    onClick={() => setInspectorView('meta')}
                  >
                    Meta
                  </button>
                  <button
                    type="button"
                    className={inspectorView === 'http' ? 'active' : ''}
                    onClick={() => setInspectorView('http')}
                  >
                    HTTP Snapshot
                  </button>
                </div>
                <pre className="json">
                  {inspectorView === 'ws'
                    ? formatJsonSummary(state)
                    : inspectorView === 'meta'
                      ? formatJsonSummary(state?.meta ?? null)
                      : formatJsonSummary(httpStateSnapshot)}
                </pre>
              </div>
            ) : null}

            {toolTab === 'raw' ? (
              <div className="stack">
                {!canRawCommand && deviceLockReason ? (
                  <div className="lock-note">{deviceLockReason}</div>
                ) : null}
                <textarea
                  className="code"
                  disabled={!canRawCommand}
                  value={rawCommandJson}
                  onChange={(e) => setRawCommandJson(e.target.value)}
                />
                <div className="inline-form">
                  <button
                    type="button"
                    className="primary"
                    disabled={!canRawCommand}
                    title={deviceLockReason ?? undefined}
                    onClick={() => {
                      let parsed: unknown
                      try {
                        parsed = JSON.parse(rawCommandJson)
                      } catch (err) {
                        pushLog(false, 'POST /api/command', `Invalid JSON: ${String(err)}`)
                        return
                      }
                      void runAction('POST /api/command', (c) =>
                        c.sendCommand(parsed as SpotilocalCommand)
                      )
                    }}
                  >
                    Send POST /api/command
                  </button>
                </div>
              </div>
            ) : null}

            {toolTab === 'ws' ? (
              <div className="stack">
                <div className="inline-form">
                  <label className="check">
                    queue
                    <input
                      style={{ width: 54 }}
                      type="number"
                      min={0}
                      max={20}
                      value={queueLimit}
                      onChange={(e) =>
                        setQueueLimit(Math.max(0, Math.min(20, Number(e.target.value) || 0)))
                      }
                    />
                  </label>
                  <label className="check">
                    previous
                    <input
                      style={{ width: 54 }}
                      type="number"
                      min={0}
                      max={20}
                      value={previousLimit}
                      onChange={(e) =>
                        setPreviousLimit(Math.max(0, Math.min(20, Number(e.target.value) || 0)))
                      }
                    />
                  </label>
                  <label className="check">
                    search limit
                    <input
                      style={{ width: 54 }}
                      type="number"
                      min={1}
                      max={50}
                      value={searchLimit}
                      onChange={(e) =>
                        setSearchLimit(Math.max(1, Math.min(50, Number(e.target.value) || 8)))
                      }
                    />
                  </label>
                </div>
                <div className="inline-form">
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={includeTransitions}
                      onChange={(e) => setIncludeTransitions(e.target.checked)}
                    />
                    transitions
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={includeCurves}
                      onChange={(e) => setIncludeCurves(e.target.checked)}
                    />
                    curves
                  </label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={includeDevices}
                      onChange={(e) => setIncludeDevices(e.target.checked)}
                    />
                    devices
                  </label>
                </div>
                <div className="meta-chips">
                  {ALL_META_FIELDS.map((field) => {
                    const active = selectedMeta.includes(field)
                    return (
                      <button
                        key={field}
                        type="button"
                        className={`chip ${active ? 'active' : ''}`}
                        onClick={() => toggleMetaField(field)}
                      >
                        {field}
                      </button>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </main>
    </div>
  )
}
