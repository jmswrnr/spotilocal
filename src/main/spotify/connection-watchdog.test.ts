import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONNECT_ERROR_GRACE_MS,
  CONNECTION_GRACE_MS,
  DEALER_SILENT_TIMEOUT_MS,
  IDLE_RETURN_STATE_STALE_MS,
  LOCK_RELOAD_THRESHOLD_MS,
  LONG_IDLE_THRESHOLD_SEC,
  PAUSED_SILENCE_REFRESH_MS,
  POST_EVENT_SETTLE_MS,
  RECOVERY_BACKOFF_MS,
  SpotifyConnectionWatchdog,
  SpotifyPlaybackSnapshot,
  STALE_PLAYING_OVERRUN_MS,
  TIMER_STALL_THRESHOLD_MS,
  WATCHDOG_TICK_MS
} from './connection-watchdog'

const createHarness = (overrides?: Partial<SpotifyPlaybackSnapshot>) => {
  let online = true
  let idleSec = 0
  let onSpotifyPage = true
  let busy = false
  const snapshot: SpotifyPlaybackSnapshot = {
    isLoggedIn: true,
    isPlaying: false,
    positionMs: 0,
    durationMs: 0,
    playbackSpeed: 1,
    lastUpdatedAt: null,
    ...overrides
  }
  const recover = vi.fn()
  const watchdog = new SpotifyConnectionWatchdog({
    isOnline: () => online,
    getSystemIdleTime: () => idleSec,
    getPlaybackSnapshot: () => ({ ...snapshot }),
    isSpotifyPlayerPage: () => onSpotifyPage,
    isBusy: () => busy,
    recover
  })
  return {
    watchdog,
    recover,
    snapshot,
    setOnline: (value: boolean) => {
      online = value
    },
    setIdleSec: (value: number) => {
      idleSec = value
    },
    setOnSpotifyPage: (value: boolean) => {
      onSpotifyPage = value
    },
    setBusy: (value: boolean) => {
      busy = value
    }
  }
}

