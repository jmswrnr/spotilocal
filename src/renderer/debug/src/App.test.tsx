import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  SPOTILOCAL_SCHEMA_VERSION,
  type SpotilocalConnectDevice,
  type SpotilocalHealthResponse,
  type SpotilocalState
} from '@spotilocal/client'
import App, { deriveDebugControlState } from './App'

const makeHealth = (
  overrides: Partial<SpotilocalHealthResponse> = {}
): SpotilocalHealthResponse => ({
  ok: true,
  version: '1.0.0',
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isLoggedIn: true,
  isPlaying: false,
  capabilities: {
    extraMetadata: false,
    passiveLyrics: true,
    playbackControl: true,
    search: true,
    lookup: true
  },
  ...overrides
})

const makeState = (overrides: Partial<SpotilocalState> = {}): SpotilocalState => ({
  schemaVersion: SPOTILOCAL_SCHEMA_VERSION,
  isPlaying: false,
  isTransitionPreview: false,
  shuffleMode: 'off',
  repeatMode: 'off',
  restrictions: {
    disallowSeeking: false,
    disallowTogglingShuffle: false,
    disallowSmartShuffle: false,
    disallowTogglingRepeatContext: false,
    disallowTogglingRepeatTrack: false,
    disallowAddToQueue: false,
    disallowSetQueue: false
  },
  positionMs: 0,
  durationMs: 0,
  playbackSpeed: 0,
  lastUpdatedAt: null,
  context: null,
  device: null,
  devices: [],
  current: null,
  transition: null,
  queue: [],
  previous: [],
  ...overrides
})

const idleSpeaker: SpotilocalConnectDevice = {
  id: 'dev-1',
  name: 'Living Room',
  type: 'speaker',
  volume: 0.4,
  supportsVolume: true,
  isActive: false,
  isRestricted: false
}

const fixedPhone: SpotilocalConnectDevice = {
  id: 'abcdef1234567890',
  name: 'iPhone',
  type: 'smartphone',
  volume: null,
  supportsVolume: false,
  isActive: false,
  isRestricted: false
}

const restrictedCar: SpotilocalConnectDevice = {
  id: 'dev-car-999',
  name: 'Car Audio',
  type: 'automobile',
  volume: null,
  supportsVolume: false,
  isActive: false,
  isRestricted: true
}

