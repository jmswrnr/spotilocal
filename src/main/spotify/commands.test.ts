import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  },
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../disk-storage', () => ({
  settingsDiskStore: { store: {} }
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import type { ApplicationState, ContextTrack } from '@shared/types/state'
import { SpotifyApiError } from './api-error'
import { SpotifyCommandController, validateSpotilocalCommand } from './commands'
import { SpotifySessionStore } from './session'

const makeBaseState = (overrides: Partial<ApplicationState> = {}): ApplicationState =>
  ({
    schemaVersion: 3,
    isDevMode: false,
    settingsWindowMode: 'popover',
    webWidgetPortError: false,
    isUpdateAvailable: null,
    updateReleaseUrl: null,
    isUpdateDownloaded: false,
    hasStableRelease: true,
    isLoggedIn: true,
    canRunOnStartup: false,
    hasHistoryFiles: false,
    isPlaying: true,
    isTransitionPreview: false,
    shuffleMode: 'off',
    repeatMode: 'off',
    positionMs: 10_000,
    durationMs: 200_000,
    playbackSpeed: 1,
    lastUpdatedAt: 1_000_000,
    context: null,
    device: { name: 'Desktop', type: 'computer', volume: 0.5, supportsVolume: true },
    activeDeviceId: 'dev-1234567890',
    activeDeviceAliasId: null,
    connectDevices: [],
    connectDeviceAliasMap: {},
    current: null,
    transition: null,
    queue: [],
    previous: [],
    rawIsTransitionPreview: false,
    rawIsPlaying: true,
    rawIsBuffering: false,
    rawPositionMs: 10_000,
    rawDurationMs: 200_000,
    rawPlaybackSpeed: 1,
    isStateHealthy: true,
    trackMap: {},
    albumMap: {},
    artistMap: {},
    episodeMap: {},
    imageUriUrlMap: {},
    canvasMap: {},
    playbackHistory: [],
    systemClockOffset: 0,
    queueRevision: 'rev-1',
    queueNextTracks: [
      { uri: 'spotify:track:q1', uid: 'u-q1', provider: 'queue', metadata: { is_queued: 'true' } },
      { uri: 'spotify:track:q2', uid: 'u-q2', provider: 'queue', metadata: { is_queued: 'true' } },
      { uri: 'spotify:track:c1', uid: 'u-c1', provider: 'context' }
    ],
    queuePrevTracks: [{ uri: 'spotify:track:p1', uid: 'u-p1', provider: 'context' }],
    playerRestrictions: {
      disallowSeeking: false,
      disallowTogglingShuffle: false,
      disallowSmartShuffle: false,
      disallowTogglingRepeatContext: false,
      disallowTogglingRepeatTrack: false,
      disallowAddToQueue: false,
      disallowSetQueue: false
    },
    userSettings: {
      emptyFilesWhenPaused: true,
      saveTextFiles: false,
      textFormat: '{track} - {artist}',
      saveSmallImage: false,
      saveMediumImage: false,
      saveLargeImage: false,
      enableWebWidget: true,
      webWidgetPort: 24872,
      allowExtraMetadata: false,
      allowPlaybackControl: true,
      allowSearch: false,
      enableHistory: false,
      runOnStartup: false,
      receiveBetaUpdates: null
    },
    ...overrides
  }) as ApplicationState

const makeOkResponse = (
  body: unknown = { ack_id: 'ack-1' },
  status = 200,
  headers: Record<string, string> = {}
) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }) as unknown as Response

const createMockStore = (initial: ApplicationState) => {
  let state = initial
  const listeners = new Set<{
    sel: (s: ApplicationState) => unknown
    prev: unknown
    fn: () => void
  }>()
  return {
    getState: () => state,
    setState: (patch: Partial<ApplicationState>) => {
      state = { ...state, ...patch }
      for (const entry of [...listeners]) {
        const next = entry.sel(state)
        if (!Object.is(next, entry.prev)) {
          entry.prev = next
          entry.fn()
        }
      }
    },
    subscribe: (sel: (s: ApplicationState) => unknown, fn: () => void) => {
      const entry = { sel, prev: sel(state), fn }
      listeners.add(entry)
      return () => {
        listeners.delete(entry)
      }
    }
  }
}

describe('validateSpotilocalCommand', () => {
  it('validates commands, rounds float positions, and rejects invalid inputs with crisp messages', () => {
    expect(validateSpotilocalCommand({ command: 'seek', positionMs: 12345.7 })).toEqual({
      command: 'seek',
      positionMs: 12346
    })
    expect(
      validateSpotilocalCommand({
        command: 'play',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        contextUri: 'spotify:user:spotify:collection:tracks',
        positionMs: 500.4
      })
    ).toEqual({
      command: 'play',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      contextUri: 'spotify:user:spotify:collection:tracks',
      positionMs: 500
    })

    // Volume outside 0..1 rejected explicitly (never silently clamped!)
    expect(() => validateSpotilocalCommand({ command: 'set_volume', volume: 50 })).toThrowError(
      /0 and 1/
    )
    expect(() => validateSpotilocalCommand({ command: 'set_volume', volume: -0.1 })).toThrow(
      SpotifyApiError
    )
    expect(() =>
      validateSpotilocalCommand({ command: 'play', uri: 'spotify:local:a:b:c:10' })
    ).toThrow(SpotifyApiError)
    expect(() =>
      validateSpotilocalCommand({ command: 'queue_remove', uid: 'spotify:track:abc' })
    ).toThrowError(/queue item uid/i)
    expect(() =>
      validateSpotilocalCommand({ command: 'queue_move', uid: 'u1', beforeUid: 'u1' })
    ).toThrowError(/relative to itself/i)
    expect(() =>
      validateSpotilocalCommand({
        command: 'queue_add',
        uri: 'spotify:track:abc',
        position: 'front',
        afterUid: 'u1'
      })
    ).toThrow(SpotifyApiError)

    // transfer & optional deviceId validation
    expect(validateSpotilocalCommand({ command: 'transfer', deviceId: ' dev-1 ' })).toEqual({
      command: 'transfer',
      deviceId: 'dev-1'
    })
    expect(
      validateSpotilocalCommand({ command: 'transfer', deviceId: 'dev-1', play: true })
    ).toEqual({
      command: 'transfer',
      deviceId: 'dev-1',
      play: true
    })
    expect(
      validateSpotilocalCommand({ command: 'transfer', deviceId: 'dev-1', play: false })
    ).toEqual({
      command: 'transfer',
      deviceId: 'dev-1',
      play: false
    })
    expect(validateSpotilocalCommand({ command: 'resume', deviceId: 'dev-2' })).toEqual({
      command: 'resume',
      deviceId: 'dev-2'
    })
    expect(validateSpotilocalCommand({ command: 'toggle_play', deviceId: 'dev-2' })).toEqual({
      command: 'toggle_play',
      deviceId: 'dev-2'
    })
    expect(
      validateSpotilocalCommand({ command: 'set_volume', volume: 0.25, deviceId: 'dev-2' })
    ).toEqual({
      command: 'set_volume',
      volume: 0.25,
      deviceId: 'dev-2'
    })
    expect(
      validateSpotilocalCommand({
        command: 'play',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        deviceId: 'dev-2'
      })
    ).toEqual({
      command: 'play',
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      deviceId: 'dev-2'
    })

    for (const badId of ['', '   ', '.', '..', 'hobs_12345', 'a/b', 'dev?x=1', '__proto__']) {
      expect(() => validateSpotilocalCommand({ command: 'transfer', deviceId: badId })).toThrow(
        SpotifyApiError
      )
      expect(() => validateSpotilocalCommand({ command: 'resume', deviceId: badId })).toThrow(
        SpotifyApiError
      )
    }
    expect(() =>
      validateSpotilocalCommand({ command: 'transfer', deviceId: 'dev-1', play: 'yes' })
    ).toThrowError(/play must be a boolean/i)

    // Genre URIs allow hyphens/underscores; positionMs rejects values beyond MAX_SAFE_INTEGER
    expect(
      validateSpotilocalCommand({ command: 'play', uri: 'spotify:genre:hip-hop_90s' })
    ).toEqual({
      command: 'play',
      uri: 'spotify:genre:hip-hop_90s'
    })
    expect(() => validateSpotilocalCommand({ command: 'seek', positionMs: 1e25 })).toThrowError(
      /safe integer/i
    )
    expect(() =>
      validateSpotilocalCommand({
        command: 'play',
        uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
        positionMs: Number.MAX_SAFE_INTEGER + 100
      })
    ).toThrowError(/safe integer/i)
  })
})