describe('SpotifyConnectionWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-09T12:00:00.000Z'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reloads after system resume and deduplicates immediate unlock-screen', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    watchdog.onSuspend()
    vi.advanceTimersByTime(5 * 60_000)
    watchdog.onResume()
    // Unlock arrives 1s after resume (common on macOS/Windows) — must NOT trigger a second reload
    vi.advanceTimersByTime(1_000)
    watchdog.onUnlockScreen()

    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'system-resume')

    // Even if unlock fires a few seconds after the resume reload completed, dedupe holds
    vi.advanceTimersByTime(5_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS + 1_000)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })

  it('defers resume recovery while offline and executes as soon as connectivity returns', () => {
    const { watchdog, recover, setOnline } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    setOnline(false)

    watchdog.onResume()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).not.toHaveBeenCalled()

    setOnline(true)
    watchdog.onNetworkOnline()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'system-resume')

    watchdog.stop()
  })

  it('reloads on unlock after a long lock (>= 60s) but skips reload on a short lock when healthy', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('ws')

    // Short lock (15s) while Dealer WS stays healthy -> no reload
    watchdog.onLockScreen()
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS + 500)
    expect(recover).not.toHaveBeenCalled()

    // Long lock (>= 60s) -> reloads cleanly on unlock
    watchdog.onLockScreen()
    vi.advanceTimersByTime(LOCK_RELOAD_THRESHOLD_MS + 5_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'screen-unlock')

    watchdog.stop()
  })

  it('skips scheduled unlock reload if Spotify already delivered fresh connect-state after unlock', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    watchdog.onLockScreen()
    vi.advanceTimersByTime(LOCK_RELOAD_THRESHOLD_MS + 10_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(500)
    watchdog.onConnectStateReceived('ws')
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).not.toHaveBeenCalled()

    watchdog.stop()
  })

  it('detects OS timer stalls (> 60s gap between ticks) even without powerMonitor resume', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)

    // Simulate OS freeze/App Nap by advancing system clock without firing intermediate ticks
    vi.setSystemTime(Date.now() + TIMER_STALL_THRESHOLD_MS + 15_000)
    watchdog.tick()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)

    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'timer-stall')

    watchdog.stop()
  })

  it('reloads when returning from long system idle if connect-state is stale, and skips if state was fresh', () => {
    const { watchdog, recover, setIdleSec } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('ws')

    // User idle for >= 10 minutes while Dealer WS keeps ponging
    setIdleSec(LONG_IDLE_THRESHOLD_SEC + 30)
    for (
      let elapsed = 0;
      elapsed < IDLE_RETURN_STATE_STALE_MS + WATCHDOG_TICK_MS;
      elapsed += WATCHDOG_TICK_MS
    ) {
      vi.advanceTimersByTime(WATCHDOG_TICK_MS)
      watchdog.onDealerActivity(1)
    }
    expect(recover).not.toHaveBeenCalled()

    // User returns to PC -> idle time drops to 0 -> triggers idle-return reload
    setIdleSec(0)
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'idle-return')

    // Simulate healthy reconnect + fresh state right before a second idle return -> must NOT reload
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    setIdleSec(LONG_IDLE_THRESHOLD_SEC + 60)
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('ws')
    setIdleSec(0)
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })

  it('reloads when Dealer WS disconnects past grace period, but tolerates transient reconnects and overlapping sockets', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    // Overlapping socket open (2) then old socket closes (1) -> still connected, no reload
    watchdog.onDealerOpen(2)
    watchdog.onDealerClose(1)
    vi.advanceTimersByTime(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    // Transient disconnect (10s < 20s grace) then reconnect + fresh connect-state -> no reload
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(10_000)
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')
    vi.advanceTimersByTime(CONNECTION_GRACE_MS)
    expect(recover).not.toHaveBeenCalled()

    // Prolonged disconnect (>= 20s) -> reloads right on the exact grace deadline
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(CONNECTION_GRACE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'dealer-disconnected')

    watchdog.stop()
  })

  it('reloads when Dealer WS goes silent (zombie socket without pong/activity) and escalates to login on consecutive failure', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Regular pongs keep watchdog quiet once initial connect-state has synced
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    expect(recover).not.toHaveBeenCalled()

    // Socket freezes (no close event, no pongs) for 120s -> Attempt 1 uses 'reload'
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-silent')

    // Reloaded page fails to sync connect-state or open Dealer WS -> Attempt 2 escalates to 'login' at RECOVERY_BACKOFF_MS[1] (30s)
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[1] - 1_000)
    expect(recover).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-bootstrap-timeout')

    // Attempt 3 respects backoff (RECOVERY_BACKOFF_MS[2] = 90s)
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[2] - 1_000)
    expect(recover).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1_000)
    expect(recover).toHaveBeenCalledTimes(3)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-bootstrap-timeout')

    // Once Dealer activity + connect-state resume, backoff resets and next recovery uses 'reload' again
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(4)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-silent')

    watchdog.stop()
  })

  it('reloads once when playing state overruns durationMs + 30s and does not loop if server returns same anchor', () => {
    const anchor = Date.now()
    const { watchdog, recover, snapshot } = createHarness({
      isPlaying: true,
      positionMs: 170_000,
      durationMs: 180_000,
      playbackSpeed: 1,
      lastUpdatedAt: anchor
    })
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('ws')

    // Track ends at +10s, overrun threshold is +40s total (10s remaining + 30s overrun).
    // Keep Dealer WS ponging to prove overrun detection works even on a ponging socket.
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    expect(recover).not.toHaveBeenCalled()

    vi.advanceTimersByTime(STALE_PLAYING_OVERRUN_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'playing-overrun')

    // Even if reloaded page still gets the exact same stuck anchor timestamp, do NOT loop
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(WATCHDOG_TICK_MS)
      watchdog.onDealerActivity(1)
    }
    expect(recover).toHaveBeenCalledTimes(1)

    // Once a NEW anchor arrives and ALSO overruns, overrun protection fires again
    snapshot.lastUpdatedAt = Date.now()
    snapshot.positionMs = 175_000
    watchdog.onConnectStateReceived('ws')
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(WATCHDOG_TICK_MS)
      watchdog.onDealerActivity(1)
    }
    expect(recover).toHaveBeenCalledTimes(2)

    watchdog.stop()
  })

  it('performs a silent hourly refresh when paused with zero updates, but never while playing a long track', () => {
    const start = Date.now()
    const { watchdog, recover, snapshot } = createHarness({
      isPlaying: true,
      positionMs: 0,
      durationMs: 3 * 60 * 60_000, // 3-hour podcast
      playbackSpeed: 1,
      lastUpdatedAt: start
    })
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('ws')

    // 70 minutes of healthy 3-hour podcast playback with regular pongs -> zero reloads
    for (let elapsed = 0; elapsed < PAUSED_SILENCE_REFRESH_MS + 10 * 60_000; elapsed += 30_000) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    expect(recover).not.toHaveBeenCalled()

    // Now pause playback and let 60 minutes pass silently with pongs -> one silent refresh
    snapshot.isPlaying = false
    watchdog.onConnectStateReceived('ws')
    for (let elapsed = 0; elapsed < PAUSED_SILENCE_REFRESH_MS; elapsed += 30_000) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'paused-idle-refresh')

    watchdog.stop()
  })

  it('recovers from main-frame did-fail-load via login (ignoring ERR_ABORTED and subframes) and never reloads while logged out or busy', () => {
    const { watchdog, recover, snapshot, setBusy, setOnSpotifyPage } = createHarness({
      isLoggedIn: null
    })
    watchdog.start()

    // ERR_ABORTED (-3) and subframe failures are ignored
    watchdog.onDidFailLoad(-3, true, 'https://accounts.spotify.com/login')
    watchdog.onDidFailLoad(-106, false, 'https://example.com/pixel')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    // Real main-frame load failure while offline at startup -> recovers via 'login'
    setOnSpotifyPage(false)
    watchdog.onDidFailLoad(-106, true, 'https://accounts.spotify.com/login')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('login', 'load-failed')

    // Never reloads while explicitly logged out (isLoggedIn === false)
    snapshot.isLoggedIn = false
    watchdog.onResume()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS + DEALER_SILENT_TIMEOUT_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    // Never reloads while busy (logging out / quitting)
    snapshot.isLoggedIn = true
    setBusy(true)
    watchdog.onResume()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS + DEALER_SILENT_TIMEOUT_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })

  it('H2: recovers offline login/logout load-failed when isLoggedIn is false once back online, while keeping other checks gated', () => {
    const { watchdog, recover, snapshot, setOnline, setOnSpotifyPage } = createHarness({
      isLoggedIn: false
    })
    watchdog.start()
    setOnSpotifyPage(false)

    // Without load failure, logged-out state never triggers resume/unlock/dealer/idle/overrun recovery
    watchdog.onResume()
    watchdog.onUnlockScreen()
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(
      POST_EVENT_SETTLE_MS + DEALER_SILENT_TIMEOUT_MS + PAUSED_SILENCE_REFRESH_MS
    )
    expect(recover).not.toHaveBeenCalled()

    // Offline did-fail-load during logout/login while isLoggedIn === false
    setOnline(false)
    watchdog.onDidFailLoad(-106, true, 'https://accounts.spotify.com/login')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS * 2)
    expect(recover).not.toHaveBeenCalled()

    // Connectivity returns -> recovers with mode 'login' even though isLoggedIn is still false
    setOnline(true)
    watchdog.onNetworkOnline()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('login', 'load-failed')

    // Successful load of Spotify login/player page clears hasMainFrameLoadFailed so it stops looping
    watchdog.onDidFinishLoad(true, true)
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[1] + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    // Also recovers via periodic tick when online returns without an explicit online event
    setOnline(false)
    watchdog.onDidFailLoad(-106, true, 'https://accounts.spotify.com/login')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    setOnline(true)
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'load-failed')
    expect(snapshot.isLoggedIn).toBe(false)

    watchdog.stop()
  })

  it('H3: backward wall-clock jumps do not wedge recovery backoff or disconnect timers while preserving forward timer-stall detection', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Trigger an initial recovery
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-disconnected')

    // Jump wall clock BACKWARD by 1 hour (e.g. NTP sync / manual clock fix)
    vi.setSystemTime(Date.now() - 3_600_000)

    // Advance monotonic timers past backoff + bootstrap timeout -> watchdog must NOT be wedged
    vi.advanceTimersByTime(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-bootstrap-timeout')

    // Forward wall-clock jump (sleep without intermediate ticks) still triggers timer-stall
    vi.setSystemTime(Date.now() + TIMER_STALL_THRESHOLD_MS + 10_000)
    watchdog.tick()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(3)
    expect(recover).toHaveBeenLastCalledWith('reload', 'timer-stall')

    watchdog.stop()
  })

  it('M2: HTTP connect-state without an open active Dealer WS does not reset consecutiveRecoveries, allowing escalation to login', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Attempt 1: Dealer goes silent -> recovers with 'reload'
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-silent')

    // Reloaded page fetches HTTP connect-state, but Dealer WS never opens
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDidFinishLoad(true, true)
    watchdog.onConnectStateReceived('http')

    // Attempt 2 must still escalate to 'login' (not get stuck in 'reload' loop)
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'dealer-silent')

    watchdog.stop()
  })

  it('M4: onRenderProcessGone clears pendingRecoveryReason, onDidStartNavigation resets stale dealerOpenCount, and onDidFinishLoad preserves early SPA Dealer sockets', () => {
    const { watchdog, recover, setOnline } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Arm an offline-deferred recovery, then crash renderer before going online
    setOnline(false)
    watchdog.onResume()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).not.toHaveBeenCalled()

    watchdog.onRenderProcessGone()
    setOnline(true)
    watchdog.onNetworkOnline()
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).not.toHaveBeenCalled()

    // Early SPA Dealer WS open/close before window.onload (`did-finish-load`) must NOT be wiped
    // by `onDidFinishLoad` (subframe loads are also ignored).
    watchdog.onDidStartNavigation(true, true, false)
    vi.advanceTimersByTime(1_000)
    watchdog.onDealerOpen(1)
    watchdog.onDidFinishLoad(true, false) // subframe: ignored
    watchdog.onDealerClose(0)
    watchdog.onDidFinishLoad(true, true) // onload arrives after early close: must preserve disconnect timer
    vi.advanceTimersByTime(CONNECTION_GRACE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-disconnected')

    // Fresh main-frame navigation (`onDidStartNavigation`, non-in-place) resets dealerOpenCount & dealerDisconnectedSince
    watchdog.onDealerOpen(2)
    watchdog.onConnectStateReceived('http')
    watchdog.onDealerClose(0)
    watchdog.onDidStartNavigation(true, true, true) // in-place SPA route change: ignored
    vi.advanceTimersByTime(CONNECTION_GRACE_MS - 1_000)
    watchdog.onDidStartNavigation(true, true, false) // full main-frame navigation: resets disconnect state
    vi.advanceTimersByTime(5_000)
    // Should NOT fire dealer-disconnected because dealerDisconnectedSince was cleared on navigation
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })

  it('C1-M1: onRenderProcessGone and onDidStartNavigation/onDidFinishLoad reset the dealer silence window so >2m uptime does not trigger immediate dealer-silent recovery', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Accumulate > 2 minutes of healthy uptime
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    expect(recover).not.toHaveBeenCalled()

    // Renderer crashes -> resets dealer silence window so subsequent ticks don't immediately fire dealer-silent
    watchdog.onRenderProcessGone()
    vi.advanceTimersByTime(WATCHDOG_TICK_MS * 3)
    expect(recover).not.toHaveBeenCalled()

    // Fresh main-frame Spotify load resets the dealer silence window (and once connect-state arrives, stays quiet until DEALER_SILENT_TIMEOUT_MS)
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDidFinishLoad(true, true)
    watchdog.onConnectStateReceived('http')
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS - WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    // Full DEALER_SILENT_TIMEOUT_MS with zero dealer activity after load DOES trigger dealer-silent
    vi.advanceTimersByTime(WATCHDOG_TICK_MS * 2)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'dealer-silent')

    watchdog.stop()
  })

  it('C1-M2: onResume counts wall-clock sleep toward recovery debounce when monotonicNow pauses during system sleep', () => {
    let monoMs = 0
    const recover = vi.fn()
    const watchdog = new SpotifyConnectionWatchdog({
      monotonicNow: () => monoMs,
      isOnline: () => true,
      getSystemIdleTime: () => 0,
      getPlaybackSnapshot: () => ({
        isLoggedIn: true,
        isPlaying: false,
        positionMs: 0,
        durationMs: 0,
        playbackSpeed: 0,
        lastUpdatedAt: null
      }),
      isSpotifyPlayerPage: () => true,
      isBusy: () => false,
      recover
    })

    const advance = (ms: number) => {
      monoMs += ms
      vi.advanceTimersByTime(ms)
    }

    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerClose(0)
    advance(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-disconnected')

    // 2s later (< RECOVERY_BACKOFF_MS[0]), system suspends for 10 minutes while monotonic clock pauses
    advance(2_000)
    watchdog.onSuspend()
    vi.setSystemTime(Date.now() + 10 * 60_000)
    watchdog.onResume()

    // Only 5s of monotonic time elapsed since prior recovery, but 10m of wall sleep elapsed
    advance(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('reload', 'system-resume')

    watchdog.stop()
  })

  it('[H2] handles timer-stall, lock+sleep+unlock, and no-suspend resume on paused macOS monotonic clocks without double-counting on ticking clocks', () => {
    // 1. Paused monotonic clock (macOS): timer-stall shortly after recovery must NOT be dropped by debounce
    {
      let monoMs = 0
      const recover = vi.fn()
      const watchdog = new SpotifyConnectionWatchdog({
        monotonicNow: () => monoMs,
        isOnline: () => true,
        getSystemIdleTime: () => 0,
        getPlaybackSnapshot: () => ({
          isLoggedIn: true,
          isPlaying: false,
          positionMs: 0,
          durationMs: 0,
          playbackSpeed: 0,
          lastUpdatedAt: null
        }),
        isSpotifyPlayerPage: () => true,
        isBusy: () => false,
        recover
      })
      const advanceAwake = (ms: number) => {
        monoMs += ms
        vi.advanceTimersByTime(ms)
      }

      watchdog.start()
      watchdog.onDealerOpen(1)
      watchdog.onDealerClose(0)
      advanceAwake(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
      expect(recover).toHaveBeenCalledTimes(1)

      // 2s later, Mac sleeps for 10m without powerMonitor suspend/resume events (mono pauses)
      advanceAwake(2_000)
      vi.setSystemTime(Date.now() + 10 * 60_000)
      watchdog.tick()
      advanceAwake(POST_EVENT_SETTLE_MS)
      expect(recover).toHaveBeenCalledTimes(2)
      expect(recover).toHaveBeenLastCalledWith('reload', 'timer-stall')

      // 2. lock-screen -> 5s awake -> 4h sleep (suspend) -> unlock-screen before/without resume
      watchdog.onDealerActivity(1)
      watchdog.onLockScreen()
      advanceAwake(5_000)
      watchdog.onSuspend()
      vi.setSystemTime(Date.now() + 4 * 60 * 60_000)
      watchdog.onUnlockScreen()
      advanceAwake(POST_EVENT_SETTLE_MS)
      expect(recover).toHaveBeenCalledTimes(3)
      expect(recover).toHaveBeenLastCalledWith('reload', 'screen-unlock')

      // 3. onResume() without prior onSuspend() shortly after a recovery still fires system-resume
      advanceAwake(2_000)
      vi.setSystemTime(Date.now() + 10 * 60_000)
      watchdog.onResume()
      advanceAwake(POST_EVENT_SETTLE_MS)
      expect(recover).toHaveBeenCalledTimes(4)
      expect(recover).toHaveBeenLastCalledWith('reload', 'system-resume')

      // 4. lock-screen -> 5s awake -> 10m sleep WITHOUT suspend -> unlock-screen absorbs stall
      //    and prevents a duplicate timer-stall on the next tick
      watchdog.onDealerActivity(1)
      watchdog.onLockScreen()
      advanceAwake(5_000)
      vi.setSystemTime(Date.now() + 10 * 60_000)
      watchdog.onUnlockScreen()
      advanceAwake(POST_EVENT_SETTLE_MS)
      expect(recover).toHaveBeenCalledTimes(5)
      expect(recover).toHaveBeenLastCalledWith('reload', 'screen-unlock')

      // Next periodic tick must NOT fire a duplicate timer-stall
      advanceAwake(WATCHDOG_TICK_MS)
      advanceAwake(POST_EVENT_SETTLE_MS)
      expect(recover).toHaveBeenCalledTimes(5)

      watchdog.stop()
    }

    // 5. Ticking monotonic clock (Windows/Linux): sleep must NOT be double-counted into lockDurationMs
    {
      let monoMs = 0
      const recover = vi.fn()
      const watchdog = new SpotifyConnectionWatchdog({
        monotonicNow: () => monoMs,
        isOnline: () => true,
        getSystemIdleTime: () => 0,
        getPlaybackSnapshot: () => ({
          isLoggedIn: true,
          isPlaying: false,
          positionMs: 0,
          durationMs: 0,
          playbackSpeed: 0,
          lastUpdatedAt: null
        }),
        isSpotifyPlayerPage: () => true,
        isBusy: () => false,
        recover
      })

      watchdog.start()
      watchdog.onDealerOpen(1)
      watchdog.onDealerActivity(1)
      watchdog.onConnectStateReceived('http')

      // Lock, suspend for 40s (both wall and monotonic advance 40s -> < 60s LOCK_RELOAD_THRESHOLD_MS)
      watchdog.onLockScreen()
      watchdog.onSuspend()
      monoMs += 40_000
      vi.setSystemTime(Date.now() + 40_000)
      watchdog.onUnlockScreen()

      // If sleep were double-counted (40s + 40s = 80s >= 60s), screen-unlock would wrongly fire
      monoMs += POST_EVENT_SETTLE_MS
      vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
      expect(recover).not.toHaveBeenCalled()

      watchdog.stop()
    }
  })

  it('[L4] unsolicited main-frame navigation resets the dealer silence window even without a preceding crash', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Advance close to DEALER_SILENT_TIMEOUT_MS, then unsolicited main-frame reload starts & finishes
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS - WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDidFinishLoad(true, true)
    watchdog.onConnectStateReceived('http')
    // Stale lastDealerActivityAt from before reload must not trigger immediate dealer-silent
    vi.advanceTimersByTime(WATCHDOG_TICK_MS * 2)
    expect(recover).not.toHaveBeenCalled()

    watchdog.stop()
  })

  it('unlatches isSuspended on timer stall or live traffic when OS drops powerMonitor resume', () => {
    // 1. Long sleep (> TIMER_STALL_THRESHOLD_MS) without powerMonitor resume or unlock-screen
    {
      const { watchdog, recover } = createHarness()
      watchdog.start()
      watchdog.onDealerOpen(1)
      watchdog.onDealerActivity(1)

      watchdog.onSuspend()
      vi.setSystemTime(Date.now() + TIMER_STALL_THRESHOLD_MS + 15_000)
      watchdog.tick()
      vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)

      expect(recover).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenLastCalledWith('reload', 'timer-stall')

      // Subsequent health checks remain active (watchdog is no longer permanently suspended)
      watchdog.onDealerClose(0)
      vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[1] + WATCHDOG_TICK_MS)
      expect(recover).toHaveBeenCalledTimes(2)
      expect(recover).toHaveBeenLastCalledWith('login', 'dealer-disconnected')

      watchdog.stop()
    }

    // 2. Short/cancelled sleep without resume: live Dealer activity clears isSuspended
    {
      const { watchdog, recover } = createHarness()
      watchdog.start()
      watchdog.onDealerOpen(1)
      watchdog.onDealerActivity(1)
      watchdog.onConnectStateReceived('http')

      watchdog.onSuspend()
      vi.advanceTimersByTime(10_000)
      watchdog.onDealerActivity(1)

      watchdog.onDealerClose(0)
      vi.advanceTimersByTime(CONNECTION_GRACE_MS + WATCHDOG_TICK_MS)
      expect(recover).toHaveBeenCalledTimes(1)
      expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-disconnected')

      watchdog.stop()
    }
  })

  it('recovers via connect-bootstrap-timeout when Dealer WS opens and pongs after reload or in-page reconnect without connect-state, and escalates to login', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // 1. In-page Dealer WS drop (< 20s grace) and reconnect (0 -> 1) where Connect fails to sync
    watchdog.onDealerClose(0, { code: 1006, wasClean: false })
    vi.advanceTimersByTime(5_000)
    watchdog.onDealerOpen(1)

    // Dealer keeps ponging before bootstrap timeout, zero connect-state -> fires right at CONNECTION_GRACE_MS (20s)
    vi.advanceTimersByTime(10_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(CONNECTION_GRACE_MS - 11_000)
    expect(recover).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1_000)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'connect-bootstrap-timeout')

    // 2. Post-reload Dealer opens and keeps ponging with still zero connect-state -> pongs must NOT reset consecutiveRecoveries,
    //    so Attempt 2 escalates to 'login' right when RECOVERY_BACKOFF_MS[1] (30s) expires.
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDealerOpen(1)
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[1] - 16_000)
    expect(recover).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-bootstrap-timeout')

    // 3. Once connect-state arrives with active Dealer WS, bootstrap state & backoff clear cleanly
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    expect(recover).toHaveBeenCalledTimes(2)

    watchdog.stop()
  })

  it('recovers after grace on sustained /connect-state/v1 errors (escalating directly to login on 401/403) while tolerating transient token rotation', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
    watchdog.onConnectStateReceived('http')

    // Transient 401 healed within grace window (< 8s) -> zero reloads
    watchdog.onConnectStateError(401, 'PUT')
    vi.advanceTimersByTime(5_000)
    watchdog.onConnectStateReceived('http')
    vi.advanceTimersByTime(CONNECT_ERROR_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    // Sustained 503 while Dealer WS keeps ponging -> Attempt 1 uses 'reload'
    watchdog.onConnectStateError(503, 'PUT')
    vi.advanceTimersByTime(10_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(CONNECT_ERROR_GRACE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'connect-state-error')

    // Healthy recovery resets consecutiveRecoveries to 0
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    // Sustained 401 (even if followed by a 503) -> escalates directly to 'login' on Attempt 1
    watchdog.onConnectStateError(401, 'PUT')
    watchdog.onConnectStateError(503, 'GET')
    vi.advanceTimersByTime(CONNECT_ERROR_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-state-error')

    watchdog.stop()
  })

  it('does not permanently deadlock playing-overrun when the recovery reload fails to receive connect-state while Dealer pongs', () => {
    const anchor = Date.now()
    const { watchdog, recover } = createHarness({
      isPlaying: true,
      positionMs: 170_000,
      durationMs: 180_000,
      playbackSpeed: 1,
      lastUpdatedAt: anchor
    })
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('ws')

    // First playing-overrun reload fires at duration + 30s
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(STALE_PLAYING_OVERRUN_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'playing-overrun')

    // Reloaded page opens Dealer WS and keeps ponging, but receives ZERO connect-state -> must NOT latch overrunRecoveredAnchorAt
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDealerOpen(1)
    vi.advanceTimersByTime(30_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(30_000)
    watchdog.onDealerActivity(1)
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'connect-bootstrap-timeout')

    watchdog.stop()
  })

  it('recovers from main-frame HTTP 5xx/429 errors and unresponsive renderers (cancelling if responsive returns)', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    // Unresponsive then responsive before delay -> no recovery
    watchdog.onUnresponsive()
    vi.advanceTimersByTime(CONNECTION_GRACE_MS / 2)
    watchdog.onResponsive()
    vi.advanceTimersByTime(CONNECTION_GRACE_MS)
    expect(recover).not.toHaveBeenCalled()

    // Sustained unresponsive -> escalates via 'login' to swap renderer process
    watchdog.onUnresponsive()
    vi.advanceTimersByTime(CONNECTION_GRACE_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('login', 'renderer-unresponsive')

    // Restore healthy baseline, then simulate main-frame HTTP 503 on open.spotify.com
    watchdog.onDidStartNavigation(true, true, false)
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    watchdog.onMainFrameHttpError(404, 'https://open.spotify.com/missing')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.onMainFrameHttpError(503, 'https://open.spotify.com/')
    vi.advanceTimersByTime(WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'load-failed')

    watchdog.stop()
  })

  it('requestAuthRecovery cancels pending delayedTimer, triggers auth-token-rejected recovery immediately, and coalesces duplicates', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onConnectStateReceived('http')

    // Arm a delayed recovery timer via onNetworkOnline
    watchdog.onNetworkOnline()

    // Explicit auth recovery triggers immediately (clearing any pending delayed timer)
    expect(watchdog.requestAuthRecovery()).toBe(true)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'auth-token-rejected')

    // Immediate duplicate call within debounce window is coalesced
    expect(watchdog.requestAuthRecovery()).toBe(false)
    expect(recover).toHaveBeenCalledTimes(1)

    // Pending delayed timer was cleared (no extra spurious recovery after settle window)
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS + 1_000)
    expect(recover).toHaveBeenCalledTimes(1)

    // Regression: requestAuthRecovery returning false (e.g. during backoff) must NOT
    // cancel a pending delayed recovery timer (such as system-resume).
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[0] - POST_EVENT_SETTLE_MS - 2_000)
    watchdog.onResume()
    expect(watchdog.requestAuthRecovery()).toBe(false)
    vi.advanceTimersByTime(POST_EVENT_SETTLE_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('reload', 'system-resume')

    watchdog.stop()
  })
})