describe('Debug widget device picker & control gates', () => {
  it('keeps the device picker unlocked while idle (device: null) when playback control is enabled and gates per-device actions accurately', () => {
    const idleState = makeState({
      device: null,
      devices: [idleSpeaker, fixedPhone, restrictedCar]
    })
    const health = makeHealth()

    // 1. Idle with no target selected: device picker is unlocked, active-only controls stay locked
    const idleDerived = deriveDebugControlState(idleState, health, '')
    expect(idleDerived.canControlDevices).toBe(true)
    expect(idleDerived.canControl).toBe(false)
    expect(idleDerived.canTargetPlay).toBe(false)
    expect(idleDerived.canControlVolume).toBe(false)
    expect(idleDerived.deviceLockReason).toBeNull()
    expect(idleDerived.controlLockReason).toBe('No active Spotify Connect device')

    // 2. Selecting an unrestricted idle speaker unlocks Play/Resume/TogglePlay AND Volume
    const speakerTarget = deriveDebugControlState(idleState, health, idleSpeaker.id)
    expect(speakerTarget.effectiveTargetDevice?.id).toBe(idleSpeaker.id)
    expect(speakerTarget.canTargetPlay).toBe(true)
    expect(speakerTarget.canControlVolume).toBe(true)
    expect(speakerTarget.canControl).toBe(false)

    // 3. Selecting a fixed-volume idle device unlocks Play/Resume/TogglePlay but disables Volume
    const phoneTarget = deriveDebugControlState(idleState, health, fixedPhone.id)
    expect(phoneTarget.effectiveTargetDevice?.id).toBe(fixedPhone.id)
    expect(phoneTarget.canTargetPlay).toBe(true)
    expect(phoneTarget.canControlVolume).toBe(false)

    // 4. Restricted or disconnected target IDs are ignored (fall back to no effective target)
    expect(
      deriveDebugControlState(idleState, health, restrictedCar.id).effectiveTargetDevice
    ).toBeNull()
    expect(
      deriveDebugControlState(idleState, health, 'dev-disconnected').effectiveTargetDevice
    ).toBeNull()

    // 5. Disabling playback control or logging out locks device controls and clears effective target
    const disabledCaps = makeHealth({
      capabilities: {
        extraMetadata: false,
        passiveLyrics: true,
        playbackControl: false,
        search: false,
        lookup: false
      }
    })
    const disabledDerived = deriveDebugControlState(idleState, disabledCaps, idleSpeaker.id)
    expect(disabledDerived.canControlDevices).toBe(false)
    expect(disabledDerived.effectiveTargetDevice).toBeNull()
    expect(disabledDerived.deviceLockReason).toBe('Enable "Allow playback control" in Preferences')
    expect(disabledDerived.searchLockReason).toBe('Enable "Allow catalog search" in Preferences')

    const loggedOutDerived = deriveDebugControlState(
      idleState,
      makeHealth({ isLoggedIn: false }),
      idleSpeaker.id
    )
    expect(loggedOutDerived.canControlDevices).toBe(false)
    expect(loggedOutDerived.deviceLockReason).toBe('Not logged in to Spotify')
  })

  it('renders live device picker rows, short vs long ID formatting, restricted disabling, and opted-out/locked notices', () => {
    const idleState = makeState({
      device: null,
      devices: [idleSpeaker, fixedPhone, restrictedCar]
    })
    const health = makeHealth()

    const html = renderToStaticMarkup(<App initialState={idleState} initialHealth={health} />)
    expect(html).toContain('title="Catalog search enabled"')
    expect(html).toContain('Devices (3)')
    expect(html).toContain('Living Room')
    expect(html).toContain('Vol 40%')
    expect(html).toContain('Fixed vol')
    // Short ID renders without ellipsis; long ID truncates to 8 chars + ellipsis
    expect(html).toContain('Vol 40% · dev-1</div>')
    expect(html).toContain('Fixed vol · abcdef12…</div>')
    // Unrestricted idle devices have enabled Switch/Play/Pause buttons; restricted device disables them
    expect(html).toContain('title="Transfer playback (preserve play/pause state)">Switch</button>')
    expect(html).toContain(
      'disabled="" title="Device is restricted from remote control">Switch</button>'
    )
    expect(html).toContain(
      '<option value="dev-car-999" disabled="">Target: Car Audio (restricted)</option>'
    )

    // Selecting an idle speaker shows Target header and unlocks Resume & Volume
    const targetedHtml = renderToStaticMarkup(
      <App
        initialState={idleState}
        initialHealth={health}
        initialSelectedDeviceId={idleSpeaker.id}
      />
    )
    expect(targetedHtml).toContain('Target: Living Room')
    expect(targetedHtml).toContain('title="Resume on Living Room">Resume</button>')
    expect(targetedHtml).toContain('title="Adjust volume on Living Room"')

    // Opted out of devices in WS Options hides device list cleanly
    const optedOutHtml = renderToStaticMarkup(
      <App
        initialState={makeState({ devices: undefined })}
        initialHealth={health}
        initialIncludeDevices={false}
      />
    )
    expect(optedOutHtml).toContain('Opted out in WS Options')
    expect(optedOutHtml).not.toContain('device-list')

    // Playback control disabled hides device list and surfaces lock note
    const lockedHtml = renderToStaticMarkup(
      <App
        initialState={makeState({ devices: [] })}
        initialHealth={makeHealth({
          capabilities: {
            extraMetadata: false,
            passiveLyrics: true,
            playbackControl: false,
            search: false,
            lookup: false
          }
        })}
      />
    )
    expect(lockedHtml).toContain('Enable &quot;Allow playback control&quot; in Preferences')
    expect(lockedHtml).toContain('title="Catalog search disabled in Preferences"')
    expect(lockedHtml).not.toContain('device-list')
  })

  it('derives isTargetPlaying and primary transport label/tooltip accurately when targeting an inactive device vs active playing device', () => {
    const activePhone: SpotilocalConnectDevice = {
      ...fixedPhone,
      isActive: true
    }
    const playingState = makeState({
      isPlaying: true,
      device: {
        name: activePhone.name,
        type: activePhone.type,
        volume: activePhone.volume,
        supportsVolume: activePhone.supportsVolume,
        isRestricted: activePhone.isRestricted
      },
      devices: [activePhone, idleSpeaker, restrictedCar]
    })
    const health = makeHealth()

    // 1. Default active target while playing -> Pause
    expect(deriveDebugControlState(playingState, health, '').isTargetPlaying).toBe(true)
    const defaultActiveHtml = renderToStaticMarkup(
      <App initialState={playingState} initialHealth={health} />
    )
    expect(defaultActiveHtml).toContain('class="primary" title="Toggle play/pause">Pause</button>')

    // 2. Explicitly targeting the active playing device -> Pause
    expect(deriveDebugControlState(playingState, health, activePhone.id).isTargetPlaying).toBe(true)
    const explicitActiveHtml = renderToStaticMarkup(
      <App
        initialState={playingState}
        initialHealth={health}
        initialSelectedDeviceId={activePhone.id}
      />
    )
    expect(explicitActiveHtml).toContain(
      'class="primary" title="Toggle play/pause on iPhone">Pause</button>'
    )

    // 3. Targeting an inactive device while another device IS playing -> Play (transfer & play)
    expect(deriveDebugControlState(playingState, health, idleSpeaker.id).isTargetPlaying).toBe(
      false
    )
    const inactiveTargetHtml = renderToStaticMarkup(
      <App
        initialState={playingState}
        initialHealth={health}
        initialSelectedDeviceId={idleSpeaker.id}
      />
    )
    expect(inactiveTargetHtml).toContain(
      'class="primary" title="Transfer and play on Living Room">Play</button>'
    )

    // 4. Targeting the active device while paused -> Play
    const pausedState = makeState({
      ...playingState,
      isPlaying: false
    })
    expect(deriveDebugControlState(pausedState, health, activePhone.id).isTargetPlaying).toBe(false)
    const pausedActiveHtml = renderToStaticMarkup(
      <App
        initialState={pausedState}
        initialHealth={health}
        initialSelectedDeviceId={activePhone.id}
      />
    )
    expect(pausedActiveHtml).toContain(
      'class="primary" title="Toggle play/pause on iPhone">Play</button>'
    )

    // 5. Targeting an inactive device while idle (no active device) -> Play (wake & play)
    const idleState = makeState({
      isPlaying: false,
      device: null,
      devices: [idleSpeaker, fixedPhone]
    })
    expect(deriveDebugControlState(idleState, health, idleSpeaker.id).isTargetPlaying).toBe(false)
    const idleTargetHtml = renderToStaticMarkup(
      <App
        initialState={idleState}
        initialHealth={health}
        initialSelectedDeviceId={idleSpeaker.id}
      />
    )
    expect(idleTargetHtml).toContain(
      'class="primary" title="Wake and play on Living Room">Play</button>'
    )

    // 6. Idle snapshot with stale isPlaying: true and no selected device -> isTargetPlaying stays false (disabled Play, never Pause)
    const staleIdleState = makeState({
      isPlaying: true,
      device: null,
      devices: [idleSpeaker]
    })
    expect(deriveDebugControlState(staleIdleState, health, '').isTargetPlaying).toBe(false)
    const staleIdleHtml = renderToStaticMarkup(
      <App initialState={staleIdleState} initialHealth={health} />
    )
    expect(staleIdleHtml).toContain(
      'class="primary" disabled="" title="No active device — pick a device below">Play</button>'
    )

    // 7. Opting out of devices (includeDevices: false) ignores stale state.devices and clears hidden target immediately
    const optedOutDerived = deriveDebugControlState(playingState, health, idleSpeaker.id, false)
    expect(optedOutDerived.devices).toEqual([])
    expect(optedOutDerived.effectiveTargetDevice).toBeNull()
    expect(optedOutDerived.isTargetPlaying).toBe(true)
    const optedOutTargetedHtml = renderToStaticMarkup(
      <App
        initialState={playingState}
        initialHealth={health}
        initialSelectedDeviceId={idleSpeaker.id}
        initialIncludeDevices={false}
      />
    )
    expect(optedOutTargetedHtml).toContain('Opted out in WS Options')
    expect(optedOutTargetedHtml).toContain(
      'class="primary" title="Toggle play/pause">Pause</button>'
    )
    expect(optedOutTargetedHtml).not.toContain('Transfer and play on Living Room')
  })
})
