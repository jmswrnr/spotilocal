import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEALER_DISCONNECT_GRACE_MS,
  DEALER_SILENT_TIMEOUT_MS,
  IDLE_RETURN_STATE_STALE_MS,
  LOCK_RELOAD_THRESHOLD_MS,
  LONG_IDLE_THRESHOLD_SEC,
  PAUSED_SILENCE_REFRESH_MS,
  POST_UNLOCK_DELAY_MS,
  POST_WAKE_DELAY_MS,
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

    vi.advanceTimersByTime(POST_WAKE_DELAY_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'system-resume')

    // Even if unlock fires a few seconds after the resume reload completed, dedupe holds
    vi.advanceTimersByTime(5_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(POST_UNLOCK_DELAY_MS + 1_000)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })

  it('defers resume recovery while offline and executes as soon as connectivity returns', () => {
    const { watchdog, recover, setOnline } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    setOnline(false)

    watchdog.onResume()
    vi.advanceTimersByTime(POST_WAKE_DELAY_MS)
    expect(recover).not.toHaveBeenCalled()

    setOnline(true)
    watchdog.onNetworkOnline()
    vi.advanceTimersByTime(POST_UNLOCK_DELAY_MS)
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
    vi.advanceTimersByTime(POST_UNLOCK_DELAY_MS + 500)
    expect(recover).not.toHaveBeenCalled()

    // Long lock (>= 60s) -> reloads cleanly on unlock
    watchdog.onLockScreen()
    vi.advanceTimersByTime(LOCK_RELOAD_THRESHOLD_MS + 5_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(POST_UNLOCK_DELAY_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'screen-unlock')

    watchdog.stop()
  })

  it('skips scheduled unlock reload if Spotify already delivered fresh connect-state after unlock', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)

    watchdog.onLockScreen()
    vi.advanceTimersByTime(LOCK_RELOAD_THRESHOLD_MS + 10_000)
    watchdog.onUnlockScreen()
    vi.advanceTimersByTime(500)
    watchdog.onConnectStateReceived('ws')
    vi.advanceTimersByTime(POST_UNLOCK_DELAY_MS)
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
    vi.advanceTimersByTime(POST_WAKE_DELAY_MS)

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

    // Overlapping socket open (2) then old socket closes (1) -> still connected, no reload
    watchdog.onDealerOpen(2)
    watchdog.onDealerClose(1)
    vi.advanceTimersByTime(DEALER_DISCONNECT_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).not.toHaveBeenCalled()

    // Transient disconnect (15s) then reconnect -> no reload
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(15_000)
    watchdog.onDealerOpen(1)
    vi.advanceTimersByTime(DEALER_DISCONNECT_GRACE_MS)
    expect(recover).not.toHaveBeenCalled()

    // Prolonged disconnect (>= 30s) -> reloads
    watchdog.onDealerClose(0)
    vi.advanceTimersByTime(DEALER_DISCONNECT_GRACE_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenCalledWith('reload', 'dealer-disconnected')

    watchdog.stop()
  })

  it('reloads when Dealer WS goes silent (zombie socket without pong/activity) and escalates to login on consecutive failure', () => {
    const { watchdog, recover } = createHarness()
    watchdog.start()
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)

    // Regular pongs keep watchdog quiet
    for (let i = 0; i < 6; i++) {
      vi.advanceTimersByTime(30_000)
      watchdog.onDealerActivity(1)
    }
    expect(recover).not.toHaveBeenCalled()

    // Socket freezes (no close event, no pongs) for 120s -> Attempt 1 uses 'reload'
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(1)
    expect(recover).toHaveBeenLastCalledWith('reload', 'dealer-silent')

    // Reloaded page fails to open Dealer WS (e.g. expired session cookie) -> Attempt 2 escalates to 'login'
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    expect(recover).toHaveBeenLastCalledWith('login', 'dealer-silent')

    // Attempt 3 respects backoff (180s > 120s)
    vi.advanceTimersByTime(DEALER_SILENT_TIMEOUT_MS + WATCHDOG_TICK_MS)
    expect(recover).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(RECOVERY_BACKOFF_MS[2])
    expect(recover).toHaveBeenCalledTimes(3)
    expect(recover).toHaveBeenLastCalledWith('login', 'dealer-silent')

    // Once Dealer activity resumes, backoff resets and next recovery uses 'reload' again
    watchdog.onDealerOpen(1)
    watchdog.onDealerActivity(1)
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
    vi.advanceTimersByTime(POST_WAKE_DELAY_MS + DEALER_SILENT_TIMEOUT_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    // Never reloads while busy (logging out / quitting)
    snapshot.isLoggedIn = true
    setBusy(true)
    watchdog.onResume()
    vi.advanceTimersByTime(POST_WAKE_DELAY_MS + DEALER_SILENT_TIMEOUT_MS)
    expect(recover).toHaveBeenCalledTimes(1)

    watchdog.stop()
  })
})