describe('SpotifyCommandController', () => {
  let session: SpotifySessionStore

  beforeEach(() => {
    session = new SpotifySessionStore()
    session.setAccessToken('bearer-token-valid-12345')
    session.setUserAgent('Mozilla/5.0 Test')
    session.setSpclientOrigin('https://gew1-spclient.spotify.com')
    session.setClientToken('client-token-1234567890')
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('enforces readiness (isLoggedIn === null vs false, missing device, volume_unsupported)', async () => {
    const store = createMockStore(makeBaseState({ isLoggedIn: null }))
    const fetchMock = vi.fn(async () => makeOkResponse())
    const ctrl = new SpotifyCommandController(session, fetchMock, store)

    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 503,
      code: 'session_not_ready'
    })

    store.setState({ isLoggedIn: false })
    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 503,
      code: 'not_logged_in'
    })

    store.setState({ isLoggedIn: true, activeDeviceId: null })
    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 409,
      code: 'no_active_device'
    })

    store.setState({
      activeDeviceId: 'dev-1234567890',
      device: {
        name: 'iPhone',
        type: 'smartphone',
        volume: null,
        supportsVolume: false,
        isRestricted: false
      }
    })
    await expect(ctrl.execute({ command: 'set_volume', volume: 0.5 })).rejects.toMatchObject({
      status: 409,
      code: 'volume_unsupported'
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends exact Connect payloads for transport, play, toggle_play (buffering), skip_prev, skip_to, volume, shuffle, and repeat', async () => {
    const store = createMockStore(
      makeBaseState({
        rawIsPlaying: false,
        rawIsBuffering: true,
        activeDeviceAliasId: '42',
        rawPositionMs: 1000,
        lastUpdatedAt: 1_000_000
      })
    )
    const requests: Array<{
      url: string
      method: string
      body: Record<string, unknown>
      headers: Record<string, string>
    }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: String(init?.method),
        body: JSON.parse(String(init?.body)),
        headers: (init?.headers ?? {}) as Record<string, string>
      })
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(session, fetchMock, store, () => 1_000_500)

    const localDevId = 'a'.repeat(40)
    session.setLocalDeviceId(localDevId)

    // toggle_play while buffering sends pause + distinct from/to + 32-hex command_id + top-level target_alias_id
    await ctrl.execute({ command: 'toggle_play' })
    expect(requests[0].url).toBe(
      `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${localDevId}/to/dev-1234567890`
    )
    expect((requests[0].body.command as Record<string, unknown>).endpoint).toBe('pause')
    const cmdId = (
      (requests[0].body.command as Record<string, unknown>).logging_params as Record<
        string,
        unknown
      >
    ).command_id
    expect(cmdId).toMatch(/^[0-9a-f]{32}$/)
    expect(requests[0].body.target_alias_id).toBe('42')
    expect(requests[0].headers['client-token']).toBe('client-token-1234567890')

    // set_volume scales 0..1 -> 0..65535 and nests target_alias_id under command_options
    await ctrl.execute({ command: 'set_volume', volume: 0.5 })
    expect(requests[1].method).toBe('PUT')
    expect(requests[1].url).toContain(
      `/connect-state/v1/connect/volume/from/${localDevId}/to/dev-1234567890`
    )
    expect(requests[1].body).toEqual({
      volume: 32768,
      command_options: { target_alias_id: '42' }
    })

    // When activeDeviceId matches localDeviceId, sender falls back to distinct 40-hex controllerDeviceId
    const senderWhenSame = session.getSenderDeviceId(localDevId)
    expect(senderWhenSame).toMatch(/^[0-9a-f]{40}$/)
    expect(senderWhenSame).not.toBe(localDevId)

    // skip_prev with allowSeeking: false sends options.allow_seeking: false
    await ctrl.execute({ command: 'skip_prev', allowSeeking: false })
    expect((requests[2].body.command as Record<string, unknown>).endpoint).toBe('skip_prev')
    expect((requests[2].body.command as Record<string, unknown>).options).toEqual({
      allow_seeking: false
    })

    // skip_prev with allowSeeking: true past 3s sends seek_to(0)
    store.setState({ rawIsPlaying: true, rawPositionMs: 4000, queueRevision: 'rev-after-prev' })
    await ctrl.execute({ command: 'skip_prev' })
    expect((requests[3].body.command as Record<string, unknown>).endpoint).toBe('seek_to')
    expect((requests[3].body.command as Record<string, unknown>).value).toBe(0)

    // skip_prev at 1s with empty prev_tracks + repeatMode === 'context' sends skip_prev (wrap-around!)
    store.setState({ rawPositionMs: 1000, queuePrevTracks: [], repeatMode: 'context' })
    await ctrl.execute({ command: 'skip_prev' })
    expect((requests[4].body.command as Record<string, unknown>).endpoint).toBe('skip_prev')

    // set_shuffle: 'on' omits modes when not leaving 'smart'; 'smart' sends RECOMMENDATION; leaving 'smart' sends NONE
    await ctrl.execute({ command: 'set_shuffle', mode: 'on' })
    expect(requests[5].body.command).toMatchObject({
      endpoint: 'set_options',
      shuffling_context: true
    })
    expect('modes' in (requests[5].body.command as Record<string, unknown>)).toBe(false)

    await ctrl.execute({ command: 'set_shuffle', mode: 'smart' })
    expect(requests[6].body.command).toMatchObject({
      endpoint: 'set_options',
      shuffling_context: true,
      modes: { context_enhancement: 'RECOMMENDATION' }
    })

    store.setState({ shuffleMode: 'smart' })
    await ctrl.execute({ command: 'set_shuffle', mode: 'off' })
    expect(requests[7].body.command).toMatchObject({
      endpoint: 'set_options',
      shuffling_context: false,
      modes: { context_enhancement: 'NONE' }
    })

    // play with contextUri uses play_origin: harmony + skip_to.track_uri
    store.setState({ queueRevision: 'rev-before-play' })
    await ctrl.execute({
      command: 'play',
      uri: 'spotify:track:abc',
      contextUri: 'spotify:playlist:pl1',
      positionMs: 1500
    })
    expect(requests[8].body.command).toMatchObject({
      endpoint: 'play',
      context: { uri: 'spotify:playlist:pl1', url: 'context://spotify:playlist:pl1', metadata: {} },
      options: {
        initially_paused: false,
        skip_to: { track_uri: 'spotify:track:abc' },
        seek_to: 1500
      },
      play_origin: { feature_identifier: 'harmony' }
    })

    // skip_to resolves uid:iteration and sends skip_next with raw ContextTrack
    store.setState({
      queueNextTracks: [
        { uri: 'spotify:delimiter', metadata: { hidden: 'true' } },
        {
          uri: 'spotify:track:looped',
          uid: 'u-loop',
          provider: 'context',
          metadata: { iteration: '2' }
        }
      ]
    })
    await ctrl.execute({ command: 'skip_to', uid: 'u-loop:2' })
    expect(requests[9].body.command).toMatchObject({
      endpoint: 'skip_next',
      track: {
        uri: 'spotify:track:looped',
        uid: 'u-loop',
        provider: 'context',
        metadata: { iteration: '2' }
      }
    })
    ctrl.reset()
  })

  it('handles queue_add/move/remove/clear preserving prev_tracks & hidden markers, rejecting context anchors, and serializing back-to-back mutations', async () => {
    const initialTracks: ContextTrack[] = [
      { uri: 'spotify:delimiter', metadata: { hidden: 'true' } },
      { uri: 'spotify:track:q1', uid: 'u-q1', provider: 'queue', metadata: { is_queued: 'true' } },
      { uri: 'spotify:track:q2', uid: 'u-q2', provider: 'queue', metadata: { is_queued: 'true' } },
      { uri: 'spotify:track:c1', uid: 'u-c1', provider: 'context' }
    ]
    const store = createMockStore(makeBaseState({ queueNextTracks: initialTracks }))
    const sentCommands: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body))
      sentCommands.push(parsed.command)
      // Simulate Dealer WS advancing queueRevision shortly after set_queue and stamping UIDs on new items
      setTimeout(() => {
        if (parsed.command.endpoint === 'set_queue') {
          const stamped = (parsed.command.next_tracks as ContextTrack[]).map((t, idx) =>
            t.provider === 'queue' && !t.uid
              ? { ...t, uid: `u-gen-${sentCommands.length}-${idx}` }
              : t
          )
          store.setState({
            queueRevision: `rev-${sentCommands.length + 1}`,
            queueNextTracks: stamped
          })
        }
      }, 5)
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(session, fetchMock, store, () => Date.now(), 200)

    // 1. Reject targeting context item with afterUid
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:new1', afterUid: 'u-c1' })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' })

    // 2. Back-to-back queue_add(front) + queue_move(u-q2, front) serialize cleanly without losing new1!
    await Promise.all([
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:new1', position: 'front' }),
      ctrl.execute({ command: 'queue_move', uid: 'u-q2', position: 'front' })
    ])
    expect(sentCommands).toHaveLength(2)
    // First call inserted new1 right after the hidden delimiter
    expect((sentCommands[0].next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:delimiter',
      'spotify:track:new1',
      'spotify:track:q1',
      'spotify:track:q2',
      'spotify:track:c1'
    ])
    expect((sentCommands[0].prev_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:track:p1'
    ])
    // Second call waited for rev-2 so new1 was NOT erased when moving u-q2 to front!
    expect((sentCommands[1].next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:delimiter',
      'spotify:track:q2',
      'spotify:track:new1',
      'spotify:track:q1',
      'spotify:track:c1'
    ])

    // 3. No-op queue_move (u-q2 is already at front) makes zero upstream calls
    const countBeforeNoop = sentCommands.length
    await ctrl.execute({ command: 'queue_move', uid: 'u-q2', position: 'front' })
    expect(sentCommands).toHaveLength(countBeforeNoop)

    // 4. queue_clear keeps delimiter + context track, drops all queued items
    await ctrl.execute({ command: 'queue_clear' })
    expect((sentCommands.at(-1)!.next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:delimiter',
      'spotify:track:c1'
    ])
  })

  it('maps upstream 404, 403 restriction vs auth, and 429 cooldown accurately', async () => {
    const store = createMockStore(makeBaseState())
    let nextRes: Response = makeOkResponse('device not found', 404)
    const fetchMock = vi.fn(async () => nextRes)
    const ctrl = new SpotifyCommandController(session, fetchMock, store)

    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 409,
      code: 'no_active_device'
    })

    nextRes = makeOkResponse('{"error":"command_restricted"}', 403)
    await expect(ctrl.execute({ command: 'skip_next' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })

    nextRes = makeOkResponse('{"error":"queue_operation_forbidden"}', 403)
    await expect(ctrl.execute({ command: 'skip_next' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })

    // Generic HTTP 403 "Forbidden" without a Connect restriction token maps to upstream_auth_error
    nextRes = makeOkResponse('{"error":{"status":403,"message":"Forbidden"}}', 403)
    await expect(ctrl.execute({ command: 'skip_next' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_auth_error'
    })

    nextRes = makeOkResponse('{"error":"invalid token"}', 403)
    await expect(ctrl.execute({ command: 'skip_next' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_auth_error'
    })

    nextRes = makeOkResponse('', 429, { 'retry-after': '12' })
    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      retryAfterMs: 12_000
    })
    // Subsequent call immediately hits cooldown without hitting fetch again
    const callsAfter429 = fetchMock.mock.calls.length
    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited'
    })
    expect(fetchMock).toHaveBeenCalledTimes(callsAfter429)

    // reset() clears cooldown
    ctrl.reset()
    nextRes = makeOkResponse()
    await expect(ctrl.execute({ command: 'pause' })).resolves.toBeUndefined()
    ctrl.reset()
  })

  it('reconciles via GET /connect-state/v1/cluster (including >256 KB Mixed clusters) only when Dealer WS drops the update', async () => {
    const store = createMockStore(
      makeBaseState({
        repeatMode: 'context',
        serverLastUpdatedAt: 1_000_000
      })
    )
    const appliedClusters: Array<{ playerState: unknown; cluster: unknown }> = []
    const largePadding = 'x'.repeat(300_000) // > 256 KB like wrapped Mixed playlists
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.endsWith('/connect-state/v1/cluster')) {
        return makeOkResponse({
          timestamp: '1000500',
          player_state: {
            timestamp: '1000500',
            options: { repeating_context: true, repeating_track: true },
            context_metadata: { padding: largePadding }
          }
        })
      }
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(
      session,
      fetchMock,
      store,
      () => Date.now(),
      200,
      25,
      (playerState, cluster) => {
        appliedClusters.push({ playerState, cluster })
      }
    )

    // 1. If Dealer WS updates state before the reconcile delay, ZERO fallback GET /cluster occurs
    await ctrl.execute({ command: 'set_repeat', mode: 'track' })
    store.setState({ repeatMode: 'track', serverLastUpdatedAt: 1_000_100 })
    await new Promise((r) => setTimeout(r, 60))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(appliedClusters).toHaveLength(0)

    // 2. If Dealer WS drops an oversized Mixed cluster push, fallback GET /cluster runs and applies >256 KB payload
    await ctrl.execute({ command: 'set_repeat', mode: 'track' })
    await vi.waitFor(() => {
      expect(appliedClusters).toHaveLength(1)
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls[2][0]).toBe(
      'https://gew1-spclient.spotify.com/connect-state/v1/cluster'
    )
    expect(
      (
        (appliedClusters[0].playerState as Record<string, unknown>).options as Record<
          string,
          unknown
        >
      ).repeating_track
    ).toBe(true)
    ctrl.reset()
  })

  it('supports transfer (restore/resume/pause) and optional deviceId on play, resume, toggle_play, and set_volume even when no device is active', async () => {
    const localDevId = 'c'.repeat(40)
    session.setLocalDeviceId(localDevId)

    const idleSpeaker = {
      id: 'dev-speaker',
      name: 'Living Room Speaker',
      type: 'speaker',
      volume: 0.4,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }
    const fixedPhone = {
      id: 'dev-phone',
      name: 'iPhone',
      type: 'smartphone',
      volume: null,
      supportsVolume: false,
      isActive: false,
      isRestricted: false
    }
    const restrictedCar = {
      id: 'dev-car',
      name: 'Car Audio',
      type: 'automobile',
      volume: null,
      supportsVolume: false,
      isActive: false,
      isRestricted: true
    }

    const store = createMockStore(
      makeBaseState({
        device: null,
        activeDeviceId: null,
        activeDeviceAliasId: null,
        rawIsPlaying: false,
        rawIsBuffering: false,
        connectDevices: [idleSpeaker, fixedPhone, restrictedCar],
        connectDeviceAliasMap: { 'dev-speaker': '77' }
      })
    )
    const requests: Array<{
      url: string
      method: string
      body: Record<string, unknown>
    }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      requests.push({
        url,
        method: String(init?.method),
        body: JSON.parse(String(init?.body))
      })
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(session, fetchMock, store)

    // 1. transfer with play omitted -> restore_paused: 'restore' + top-level command_id & target_alias_id (works with activeDeviceId === null!)
    await ctrl.execute({ command: 'transfer', deviceId: 'dev-speaker' })
    expect(requests[0]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'restore' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[0].body).toBe(false)

    // 2. transfer with play: true -> 'resume', play: false -> 'pause'
    await ctrl.execute({ command: 'transfer', deviceId: 'dev-phone', play: true })
    expect(requests[1]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-phone`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' }
      }
    })
    expect('target_alias_id' in requests[1].body).toBe(false)
    expect('command_options' in requests[1].body).toBe(false)

    await ctrl.execute({ command: 'transfer', deviceId: 'dev-phone', play: false })
    expect(requests[2].body).toEqual({
      command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      transfer_options: { restore_paused: 'pause' }
    })

    // 3. play with explicit deviceId sends player/command directly to target device even while idle
    await ctrl.execute({
      command: 'play',
      uri: 'spotify:track:abc',
      deviceId: 'dev-speaker'
    })
    expect(requests[3].url).toBe(
      `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${localDevId}/to/dev-speaker`
    )
    expect(requests[3].body.target_alias_id).toBe('77')
    expect((requests[3].body.command as Record<string, unknown>).endpoint).toBe('play')

    // 4. resume & toggle_play waking a non-active device (activeDeviceId === null) send connect/transfer with restore_paused: 'resume'
    await ctrl.execute({ command: 'resume', deviceId: 'dev-speaker' })
    expect(requests[4]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[4].body).toBe(false)

    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-speaker' })
    expect(requests[5]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[5].body).toBe(false)

    // 5. set_volume with explicit deviceId sends PUT connect/volume directly without transferring
    await ctrl.execute({ command: 'set_volume', volume: 0.5, deviceId: 'dev-speaker' })
    expect(requests[6]).toEqual({
      method: 'PUT',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/volume/from/${localDevId}/to/dev-speaker`,
      body: {
        volume: 32768,
        command_options: { target_alias_id: '77' }
      }
    })

    // 6. set_volume targeting a fixed-volume device rejects with volume_unsupported; targeting a volume-capable device succeeds even when active device is fixed-volume!
    await expect(
      ctrl.execute({ command: 'set_volume', volume: 0.5, deviceId: 'dev-phone' })
    ).rejects.toMatchObject({ status: 409, code: 'volume_unsupported' })

    store.setState({
      activeDeviceId: 'dev-phone',
      device: {
        name: 'iPhone',
        type: 'smartphone',
        volume: null,
        supportsVolume: false,
        isRestricted: false
      },
      rawIsPlaying: false,
      connectDevices: [{ ...fixedPhone, isActive: true }, idleSpeaker, restrictedCar]
    })
    await ctrl.execute({ command: 'set_volume', volume: 0.25, deviceId: 'dev-speaker' })
    expect(requests[7].method).toBe('PUT')
    expect(requests[7].url).toContain('/connect/volume/from/')
    expect(requests[7].url).toContain('/to/dev-speaker')

    // 7. resume/toggle_play when deviceId IS the active device (paused) uses player/command directly (not transfer)
    await ctrl.execute({ command: 'resume', deviceId: 'dev-phone' })
    expect(requests[8].url).toContain('/player/command/from/')
    expect(requests[8].url).toContain('/to/dev-phone')
    expect((requests[8].body.command as Record<string, unknown>).endpoint).toBe('resume')

    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-phone' })
    expect(requests[9].url).toContain('/player/command/from/')
    expect(requests[9].url).toContain('/to/dev-phone')
    expect((requests[9].body.command as Record<string, unknown>).endpoint).toBe('resume')

    // 8. toggle_play while dev-phone IS playing:
    //    - targeting non-active dev-speaker transfers & resumes dev-speaker (does NOT pause dev-phone)
    //    - targeting active dev-phone (or omitting deviceId) pauses dev-phone
    //    - targeting restricted non-active dev-car rejects upfront with 409 command_restricted
    store.setState({ rawIsPlaying: true })
    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-speaker' })
    expect(requests[10]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[10].body).toBe(false)

    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-phone' })
    expect(requests[11].url).toBe(
      `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${localDevId}/to/dev-phone`
    )
    expect((requests[11].body.command as Record<string, unknown>).endpoint).toBe('pause')

    await ctrl.execute({ command: 'toggle_play' })
    expect(requests[12].url).toBe(
      `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${localDevId}/to/dev-phone`
    )
    expect((requests[12].body.command as Record<string, unknown>).endpoint).toBe('pause')

    const callsBeforeRestrictedToggle = fetchMock.mock.calls.length
    await expect(
      ctrl.execute({ command: 'toggle_play', deviceId: 'dev-car' })
    ).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeRestrictedToggle)

    // 8a. toggle_play with non-active deviceId while active device is buffering also transfers (does NOT pause)
    store.setState({ rawIsPlaying: false, rawIsBuffering: true })
    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-speaker' })
    expect(requests[13]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[13].body).toBe(false)

    // 8b. toggle_play when activeDeviceId is null (even with stale rawIsPlaying: true) wakes target via transfer (never sends pause to an idle device!)
    store.setState({
      activeDeviceId: null,
      device: null,
      rawIsPlaying: true,
      rawIsBuffering: false
    })
    await expect(ctrl.execute({ command: 'toggle_play' })).rejects.toMatchObject({
      status: 409,
      code: 'no_active_device'
    })
    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-speaker' })
    expect(requests[14]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[14].body).toBe(false)

    // 8c. Active device alias isolation & whitespace-padded active deviceId:
    //     - padded active deviceId (' dev-phone ') trims and pauses dev-phone with its alias '42'
    //     - targeting an unaliased non-active device does NOT leak activeDeviceAliasId '42'
    store.setState({
      activeDeviceId: 'dev-phone',
      activeDeviceAliasId: '42',
      device: {
        name: 'iPhone',
        type: 'smartphone',
        volume: null,
        supportsVolume: false,
        isRestricted: false
      },
      rawIsPlaying: true,
      rawIsBuffering: false,
      connectDevices: [{ ...fixedPhone, isActive: true }, idleSpeaker, restrictedCar],
      connectDeviceAliasMap: { 'dev-phone': '42', 'dev-speaker': '77' }
    })
    await ctrl.execute({ command: 'toggle_play', deviceId: ' dev-phone ' })
    expect(requests[15].url).toBe(
      `https://gew1-spclient.spotify.com/connect-state/v1/player/command/from/${localDevId}/to/dev-phone`
    )
    expect((requests[15].body.command as Record<string, unknown>).endpoint).toBe('pause')
    expect(requests[15].body.target_alias_id).toBe('42')

    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-desktop' })
    expect(requests[16]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-desktop`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' }
      }
    })
    expect('target_alias_id' in requests[16].body).toBe(false)
    expect('command_options' in requests[16].body).toBe(false)

    // 8d. Transferring away from a restricted active device to an unrestricted target via toggle_play succeeds
    store.setState({
      activeDeviceId: 'dev-car',
      activeDeviceAliasId: null,
      device: {
        name: 'Car Audio',
        type: 'automobile',
        volume: null,
        supportsVolume: false,
        isRestricted: true
      },
      rawIsPlaying: true,
      connectDevices: [idleSpeaker, fixedPhone, { ...restrictedCar, isActive: true }]
    })
    await ctrl.execute({ command: 'toggle_play', deviceId: 'dev-speaker' })
    expect(requests[17]).toEqual({
      method: 'POST',
      url: `https://gew1-spclient.spotify.com/connect-state/v1/connect/transfer/from/${localDevId}/to/dev-speaker`,
      body: {
        command_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        transfer_options: { restore_paused: 'resume' },
        target_alias_id: '77'
      }
    })
    expect('command_options' in requests[17].body).toBe(false)

    // 9. Restricted target device is rejected upfront with 409 command_restricted
    const callsBeforeRestricted = fetchMock.mock.calls.length
    await expect(ctrl.execute({ command: 'transfer', deviceId: 'dev-car' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(
      ctrl.execute({ command: 'set_volume', volume: 0.5, deviceId: 'dev-car' })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeRestricted)

    // 9b. Spotilocal's own hidden Web Player (localDeviceId) is rejected for transfer/play/resume/toggle_play,
    //     while pausing or transferring AWAY from it to a real device still succeeds
    store.setState({
      activeDeviceId: localDevId,
      activeDeviceAliasId: null,
      device: {
        name: 'Web Player (Chrome)',
        type: 'computer',
        volume: 1,
        supportsVolume: true,
        isRestricted: false
      },
      rawIsPlaying: false,
      rawIsBuffering: false,
      queueRevision: 'rev-local',
      connectDevices: [idleSpeaker, fixedPhone]
    })
    const callsBeforeLocalGuard = fetchMock.mock.calls.length
    await expect(ctrl.execute({ command: 'transfer', deviceId: localDevId })).rejects.toMatchObject(
      { status: 409, code: 'command_restricted' }
    )
    await expect(
      ctrl.execute({ command: 'play', uri: 'spotify:track:1111111111111111111111' })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    await expect(
      ctrl.execute({
        command: 'play',
        uri: 'spotify:track:1111111111111111111111',
        deviceId: localDevId
      })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    await expect(ctrl.execute({ command: 'resume' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(ctrl.execute({ command: 'toggle_play' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(
      ctrl.execute({ command: 'toggle_play', deviceId: localDevId })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeLocalGuard)

    // Transferring AWAY from Spotilocal's hidden player to a real speaker succeeds
    await ctrl.execute({ command: 'transfer', deviceId: 'dev-speaker', play: true })
    expect(requests.at(-1)?.url).toContain(`/connect/transfer/from/${localDevId}/to/dev-speaker`)

    // Pausing while active on Spotilocal's hidden player still works (using distinct controllerDeviceId)
    store.setState({ rawIsPlaying: true })
    await ctrl.execute({ command: 'toggle_play' })
    expect(requests.at(-1)?.body.command).toMatchObject({ endpoint: 'pause' })
    expect(requests.at(-1)?.url).toContain(`/to/${localDevId}`)
    expect(requests.at(-1)?.url).not.toContain(`/from/${localDevId}/to/${localDevId}`)

    // 10. Upstream 404 on explicit deviceId maps to 409 no_active_device with target message
    fetchMock.mockResolvedValueOnce(makeOkResponse('device not found', 404))
    await expect(
      ctrl.execute({ command: 'transfer', deviceId: 'dev-offline' })
    ).rejects.toMatchObject({
      status: 409,
      code: 'no_active_device',
      upstreamStatus: 404
    })

    ctrl.reset()
  })

  it('reconciles cluster-only GET /cluster responses and cancels reconcile when connectDevices/activeDeviceId updates via Dealer WS', async () => {
    const idleSpeaker = {
      id: 'dev-speaker',
      name: 'Speaker',
      type: 'speaker',
      volume: 0.4,
      supportsVolume: true,
      isActive: false,
      isRestricted: false
    }
    const store = createMockStore(
      makeBaseState({
        device: null,
        activeDeviceId: null,
        rawIsPlaying: false,
        connectDevices: [idleSpeaker]
      })
    )
    const appliedClusters: Array<{ playerState: unknown; cluster: unknown }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.endsWith('/connect-state/v1/cluster')) {
        return makeOkResponse({
          timestamp: '2000000',
          active_device_id: 'dev-speaker',
          devices: {
            'dev-speaker': { name: 'Speaker', device_type: 'SPEAKER', volume: 32768 }
          }
        })
      }
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(
      session,
      fetchMock,
      store,
      () => Date.now(),
      200,
      25,
      (playerState, cluster) => {
        appliedClusters.push({ playerState, cluster })
      }
    )

    // 1. Dealer WS updates inactive device volume promptly -> cancels fallback GET /cluster
    await ctrl.execute({ command: 'set_volume', volume: 0.5, deviceId: 'dev-speaker' })
    store.setState({ connectDevices: [{ ...idleSpeaker, volume: 0.5 }] })
    await new Promise((r) => setTimeout(r, 60))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(appliedClusters).toHaveLength(0)

    // 2. Dropped Dealer WS update after transfer -> fallback GET /cluster applies cluster-only payload (playerState undefined)
    await ctrl.execute({ command: 'transfer', deviceId: 'dev-speaker', play: false })
    await vi.waitFor(() => {
      expect(appliedClusters).toHaveLength(1)
    })
    expect(appliedClusters[0].playerState).toBeUndefined()
    expect((appliedClusters[0].cluster as Record<string, unknown>).active_device_id).toBe(
      'dev-speaker'
    )
    ctrl.reset()
  })

  it('blocks queued queueMutex commands after allowPlaybackControl is disabled, guards reset/429 generations, and caps pending queue depth', async () => {
    const store = createMockStore(makeBaseState())
    let resolveFirst!: (res: Response) => void
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true }
          )
          resolveFirst = resolve
        })
    )
    const ctrl = new SpotifyCommandController(session, fetchMock, store, () => Date.now(), 200)

    // Enqueue 2 serialized queue mutations while first is in flight
    const p1 = ctrl.execute({ command: 'queue_add', uri: 'spotify:track:t1' })
    const p2 = ctrl.execute({ command: 'queue_clear' })
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    // User disables Allow playback control -> reset() aborts active AND prevents queued task from executing!
    store.setState({
      userSettings: { ...store.getState().userSettings, allowPlaybackControl: false }
    })
    ctrl.reset()

    await expect(p1).rejects.toMatchObject({ status: 403, code: 'feature_disabled' })
    await expect(p2).rejects.toMatchObject({ status: 403, code: 'feature_disabled' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Re-enable playback control; verify late 429 from a pre-reset generation does NOT poison the new session
    store.setState({
      userSettings: { ...store.getState().userSettings, allowPlaybackControl: true }
    })
    let resolveStale429!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveStale429 = resolve
        })
    )
    const stale429Promise = ctrl.execute({ command: 'pause' })
    ctrl.reset()
    resolveStale429(makeOkResponse('', 429, { 'retry-after': '60' }))
    await expect(stale429Promise).rejects.toMatchObject({ status: 429, code: 'rate_limited' })

    // Next session succeeds immediately (retryAfterUntil was NOT poisoned by stale pre-reset 429)
    fetchMock.mockResolvedValueOnce(makeOkResponse())
    await expect(ctrl.execute({ command: 'pause' })).resolves.toBeUndefined()

    // Pending queue depth cap (16) rejects 17th queued mutation with 429 rate_limited
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true }
          )
        })
    )
    const queued: Array<Promise<unknown>> = []
    for (let i = 0; i < 16; i++) {
      queued.push(ctrl.execute({ command: 'queue_add', uri: `spotify:track:cap${i}` }))
    }
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:overflow' })
    ).rejects.toMatchObject({ status: 429, code: 'rate_limited' })
    const queuedSettled = Promise.allSettled(queued)
    ctrl.reset()
    // New-generation serialized command immediately after reset() is not blocked by draining old-generation slots
    fetchMock.mockResolvedValueOnce(makeOkResponse())
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:afterReset', waitForUid: false })
    ).resolves.toEqual({ uid: null })
    await queuedSettled

    // Restore abort-aware mock before testing non-serialized in-flight command cap (16)
    fetchMock.mockImplementation(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted')
              err.name = 'AbortError'
              reject(err)
            },
            { once: true }
          )
        })
    )
    const nonSerialized: Array<Promise<unknown>> = []
    for (let i = 0; i < 16; i++) {
      nonSerialized.push(ctrl.execute({ command: 'pause' }))
    }
    await expect(ctrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited'
    })
    ctrl.reset()
    await Promise.allSettled(nonSerialized)
    void resolveFirst
  })

  it('places front-queued items before end-of-context spotify:delimiter, keeps no-op moves ahead of it, and synchronizes back-to-back queue_add + skip_to', async () => {
    // 1. End-of-context spotify:delimiter (repeatMode: 'off') -> queue_add(front) inserts BEFORE delimiter
    const endOfContextTracks: ContextTrack[] = [{ uri: 'spotify:delimiter' }]
    const store = createMockStore(
      makeBaseState({
        repeatMode: 'off',
        queueRevision: 'rev-1',
        queueNextTracks: endOfContextTracks
      })
    )
    const sentCommands: Array<Record<string, unknown>> = []
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body))
      sentCommands.push(parsed.command)
      return makeOkResponse()
    })
    const ctrl = new SpotifyCommandController(session, fetchMock, store, () => Date.now(), 200)

    await ctrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:front1',
      position: 'front',
      waitForUid: false
    })
    expect((sentCommands[0].next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:track:front1',
      'spotify:delimiter'
    ])

    // 2. Single queued track ahead of end-of-context delimiter: queue_move(front) and queue_move(end) are no-ops (never strand behind delimiter!)
    store.setState({
      queueRevision: 'rev-2',
      queueNextTracks: [
        {
          uri: 'spotify:track:q1',
          uid: 'u-q1',
          provider: 'queue',
          metadata: { is_queued: 'true' }
        },
        { uri: 'spotify:delimiter' }
      ]
    })
    const countBeforeMoves = sentCommands.length
    await ctrl.execute({ command: 'queue_move', uid: 'u-q1', position: 'front' })
    await ctrl.execute({ command: 'queue_move', uid: 'u-q1', position: 'end' })
    expect(sentCommands).toHaveLength(countBeforeMoves)

    // 3. Back-to-back default-end queue_add(A) + queue_add(B) + queue_remove(u-q1) + skip_to(u-b) serialize cleanly without dropping A or B
    store.setState({
      queueRevision: 'rev-10',
      queueNextTracks: [
        { uri: 'spotify:track:q1', uid: 'u-q1', provider: 'queue', metadata: { is_queued: 'true' } }
      ]
    })
    const orderedOps: string[] = []
    let revCounter = 10
    const seqFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      orderedOps.push(String(cmd.endpoint))
      setTimeout(() => {
        revCounter += 1
        if (cmd.endpoint === 'add_to_queue') {
          const added = cmd.track as ContextTrack
          const uid = added.uri === 'spotify:track:a' ? 'u-a' : 'u-b'
          store.setState({
            queueRevision: `rev-${revCounter}`,
            queueNextTracks: [...(store.getState().queueNextTracks ?? []), { ...added, uid }]
          })
        } else if (cmd.endpoint === 'set_queue') {
          store.setState({
            queueRevision: `rev-${revCounter}`,
            queueNextTracks: cmd.next_tracks as ContextTrack[]
          })
        }
      }, 5)
      return makeOkResponse()
    })
    const seqCtrl = new SpotifyCommandController(session, seqFetch, store, () => Date.now(), 200)
    await Promise.all([
      seqCtrl.execute({ command: 'queue_add', uri: 'spotify:track:a' }),
      seqCtrl.execute({ command: 'queue_add', uri: 'spotify:track:b' }),
      seqCtrl.execute({ command: 'queue_remove', uid: 'u-q1' }),
      seqCtrl.execute({ command: 'skip_to', uid: 'u-b' })
    ])
    expect(orderedOps).toEqual(['add_to_queue', 'add_to_queue', 'set_queue', 'skip_next'])
    const setQueueCall = JSON.parse(String(seqFetch.mock.calls[2][1]?.body)).command
    // Both track A and track B survived in set_queue after removing u-q1!
    expect((setQueueCall.next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:track:a',
      'spotify:track:b'
    ])
    const skipToCall = JSON.parse(String(seqFetch.mock.calls[3][1]?.body)).command
    expect((skipToCall.track as ContextTrack).uri).toBe('spotify:track:b')

    // 4. skip_prev (allowSeeking: true) right after skip_next waits for Dealer WS to update rawPositionMs -> sends skip_prev (not seek_to 0!)
    store.setState({
      queueRevision: 'rev-30',
      rawIsPlaying: true,
      rawPositionMs: 120_000,
      lastUpdatedAt: Date.now(),
      queuePrevTracks: [{ uri: 'spotify:track:prev-1', uid: 'u-prev-1', provider: 'context' }],
      queueNextTracks: [
        {
          uri: 'spotify:track:q-next',
          uid: 'u-q-next',
          provider: 'queue',
          metadata: { is_queued: 'true' }
        }
      ]
    })
    const prevRaceEndpoints: string[] = []
    const prevRaceFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      prevRaceEndpoints.push(String(cmd.endpoint))
      if (cmd.endpoint === 'skip_next') {
        setTimeout(() => {
          store.setState({
            queueRevision: 'rev-31',
            rawPositionMs: 0,
            lastUpdatedAt: Date.now(),
            queuePrevTracks: [
              { uri: 'spotify:track:just-skipped', uid: 'u-js', provider: 'context' }
            ],
            queueNextTracks: []
          })
        }, 5)
      }
      return makeOkResponse()
    })
    const prevRaceCtrl = new SpotifyCommandController(
      session,
      prevRaceFetch,
      store,
      () => Date.now(),
      200
    )
    await Promise.all([
      prevRaceCtrl.execute({ command: 'skip_next' }),
      prevRaceCtrl.execute({ command: 'skip_prev' })
    ])
    expect(prevRaceEndpoints).toEqual(['skip_next', 'skip_prev'])

    // 5. waitForFreshQueueState fast-path clears stale baseline on no-op queue_move (prevents false timeout if a revisionless device returns to an earlier queue signature)
    const sigTrack: ContextTrack = {
      uri: 'spotify:track:sig1',
      uid: 'u-sig1',
      provider: 'queue',
      metadata: { is_queued: 'true' }
    }
    const sigTrack2: ContextTrack = {
      uri: 'spotify:track:sig2',
      uid: 'u-sig2',
      provider: 'queue',
      metadata: { is_queued: 'true' }
    }
    store.setState({
      queueRevision: undefined,
      queueNextTracks: [sigTrack]
    })
    const clusterCalls: string[] = []
    const fastPathFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        clusterCalls.push(url)
      }
      return makeOkResponse()
    })
    const fastPathCtrl = new SpotifyCommandController(
      session,
      fastPathFetch,
      store,
      () => Date.now(),
      50
    )
    await fastPathCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:sig2',
      waitForUid: false
    })
    // Queue advances to [sigTrack, sigTrack2]; no-op move hits fast-path and clears baseline
    store.setState({ queueNextTracks: [sigTrack, sigTrack2] })
    await fastPathCtrl.execute({ command: 'queue_move', uid: 'u-sig1', position: 'front' })
    // Later returns to [sigTrack] (matching earlier baseline signature); removing must NOT falsely stall & GET /cluster
    store.setState({ queueNextTracks: [sigTrack] })
    await fastPathCtrl.execute({ command: 'queue_remove', uid: 'u-sig1' })
    expect(clusterCalls).toHaveLength(0)

    // 6. Chained 3-command burst (queue_add -> skip_next -> queue_remove) waits for rev-2 before skip_next so skip_next records rev-2 (not stale rev-1!)
    store.setState({
      queueRevision: 'rev-40',
      queueNextTracks: [
        {
          uri: 'spotify:track:t1',
          uid: 'u-t1',
          provider: 'queue',
          metadata: { is_queued: 'true' }
        },
        { uri: 'spotify:track:t2', uid: 'u-t2', provider: 'queue', metadata: { is_queued: 'true' } }
      ]
    })
    let burstRev = 40
    const burstEndpoints: string[] = []
    const burstFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      burstEndpoints.push(String(cmd.endpoint))
      setTimeout(() => {
        burstRev += 1
        if (cmd.endpoint === 'add_to_queue') {
          const added = cmd.track as ContextTrack
          store.setState({
            queueRevision: `rev-${burstRev}`,
            queueNextTracks: [
              ...(store.getState().queueNextTracks ?? []),
              { ...added, uid: 'u-t3' }
            ]
          })
        } else if (cmd.endpoint === 'skip_next') {
          store.setState({
            queueRevision: `rev-${burstRev}`,
            queueNextTracks: (store.getState().queueNextTracks ?? []).slice(1)
          })
        }
      }, 5)
      return makeOkResponse()
    })
    const burstCtrl = new SpotifyCommandController(
      session,
      burstFetch,
      store,
      () => Date.now(),
      200
    )
    await Promise.all([
      burstCtrl.execute({ command: 'queue_add', uri: 'spotify:track:t3' }),
      burstCtrl.execute({ command: 'skip_next' }),
      burstCtrl.execute({ command: 'queue_remove', uid: 'u-t2' })
    ])
    expect(burstEndpoints).toEqual(['add_to_queue', 'skip_next', 'set_queue'])
    const finalSetQueue = JSON.parse(String(burstFetch.mock.calls[2][1]?.body)).command
    // Both skip_next (dropped t1) and queue_add (added t3) were reflected before removing u-t2!
    expect((finalSetQueue.next_tracks as ContextTrack[]).map((t) => t.uri)).toEqual([
      'spotify:track:t3'
    ])

    // 7. Rapid double-tap skip_prev & seek(0) -> skip_prev before Dealer WS echo send seek_to(0) then skip_prev (never seek_to(0) twice!)
    let fakeClock = 2_000_000
    store.setState({
      queueRevision: 'rev-50',
      currentPlaybackId: 'pb-50',
      currentTrackUri: 'spotify:track:cur50',
      serverLastUpdatedAt: 2_000_000,
      rawIsPlaying: true,
      rawPositionMs: 45_000,
      lastUpdatedAt: 2_000_000,
      queuePrevTracks: [{ uri: 'spotify:track:prev50', uid: 'u-p50', provider: 'context' }],
      queueNextTracks: []
    })
    const doubleTapOps: Array<{ endpoint: string; value?: unknown }> = []
    const doubleTapFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      doubleTapOps.push({ endpoint: String(cmd.endpoint), value: cmd.value })
      return makeOkResponse()
    })
    const doubleTapCtrl = new SpotifyCommandController(
      session,
      doubleTapFetch,
      store,
      () => fakeClock,
      200
    )
    await doubleTapCtrl.execute({ command: 'skip_prev' })
    fakeClock += 150
    await doubleTapCtrl.execute({ command: 'skip_prev' })
    expect(doubleTapOps).toEqual([
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'skip_prev', value: undefined }
    ])

    // seek(0) followed immediately by skip_prev before Dealer WS echo also skips directly to previous
    doubleTapOps.length = 0
    store.setState({ queueRevision: 'rev-51', rawPositionMs: 30_000, lastUpdatedAt: fakeClock })
    await Promise.all([
      doubleTapCtrl.execute({ command: 'seek', positionMs: 0 }),
      doubleTapCtrl.execute({ command: 'skip_prev' })
    ])
    expect(doubleTapOps).toEqual([
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'skip_prev', value: undefined }
    ])

    // pendingSeekOverride survives a clock-offset adjustment to lastUpdatedAt (same serverLastUpdatedAt),
    // restarts on seek(10_000) -> skip_prev, and invalidates on Dealer echo, track change, and reset()
    doubleTapOps.length = 0
    store.setState({
      queueRevision: 'rev-52',
      currentPlaybackId: 'pb-52',
      currentTrackUri: 'spotify:track:cur52',
      serverLastUpdatedAt: 2_001_000,
      rawPositionMs: 45_000,
      lastUpdatedAt: 2_001_000
    })
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // sends seek_to(0), records override
    // Clock sync changes lastUpdatedAt while serverLastUpdatedAt stays 2_001_000 -> override stays active!
    store.setState({ lastUpdatedAt: 2_001_080 })
    fakeClock += 100
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // still skips to prev (not a second seek_to(0)!)
    expect(doubleTapOps).toEqual([
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'skip_prev', value: undefined }
    ])

    // seek(10_000) -> skip_prev sees effective position 10_000 >= 3_000 and restarts (seek_to(0))
    doubleTapOps.length = 0
    store.setState({
      queueRevision: 'rev-53',
      currentPlaybackId: 'pb-53',
      currentTrackUri: 'spotify:track:cur53',
      serverLastUpdatedAt: 2_002_000,
      rawPositionMs: 0,
      lastUpdatedAt: fakeClock
    })
    await Promise.all([
      doubleTapCtrl.execute({ command: 'seek', positionMs: 10_000 }),
      doubleTapCtrl.execute({ command: 'skip_prev' })
    ])
    expect(doubleTapOps).toEqual([
      { endpoint: 'seek_to', value: 10_000 },
      { endpoint: 'seek_to', value: 0 }
    ])

    // Dealer echo & track change invalidate pendingSeekOverride; reset() clears it too
    doubleTapOps.length = 0
    store.setState({
      queueRevision: 'rev-54',
      currentPlaybackId: 'pb-54',
      currentTrackUri: 'spotify:track:cur54',
      serverLastUpdatedAt: 2_003_000,
      rawPositionMs: 45_000,
      lastUpdatedAt: fakeClock
    })
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // seek_to(0)
    // Track change invalidates override -> new track at 20_000 restarts
    store.setState({
      currentPlaybackId: 'pb-55',
      serverLastUpdatedAt: 2_003_000,
      rawPositionMs: 20_000,
      lastUpdatedAt: fakeClock
    })
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // seek_to(0)
    // Dealer echo advancing serverLastUpdatedAt invalidates override -> position 15_000 restarts
    store.setState({
      serverLastUpdatedAt: 2_004_000,
      rawPositionMs: 15_000,
      lastUpdatedAt: fakeClock
    })
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // seek_to(0)
    // reset() clears override -> same state at 15_000 restarts
    doubleTapCtrl.reset()
    await doubleTapCtrl.execute({ command: 'skip_prev' }) // seek_to(0)
    expect(doubleTapOps).toEqual([
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'seek_to', value: 0 },
      { endpoint: 'seek_to', value: 0 }
    ])

    // 8. play({ deviceId }) from idle (activeDeviceId: null, queueRevision: undefined, queueNextTracks: [])
    //    followed immediately by queue_add & seek waits for Dealer WS activeDeviceId + rev-1 without false 409 or spurious GET /cluster!
    store.setState({
      activeDeviceId: null,
      device: null,
      currentPlaybackId: undefined,
      currentTrackUri: undefined,
      queueRevision: undefined,
      queueNextTracks: [],
      queuePrevTracks: [],
      connectDevices: [
        {
          id: 'dev-speaker',
          name: 'Speaker',
          type: 'speaker',
          volume: 0.5,
          supportsVolume: true,
          isActive: false,
          isRestricted: false
        }
      ]
    })
    const idleChainOps: string[] = []
    const idleClusterGets: string[] = []
    const idleFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET') {
        idleClusterGets.push(url)
        return makeOkResponse({})
      }
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      idleChainOps.push(`${cmd.endpoint}@${url.split('/to/')[1]}`)
      if (cmd.endpoint === 'play') {
        setTimeout(() => {
          store.setState({
            activeDeviceId: 'dev-speaker',
            device: {
              name: 'Speaker',
              type: 'speaker',
              volume: 0.5,
              supportsVolume: true,
              isRestricted: false
            },
            currentPlaybackId: 'pb-idle-1',
            currentTrackUri: 'spotify:track:idle1',
            queueRevision: 'rev-idle-1',
            queueNextTracks: [],
            rawPositionMs: 0,
            serverLastUpdatedAt: 2_005_000,
            lastUpdatedAt: fakeClock
          })
        }, 5)
      } else if (cmd.endpoint === 'add_to_queue') {
        setTimeout(() => {
          store.setState({
            queueRevision: 'rev-idle-2',
            queueNextTracks: [
              {
                uri: 'spotify:track:idle2',
                uid: 'u-idle2',
                provider: 'queue',
                metadata: { is_queued: 'true' }
              }
            ]
          })
        }, 5)
      }
      return makeOkResponse()
    })
    const idleCtrl = new SpotifyCommandController(session, idleFetch, store, () => fakeClock, 100)
    await Promise.all([
      idleCtrl.execute({
        command: 'play',
        uri: 'spotify:track:idle1',
        deviceId: 'dev-speaker'
      }),
      idleCtrl.execute({ command: 'queue_add', uri: 'spotify:track:idle2' }),
      idleCtrl.execute({ command: 'seek', positionMs: 15_000 }),
      idleCtrl.execute({ command: 'skip_prev' })
    ])
    expect(idleChainOps).toEqual([
      'play@dev-speaker',
      'add_to_queue@dev-speaker',
      'seek_to@dev-speaker',
      'seek_to@dev-speaker'
    ])
    expect(idleClusterGets).toHaveLength(0)

    // Back-to-back single-track skip_next with queueRevision: undefined & empty next_tracks advancing playbackId hits 0ms fast-path (no GET /cluster)
    store.setState({
      queueRevision: undefined,
      queueNextTracks: [],
      currentPlaybackId: 'pb-single-1',
      currentTrackUri: 'spotify:track:s1'
    })
    await idleCtrl.execute({ command: 'skip_next' })
    store.setState({
      queueRevision: undefined,
      queueNextTracks: [],
      currentPlaybackId: 'pb-single-2',
      currentTrackUri: 'spotify:track:s2'
    })
    await idleCtrl.execute({ command: 'skip_next' })
    expect(idleClusterGets).toHaveLength(0)

    // 9. Cluster-only activeDeviceId change (without player_state) after play({ deviceId: 'dev-B' })
    //    must NOT wake waitForFreshQueueState prematurely with dev-A's stale queueNextTracks!
    store.setState({
      activeDeviceId: 'dev-a',
      device: {
        name: 'Dev A',
        type: 'computer',
        volume: 0.5,
        supportsVolume: true,
        isRestricted: false
      },
      currentPlaybackId: 'pb-a',
      currentTrackUri: 'spotify:track:a1',
      queueRevision: 'rev-a',
      queueNextTracks: [{ uri: 'spotify:track:stale-a', uid: 'u-a', provider: 'context' }],
      queuePrevTracks: [],
      connectDevices: [
        {
          id: 'dev-a',
          name: 'Dev A',
          type: 'computer',
          volume: 0.5,
          supportsVolume: true,
          isActive: true,
          isRestricted: false
        },
        {
          id: 'dev-b',
          name: 'Dev B',
          type: 'speaker',
          volume: 0.5,
          supportsVolume: true,
          isActive: false,
          isRestricted: false
        }
      ]
    })
    const handoffSetQueues: ContextTrack[][] = []
    const handoffFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      if (cmd.endpoint === 'play') {
        // First, a cluster-only active_device_id push arrives WITHOUT player_state (stale dev-A queue still in store)
        setTimeout(() => {
          store.setState({
            activeDeviceId: 'dev-b',
            device: {
              name: 'Dev B',
              type: 'speaker',
              volume: 0.5,
              supportsVolume: true,
              isRestricted: false
            }
          })
        }, 5)
        // 10ms later, dev-B's actual player_state lands
        setTimeout(() => {
          store.setState({
            currentPlaybackId: 'pb-b',
            currentTrackUri: 'spotify:track:b1',
            queueRevision: 'rev-b',
            queueNextTracks: [{ uri: 'spotify:track:fresh-b', uid: 'u-b', provider: 'context' }]
          })
        }, 15)
      } else if (cmd.endpoint === 'set_queue') {
        handoffSetQueues.push(cmd.next_tracks as ContextTrack[])
      }
      return makeOkResponse()
    })
    const handoffCtrl = new SpotifyCommandController(
      session,
      handoffFetch,
      store,
      () => fakeClock,
      200
    )
    await Promise.all([
      handoffCtrl.execute({ command: 'play', uri: 'spotify:track:b1', deviceId: 'dev-b' }),
      handoffCtrl.execute({
        command: 'queue_add',
        uri: 'spotify:track:frontB',
        position: 'front',
        waitForUid: false
      })
    ])
    expect(handoffSetQueues).toHaveLength(1)
    expect(handoffFetch).toHaveBeenCalledTimes(2)
    expect(handoffSetQueues[0].map((t) => t.uri)).toEqual([
      'spotify:track:frontB',
      'spotify:track:fresh-b'
    ])
    handoffCtrl.reset()

    idleCtrl.reset()
    burstCtrl.reset()
    doubleTapCtrl.reset()
    prevRaceCtrl.reset()
    fastPathCtrl.reset()
    seqCtrl.reset()
  })

  it('blocks set_volume and all non-pause active commands targeting localDeviceId and enforces upfront playerRestrictions including seek', async () => {
    const localDevId = 'e'.repeat(40)
    session.setLocalDeviceId(localDevId)
    const store = createMockStore(
      makeBaseState({
        activeDeviceId: localDevId,
        device: {
          name: 'Web Player (Chrome)',
          type: 'computer',
          volume: 1,
          supportsVolume: true,
          isRestricted: false
        },
        rawIsPlaying: true
      })
    )
    const fetchMock = vi.fn(async () => makeOkResponse())
    const ctrl = new SpotifyCommandController(session, fetchMock, store, () => Date.now(), 200)

    const blockedOnLocal = [
      { command: 'set_volume', volume: 0.5 },
      { command: 'set_volume', volume: 0.5, deviceId: localDevId },
      { command: 'skip_next' },
      { command: 'skip_prev' },
      { command: 'skip_to', uid: 'u-q1' },
      { command: 'seek', positionMs: 5000 },
      { command: 'set_shuffle', mode: 'on' },
      { command: 'set_repeat', mode: 'context' },
      { command: 'queue_add', uri: 'spotify:track:1111111111111111111111' },
      { command: 'queue_move', uid: 'u-q1', position: 'end' },
      { command: 'queue_remove', uid: 'u-q1' },
      { command: 'queue_clear' }
    ]
    for (const cmd of blockedOnLocal) {
      await expect(ctrl.execute(cmd)).rejects.toMatchObject({
        status: 409,
        code: 'command_restricted'
      })
    }
    expect(fetchMock).not.toHaveBeenCalled()

    // Pause still works against localDevId
    await expect(ctrl.execute({ command: 'pause' })).resolves.toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Switch to external device and verify upfront playerRestrictions (including disallowSeeking on seek!)
    store.setState({
      activeDeviceId: 'dev-ext',
      device: {
        name: 'Desktop',
        type: 'computer',
        volume: 0.5,
        supportsVolume: true,
        isRestricted: false
      },
      playerRestrictions: {
        disallowSeeking: true,
        disallowTogglingShuffle: true,
        disallowSmartShuffle: true,
        disallowTogglingRepeatContext: true,
        disallowTogglingRepeatTrack: true,
        disallowAddToQueue: true,
        disallowSetQueue: true
      }
    })
    const callsBeforeRestrictions = fetchMock.mock.calls.length
    await expect(ctrl.execute({ command: 'seek', positionMs: 1000 })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(ctrl.execute({ command: 'set_shuffle', mode: 'on' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    store.setState({
      playerRestrictions: {
        ...store.getState().playerRestrictions!,
        disallowTogglingShuffle: false
      }
    })
    await expect(ctrl.execute({ command: 'set_shuffle', mode: 'smart' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(ctrl.execute({ command: 'set_repeat', mode: 'context' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(ctrl.execute({ command: 'set_repeat', mode: 'track' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:1111111111111111111111' })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    await expect(
      ctrl.execute({
        command: 'queue_add',
        uri: 'spotify:track:1111111111111111111111',
        position: 'front'
      })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    await expect(
      ctrl.execute({ command: 'queue_move', uid: 'u-q1', position: 'end' })
    ).rejects.toMatchObject({ status: 409, code: 'command_restricted' })
    await expect(ctrl.execute({ command: 'queue_remove', uid: 'u-q1' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    await expect(ctrl.execute({ command: 'queue_clear' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeRestrictions)
    ctrl.reset()
  })

  it('returns confirmed queue_add { uid } across normal, duplicate, relinked, positioned full-regen, immediate current promotion, waitForUid:false, timeout, abort, reset, and 401 retry', async () => {
    // 1. Normal add_to_queue (end) & duplicate track already in queue -> returns NEW uid only
    const store = createMockStore(
      makeBaseState({
        queueRevision: 'rev-1',
        queueNextTracks: [
          {
            uri: 'spotify:track:dup1',
            uid: 'u-old-dup',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          { uri: 'spotify:track:ctx1', uid: 'u-ctx1', provider: 'context' }
        ]
      })
    )
    let rev = 1
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const cmd = JSON.parse(String(init?.body)).command as Record<string, unknown>
      setTimeout(() => {
        rev += 1
        if (cmd.endpoint === 'add_to_queue') {
          const uri = (cmd.track as ContextTrack).uri
          if (uri === 'spotify:track:dup1') {
            store.setState({
              queueRevision: `rev-${rev}`,
              queueNextTracks: [
                {
                  uri: 'spotify:track:dup1',
                  uid: 'u-old-dup',
                  provider: 'queue',
                  metadata: { is_queued: 'true' }
                },
                {
                  uri: 'spotify:track:dup1',
                  uid: 'u-new-dup',
                  provider: 'queue',
                  metadata: { is_queued: 'true' }
                },
                { uri: 'spotify:track:ctx1', uid: 'u-ctx1', provider: 'context' }
              ]
            })
          } else if (uri === 'spotify:track:relinkReq') {
            store.setState({
              queueRevision: `rev-${rev}`,
              queueNextTracks: [
                ...(store.getState().queueNextTracks ?? []),
                {
                  uri: 'spotify:track:relinkPlay',
                  uid: 'u-relinked-uid',
                  provider: 'queue',
                  metadata: { is_queued: 'true', requested_uri: 'spotify:track:relinkReq' }
                }
              ]
            })
          } else if (uri === 'spotify:track:instantPlay') {
            store.setState({
              queueRevision: `rev-${rev}`,
              currentPlaybackId: 'pb-instant',
              currentTrackUri: 'spotify:track:instantPlay',
              currentTrackUid: 'u-instant-cur',
              currentTrackProvider: 'queue',
              currentTrackMetadata: { is_queued: 'true' }
            })
          }
        } else if (cmd.endpoint === 'set_queue') {
          // Simulate Spotify regenerating EVERY uid in next_tracks on set_queue!
          const next = (cmd.next_tracks as ContextTrack[]).map((t, i) => ({
            ...t,
            uid: `u-regen-${rev}-${i}`
          }))
          store.setState({ queueRevision: `rev-${rev}`, queueNextTracks: next })
        }
      }, 5)
      return makeOkResponse()
    })

    const ctrl = new SpotifyCommandController(
      session,
      fetchMock,
      store,
      () => Date.now(),
      200,
      50,
      () => {},
      500,
      120,
      []
    )

    // Duplicate track returns the NEW uid (not u-old-dup)
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:dup1' })
    ).resolves.toEqual({ uid: 'u-new-dup' })

    // Relinked track matches via trackLinkAliases
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:relinkReq' })
    ).resolves.toEqual({ uid: 'u-relinked-uid' })

    // Positioned front add with full UID regeneration still picks the inserted track's new UID
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:frontRegen', position: 'front' })
    ).resolves.toEqual({ uid: 'u-regen-4-0' })

    // Immediate promotion straight to current track returns currentTrackUid
    await expect(
      ctrl.execute({ command: 'queue_add', uri: 'spotify:track:instantPlay' })
    ).resolves.toEqual({ uid: 'u-instant-cur' })

    // waitForUid: false returns { uid: null } immediately without waiting
    const noopFetch = vi.fn(async () => makeOkResponse())
    const fastCtrl = new SpotifyCommandController(
      session,
      noopFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    await expect(
      fastCtrl.execute({ command: 'queue_add', uri: 'spotify:track:fireForget', waitForUid: false })
    ).resolves.toEqual({ uid: null })

    // Timeout (e.g. visible queue window full) resolves cleanly to { uid: null } without throwing
    await expect(
      fastCtrl.execute({ command: 'queue_add', uri: 'spotify:track:pastWindow' })
    ).resolves.toEqual({ uid: null })

    // Caller AbortSignal during UID wait cancels promptly and releases queueMutex for subsequent calls
    const ac = new AbortController()
    const abortWaitPromise = fastCtrl.execute(
      { command: 'queue_add', uri: 'spotify:track:abortedWait' },
      { signal: ac.signal }
    )
    setTimeout(() => ac.abort(), 10)
    await expect(abortWaitPromise).resolves.toEqual({ uid: null })

    // reset() after 200 OK resolves to { uid: null } cleanly without throwing
    const resetCtrl = new SpotifyCommandController(
      session,
      noopFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      500,
      []
    )
    const resetWaitPromise = resetCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:resetAfterOk'
    })
    setTimeout(() => resetCtrl.reset(), 10)
    await expect(resetWaitPromise).resolves.toEqual({ uid: null })

    // 401 retry rotates access token via recovery handler and succeeds
    const authSession = new SpotifySessionStore()
    authSession.setAccessToken('stale-cmd-token-1234567890', { source: 'api-token' })
    authSession.setAuthRecoveryHandler(() => {
      setTimeout(() => {
        authSession.setAccessToken('fresh-cmd-token-1234567890', { source: 'api-token' })
      }, 10)
      return true
    })
    let authAttempts = 0
    const authFetch = vi.fn(async () => {
      authAttempts += 1
      if (authAttempts === 1) {
        return makeOkResponse('unauthorized', 401)
      }
      return makeOkResponse()
    })
    const authCtrl = new SpotifyCommandController(
      authSession,
      authFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    await expect(
      authCtrl.execute({ command: 'queue_add', uri: 'spotify:track:retry401', waitForUid: false })
    ).resolves.toEqual({ uid: null })
    expect(authAttempts).toBe(2)
    ctrl.reset()
    fastCtrl.reset()
    authCtrl.reset()
  })

  it('matches exact inserted UID for duplicate tracks under full-UID set_queue regeneration, handles metadata.uid promotion, aborts queued waiters before send, enforces state.device.isRestricted fallback, and skips cluster 401 recovery when token already rotated', async () => {
    // 1. Duplicate track inserted via afterUid / beforeUid under full UID regeneration
    const dupSession = new SpotifySessionStore()
    dupSession.setAccessToken('dup-cmd-token-1234567890', { source: 'api-token' })
    const dupStore = createMockStore(
      makeBaseState({
        queueRevision: 'rev-dup-0',
        queueNextTracks: [
          {
            uri: 'spotify:track:dupA',
            uid: 'u-0',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          {
            uri: 'spotify:track:otherB',
            uid: 'u-1',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          {
            uri: 'spotify:track:dupA',
            uid: 'u-2',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          { uri: 'spotify:track:ctxC', uid: 'u-c0', provider: 'context' }
        ]
      })
    )
    let regenRev = 0
    const dupFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const cmd = body.command ?? {}
      regenRev += 1
      const rev = regenRev
      setTimeout(() => {
        if (cmd.endpoint === 'set_queue') {
          const next = (cmd.next_tracks as ContextTrack[]).map((t, idx) => ({
            ...t,
            uid: `u-r${rev}-${idx}`
          }))
          dupStore.setState({ queueRevision: `rev-dup-${rev}`, queueNextTracks: next })
        } else if (cmd.endpoint === 'add_to_queue' && cmd.track?.uri === 'spotify:track:metaCur') {
          // Promote directly to current with iteration metadata (normalizeTrackUid -> uid:iteration)
          dupStore.setState({
            queueRevision: `rev-dup-${rev}`,
            currentTrackUri: 'spotify:track:metaCur',
            currentTrackUid: 'u-meta-cur',
            currentTrackProvider: 'queue',
            currentTrackMetadata: { is_queued: 'true', iteration: '2' }
          })
        }
      }, 5)
      return makeOkResponse()
    })
    const dupCtrl = new SpotifyCommandController(
      dupSession,
      dupFetch,
      dupStore,
      () => Date.now(),
      200,
      50,
      () => {},
      500,
      150,
      []
    )

    // Inserting dupA after u-1 places it at index 2 -> must pick u-r1-2 (NOT u-r1-0 or u-r1-3!)
    await expect(
      dupCtrl.execute({ command: 'queue_add', uri: 'spotify:track:dupA', afterUid: 'u-1' })
    ).resolves.toEqual({ uid: 'u-r1-2' })

    // Inserting dupA before u-r1-1 (otherB) places it at index 1 -> must pick u-r2-1 (NOT u-r2-0!)
    await expect(
      dupCtrl.execute({ command: 'queue_add', uri: 'spotify:track:dupA', beforeUid: 'u-r1-1' })
    ).resolves.toEqual({ uid: 'u-r2-1' })

    // Immediate promotion to current with iteration metadata normalizes UID to `uid:iteration`
    await expect(
      dupCtrl.execute({ command: 'queue_add', uri: 'spotify:track:metaCur' })
    ).resolves.toEqual({ uid: 'u-meta-cur:2' })

    // 2. Aborted caller waiting in queueMutex rejects with AbortError BEFORE sending stale command
    let releaseBlocker: (() => void) | null = null
    let sentWhileQueued = 0
    const abortQueueFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      const uri = body.command?.track?.uri
      if (uri === 'spotify:track:blocker') {
        await new Promise<void>((r) => {
          releaseBlocker = r
        })
      } else if (uri === 'spotify:track:abortedInMutex') {
        sentWhileQueued += 1
      }
      return makeOkResponse()
    })
    const abortCtrl = new SpotifyCommandController(
      dupSession,
      abortQueueFetch,
      dupStore,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    const pBlocker = abortCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:blocker',
      waitForUid: false
    })
    const acQueued = new AbortController()
    const pQueued = abortCtrl.execute(
      { command: 'queue_add', uri: 'spotify:track:abortedInMutex', waitForUid: false },
      { signal: acQueued.signal }
    )
    await vi.waitFor(() => expect(releaseBlocker).not.toBeNull())
    acQueued.abort()
    releaseBlocker!()
    await expect(pBlocker).resolves.toEqual({ uid: null })
    await expect(pQueued).rejects.toMatchObject({ name: 'AbortError' })
    expect(sentWhileQueued).toBe(0)
    // Subsequent command still works cleanly after aborted waiter leaves mutex
    await expect(
      abortCtrl.execute({
        command: 'queue_add',
        uri: 'spotify:track:afterAbort',
        waitForUid: false
      })
    ).resolves.toEqual({ uid: null })

    // 3. assertDeviceNotRestricted blocks with 409 when connectDevices is empty but state.device.isRestricted === true
    const restrictedStore = createMockStore(
      makeBaseState({
        connectDevices: [],
        device: {
          name: 'Restricted Speaker',
          type: 'speaker',
          volume: 0.5,
          supportsVolume: true,
          isRestricted: true
        }
      })
    )
    const restrictedFetch = vi.fn(async () => makeOkResponse())
    const restrictedCtrl = new SpotifyCommandController(
      dupSession,
      restrictedFetch,
      restrictedStore,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    await expect(restrictedCtrl.execute({ command: 'pause' })).rejects.toMatchObject({
      status: 409,
      code: 'command_restricted'
    })
    expect(restrictedFetch).not.toHaveBeenCalled()

    // 4. tryRefreshClusterState 401 when token already rotated does NOT call requestAuthRecovery
    const clusterSession = new SpotifySessionStore()
    clusterSession.setAccessToken('old-cluster-tok-111111', { source: 'api-token' })
    const onClusterRecover = vi.fn(() => true)
    clusterSession.setAuthRecoveryHandler(onClusterRecover)
    const clusterStore = createMockStore(makeBaseState())
    let clusterGetCalls = 0
    const clusterFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.includes('/connect-state/v1/cluster')) {
        clusterGetCalls += 1
        // Simulate natural token rotation before 401 response arrives
        clusterSession.setAccessToken('fresh-cluster-tok-222222', { source: 'api-token' })
        return makeOkResponse('unauthorized', 401)
      }
      return makeOkResponse()
    })
    const clusterCtrl = new SpotifyCommandController(
      clusterSession,
      clusterFetch,
      clusterStore,
      () => Date.now(),
      200,
      0,
      () => {},
      20,
      60,
      [15]
    )
    await expect(
      clusterCtrl.execute({ command: 'queue_add', uri: 'spotify:track:cluster401Rot' })
    ).resolves.toEqual({ uid: null })
    expect(clusterGetCalls).toBe(1)
    expect(onClusterRecover).not.toHaveBeenCalled()

    dupCtrl.reset()
    abortCtrl.reset()
    restrictedCtrl.reset()
    clusterCtrl.reset()
  })

  it('releases queueMutex slots immediately on abort/reset, handles partial-UID regeneration on set_queue, retries client-token 403 once, and skips doomed expired /cluster refreshes', async () => {
    // 1. Aborted callers waiting in queueMutex reject immediately AND release their slot
    //    so >16 disconnected callers behind a slow blocker never cause 429 DoS
    const session = new SpotifySessionStore()
    session.setAccessToken('mutex-test-token-123456', { source: 'api-token' })
    const store = createMockStore(makeBaseState())
    let releaseBlocker!: () => void
    const mutexFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (body.command?.track?.uri === 'spotify:track:slowBlocker') {
        await new Promise<void>((r) => {
          releaseBlocker = r
        })
      }
      return makeOkResponse()
    })
    const mutexCtrl = new SpotifyCommandController(
      session,
      mutexFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    const pSlow = mutexCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:slowBlocker',
      waitForUid: false
    })
    await vi.waitFor(() => expect(releaseBlocker).toBeDefined())

    // Queue and immediately abort 20 callers (exceeding MAX_PENDING_QUEUE_OPERATIONS = 16)
    // while slowBlocker is STILL blocked: every aborted caller must reject immediately and free its slot!
    for (let i = 0; i < 20; i++) {
      const ac = new AbortController()
      const p = mutexCtrl.execute(
        { command: 'queue_add', uri: `spotify:track:aborted${i}`, waitForUid: false },
        { signal: ac.signal }
      )
      ac.abort()
      await expect(p).rejects.toMatchObject({ name: 'AbortError' })
    }
    // Blocker is STILL running; a live caller should still be accepted without 429!
    const pLive = mutexCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:liveAfterAborts',
      waitForUid: false
    })
    releaseBlocker()
    await expect(pSlow).resolves.toEqual({ uid: null })
    await expect(pLive).resolves.toEqual({ uid: null })

    // 2. reset() detaches queueMutex and rejects queued waiters immediately even if the old
    //    blocker's fetch ignores AbortSignal, and lets new-generation commands proceed immediately
    const hungFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (body.command?.track?.uri === 'spotify:track:hungBlocker') {
        return new Promise<Response>(() => {
          // Intentionally never settles (ignores AbortSignal)
        })
      }
      return makeOkResponse()
    })
    const hungCtrl = new SpotifyCommandController(
      session,
      hungFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    const pHung = hungCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:hungBlocker',
      waitForUid: false
    })
    pHung.catch(() => {})
    const pQueuedBehindHung = hungCtrl.execute({
      command: 'queue_add',
      uri: 'spotify:track:behindHung',
      waitForUid: false
    })
    await vi.waitFor(() => expect(hungFetch).toHaveBeenCalledTimes(1))
    hungCtrl.reset()
    await expect(pQueuedBehindHung).rejects.toMatchObject({
      status: 503,
      code: 'session_not_ready'
    })
    // New generation runs immediately without waiting for the hung old-gen fetch!
    await expect(
      hungCtrl.execute({ command: 'queue_add', uri: 'spotify:track:newGenOk', waitForUid: false })
    ).resolves.toEqual({ uid: null })

    // 3. Partial-UID regeneration on set_queue (anchor UID regenerated, tail UID preserved)
    const partialStore = createMockStore(
      makeBaseState({
        queueRevision: 'rev-part-0',
        queueNextTracks: [
          {
            uri: 'spotify:track:dupP',
            uid: 'p-0',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          {
            uri: 'spotify:track:dupP',
            uid: 'p-1',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          {
            uri: 'spotify:track:dupP',
            uid: 'p-2',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          },
          {
            uri: 'spotify:track:tailQ',
            uid: 'p-tail',
            provider: 'queue',
            metadata: { is_queued: 'true' }
          }
        ]
      })
    )
    const partialFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (body.command?.endpoint === 'set_queue') {
        setTimeout(() => {
          // Regenerate p-0, p-1, new item, p-2 while preserving p-tail!
          const next = (body.command.next_tracks as ContextTrack[]).map((t, idx) => ({
            ...t,
            uid: t.uid === 'p-tail' ? 'p-tail' : `regen-${idx}`
          }))
          partialStore.setState({ queueRevision: 'rev-part-1', queueNextTracks: next })
        }, 5)
      }
      return makeOkResponse()
    })
    const partialCtrl = new SpotifyCommandController(
      session,
      partialFetch,
      partialStore,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      150,
      []
    )
    // Inserting dupP before p-2 places it at index 2 -> must pick regen-2 (NOT regen-0!)
    await expect(
      partialCtrl.execute({ command: 'queue_add', uri: 'spotify:track:dupP', beforeUid: 'p-2' })
    ).resolves.toEqual({ uid: 'regen-2' })

    // 4. 403 client-token rejection marks clientToken rejected and retries once cleanly
    const ctSession = new SpotifySessionStore()
    ctSession.setAccessToken('cmd-ct-access-1234567890', { source: 'api-token' })
    ctSession.setClientToken('stale-cmd-ctok-111111', { source: 'header' })
    const sentClientTokens: Array<string | undefined> = []
    let ctCalls = 0
    const ctFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      ctCalls += 1
      sentClientTokens.push((init?.headers as Record<string, string>)['client-token'])
      if (ctCalls === 1) {
        return makeOkResponse('{"error":"Invalid client-token"}', 403)
      }
      return makeOkResponse()
    })
    const ctCtrl = new SpotifyCommandController(
      ctSession,
      ctFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      500,
      60,
      []
    )
    await expect(ctCtrl.execute({ command: 'pause' })).resolves.toBeUndefined()
    expect(ctCalls).toBe(2)
    expect(sentClientTokens).toEqual(['stale-cmd-ctok-111111', undefined])
    expect(ctSession.getSnapshot().clientToken).toBeNull()

    // 5. tryRefreshClusterState skips doomed HTTP GET when accessToken is already expired
    let expNow = Date.now()
    const expSession = new SpotifySessionStore(
      () => 0,
      () => expNow
    )
    expSession.setAccessToken('exp-cluster-tok-111111', {
      source: 'api-token',
      expiresAtMs: expNow + 60_000,
      serverDateMs: expNow
    })
    const onExpRecover = vi.fn(() => true)
    expSession.setAuthRecoveryHandler(onExpRecover)
    let clusterCalls = 0
    const expFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'GET' && url.includes('/connect-state/v1/cluster')) {
        clusterCalls += 1
        return makeOkResponse('{}', 200)
      }
      // Advance session clock past expiry right after 200 OK so fallback cluster poll sees expired token
      expNow += 65_000
      return makeOkResponse()
    })
    const expCtrl = new SpotifyCommandController(
      expSession,
      expFetch,
      store,
      () => Date.now(),
      200,
      0,
      () => {},
      50,
      50,
      [10]
    )
    await expect(
      expCtrl.execute({ command: 'queue_add', uri: 'spotify:track:expClusterSkip' })
    ).resolves.toEqual({ uid: null })
    expect(clusterCalls).toBe(0)
    expect(onExpRecover).toHaveBeenCalledTimes(1)

    mutexCtrl.reset()
    hungCtrl.reset()
    partialCtrl.reset()
    ctCtrl.reset()
    expCtrl.reset()
  })
})
