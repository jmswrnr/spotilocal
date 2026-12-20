export type SpotifyRecoveryMode = 'reload' | 'login'

export type SpotifyRecoveryReason =
  | 'system-resume'
  | 'screen-unlock'
  | 'timer-stall'
  | 'idle-return'
  | 'dealer-disconnected'
  | 'dealer-silent'
  | 'playing-overrun'
  | 'paused-idle-refresh'
  | 'load-failed'
  | 'pending-online'

export interface SpotifyPlaybackSnapshot {
  isLoggedIn: boolean | null
  isPlaying: boolean
  positionMs: number
  durationMs: number
  playbackSpeed: number
  lastUpdatedAt: number | null
}

export interface SpotifyConnectionWatchdogDeps {
  now?: () => number
  monotonicNow?: () => number
  isOnline: () => boolean
  getSystemIdleTime: () => number
  getPlaybackSnapshot: () => SpotifyPlaybackSnapshot
  isSpotifyPlayerPage: () => boolean
  isBusy: () => boolean
  recover: (mode: SpotifyRecoveryMode, reason: SpotifyRecoveryReason) => void | Promise<void>
  log?: {
    info: (message: string, detail?: unknown) => void
    warn: (message: string, detail?: unknown) => void
  }
}

export const WATCHDOG_TICK_MS = 15_000
export const TIMER_STALL_THRESHOLD_MS = 60_000
export const POST_WAKE_DELAY_MS = 3_000
export const POST_UNLOCK_DELAY_MS = 2_000
export const LOCK_RELOAD_THRESHOLD_MS = 60_000
export const LONG_IDLE_THRESHOLD_SEC = 10 * 60
export const IDLE_RETURN_STATE_STALE_MS = 2 * 60_000
export const DEALER_DISCONNECT_GRACE_MS = 30_000
export const DEALER_SILENT_TIMEOUT_MS = 120_000
export const STALE_PLAYING_OVERRUN_MS = 30_000
export const PAUSED_SILENCE_REFRESH_MS = 60 * 60_000
export const MIN_RECOVERY_DEBOUNCE_MS = 10_000
export const RECENT_RECOVERY_DEDUPE_MS = 30_000
export const RECOVERY_BACKOFF_MS = [10_000, 60_000, 180_000, 300_000, 900_000] as const

const CHROMIUM_ERR_ABORTED = -3

export class SpotifyConnectionWatchdog {
  private readonly now: () => number
  private readonly monotonicNow: () => number
  private readonly deps: SpotifyConnectionWatchdogDeps

  private startedAt: number
  private lastTickAt: number
  private lastTickMonoAt: number
  private intervalHandle: ReturnType<typeof setInterval> | null = null
  private delayedTimer: ReturnType<typeof setTimeout> | null = null
  private delayedReason: SpotifyRecoveryReason | null = null
  private delayedScheduledAt: number | null = null

  private isSuspended = false
  private suspendedWallAt: number | null = null
  private suspendedMonoAt: number | null = null
  private totalObservedSleepMs = 0
  private lockedAt: number | null = null
  private prevIdleSec = 0
  private wasLongIdle = false

  private dealerOpenCount = 0
  private dealerWindowStartAt: number
  private dealerDisconnectedSince: number | null = null
  private lastDealerActivityAt: number | null = null
  private lastConnectStateAt: number | null = null

  private hasMainFrameLoadFailed = false
  private pendingRecoveryReason: SpotifyRecoveryReason | null = null
  private loggedOfflineDeferral = false
  private lastRecoveryAt: number | null = null
  private consecutiveRecoveries = 0
  private overrunRecoveredAnchorAt: number | null = null

  constructor(deps: SpotifyConnectionWatchdogDeps) {
    this.deps = deps
    this.now = deps.now ?? (() => Date.now())
    this.monotonicNow = deps.monotonicNow ?? (() => performance.now())
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    const effNow = this.effectiveNow(monoNow)
    this.startedAt = effNow
    this.dealerWindowStartAt = effNow
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
  }

  private effectiveNow(rawMonoNow = this.monotonicNow()): number {
    return rawMonoNow + this.totalObservedSleepMs
  }

  private absorbUncountedSleep(
    refWall: number,
    refMono: number,
    wallNow: number,
    monoNow: number
  ): void {
    const wallDelta = Math.max(0, wallNow - refWall)
    const monoDelta = Math.max(0, monoNow - refMono)
    if (wallDelta > monoDelta) {
      this.totalObservedSleepMs += wallDelta - monoDelta
    }
  }

  start(): void {
    if (this.intervalHandle !== null) {
      return
    }
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    const effNow = this.effectiveNow(monoNow)
    this.startedAt = effNow
    this.dealerWindowStartAt = effNow
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
    this.intervalHandle = setInterval(() => this.tick(), WATCHDOG_TICK_MS)
    this.intervalHandle.unref?.()
  }

  stop(): void {
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle)
      this.intervalHandle = null
    }
    this.clearDelayedTimer()
  }

  onSuspend(): void {
    this.isSuspended = true
    this.clearDelayedTimer()
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
    this.suspendedWallAt = wallNow
    this.suspendedMonoAt = monoNow
  }

  onResume(): void {
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    this.isSuspended = false
    const refWall = this.suspendedWallAt ?? this.lastTickAt
    const refMono = this.suspendedMonoAt ?? this.lastTickMonoAt
    this.absorbUncountedSleep(refWall, refMono, wallNow, monoNow)
    this.suspendedWallAt = null
    this.suspendedMonoAt = null
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
    this.lockedAt = null
    this.wasLongIdle = false
    this.consecutiveRecoveries = 0
    this.overrunRecoveredAnchorAt = null
    this.scheduleDelayedRecovery(POST_WAKE_DELAY_MS, 'system-resume')
  }

  onLockScreen(): void {
    this.lockedAt = this.effectiveNow()
  }

  onUnlockScreen(): void {
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    this.isSuspended = false
    if (this.suspendedWallAt !== null && this.suspendedMonoAt !== null) {
      this.absorbUncountedSleep(this.suspendedWallAt, this.suspendedMonoAt, wallNow, monoNow)
      this.suspendedWallAt = null
      this.suspendedMonoAt = null
      this.lastTickAt = wallNow
      this.lastTickMonoAt = monoNow
    } else if (wallNow >= this.lastTickAt && wallNow - this.lastTickAt > TIMER_STALL_THRESHOLD_MS) {
      this.absorbUncountedSleep(this.lastTickAt, this.lastTickMonoAt, wallNow, monoNow)
      this.lastTickAt = wallNow
      this.lastTickMonoAt = monoNow
    }
    const now = this.effectiveNow(monoNow)
    const lockDurationMs = this.lockedAt !== null ? Math.max(0, now - this.lockedAt) : null
    this.lockedAt = null
    this.wasLongIdle = false

    // If a wake/resume reload just happened or is already queued, skip duplicating it.
    if (
      this.delayedReason === 'system-resume' ||
      this.delayedReason === 'timer-stall' ||
      (this.lastRecoveryAt !== null && now - this.lastRecoveryAt < RECENT_RECOVERY_DEDUPE_MS)
    ) {
      return
    }

    if (lockDurationMs === null || lockDurationMs >= LOCK_RELOAD_THRESHOLD_MS) {
      this.consecutiveRecoveries = 0
      this.overrunRecoveredAnchorAt = null
      this.scheduleDelayedRecovery(POST_UNLOCK_DELAY_MS, 'screen-unlock')
      return
    }

    // Short lock: run a health check shortly after unlock without forcing a reload if healthy.
    this.clearDelayedTimer()
    this.delayedTimer = setTimeout(() => {
      this.delayedTimer = null
      this.delayedReason = null
      this.delayedScheduledAt = null
      this.evaluateHealth()
    }, POST_UNLOCK_DELAY_MS)
    this.delayedTimer.unref?.()
  }

  onNetworkOnline(): void {
    if (this.pendingRecoveryReason !== null || this.hasMainFrameLoadFailed) {
      const reason =
        this.pendingRecoveryReason ??
        (this.hasMainFrameLoadFailed ? 'load-failed' : 'pending-online')
      this.consecutiveRecoveries = 0
      this.loggedOfflineDeferral = false
      this.scheduleDelayedRecovery(POST_UNLOCK_DELAY_MS, reason)
    }
  }

  onDidFailLoad(errorCode: number, isMainFrame: boolean, url?: string): void {
    if (!isMainFrame || errorCode === CHROMIUM_ERR_ABORTED) {
      return
    }
    this.hasMainFrameLoadFailed = true
    this.dealerOpenCount = 0
    this.pendingRecoveryReason = 'load-failed'
    this.deps.log?.warn(
      `Spotify main frame failed to load (code ${errorCode})${url ? `: ${url}` : ''}`
    )
  }

  onDidFinishLoad(isSpotifyPage: boolean, isMainFrame = true): void {
    if (!isMainFrame) {
      return
    }
    this.dealerOpenCount = 0
    this.dealerDisconnectedSince = null
    if (isSpotifyPage) {
      this.hasMainFrameLoadFailed = false
      this.dealerWindowStartAt = this.effectiveNow()
    }
  }

  onRenderProcessGone(): void {
    this.clearDelayedTimer()
    this.dealerOpenCount = 0
    this.dealerWindowStartAt = this.effectiveNow()
    this.dealerDisconnectedSince = null
    this.lastDealerActivityAt = null
    this.hasMainFrameLoadFailed = false
    this.pendingRecoveryReason = null
    this.loggedOfflineDeferral = false
  }

  onLogoutStart(): void {
    this.clearDelayedTimer()
    this.resetSessionTracking()
  }

  onLogoutEnd(): void {
    this.resetSessionTracking()
  }

  onDealerOpen(openCount: number): void {
    const now = this.effectiveNow()
    this.dealerOpenCount = Math.max(1, Math.floor(openCount) || 1)
    this.dealerDisconnectedSince = null
    this.lastDealerActivityAt = now
    if (
      this.pendingRecoveryReason === 'dealer-disconnected' ||
      this.pendingRecoveryReason === 'dealer-silent'
    ) {
      this.pendingRecoveryReason = null
      this.loggedOfflineDeferral = false
    }
  }

  private clearSuspendOnLiveTraffic(): void {
    if (!this.isSuspended) {
      return
    }
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    const refWall = this.suspendedWallAt ?? this.lastTickAt
    const refMono = this.suspendedMonoAt ?? this.lastTickMonoAt
    this.isSuspended = false
    this.absorbUncountedSleep(refWall, refMono, wallNow, monoNow)
    this.suspendedWallAt = null
    this.suspendedMonoAt = null
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
  }

  onDealerActivity(openCount: number): void {
    this.clearSuspendOnLiveTraffic()
    const now = this.effectiveNow()
    const normalized = Number.isFinite(openCount) ? Math.max(0, Math.floor(openCount)) : 1
    this.dealerOpenCount = normalized > 0 ? normalized : Math.max(1, this.dealerOpenCount)
    this.dealerDisconnectedSince = null
    this.lastDealerActivityAt = now
    this.consecutiveRecoveries = 0
    this.loggedOfflineDeferral = false
    if (
      this.pendingRecoveryReason === 'dealer-disconnected' ||
      this.pendingRecoveryReason === 'dealer-silent'
    ) {
      this.pendingRecoveryReason = null
    }
  }

  onDealerClose(openCount: number): void {
    const now = this.effectiveNow()
    const normalized = Number.isFinite(openCount) ? Math.max(0, Math.floor(openCount)) : 0
    this.dealerOpenCount = normalized
    if (this.dealerOpenCount === 0 && this.dealerDisconnectedSince === null) {
      this.dealerDisconnectedSince = now
    }
  }

  onConnectStateReceived(source: 'ws' | 'http'): void {
    this.clearSuspendOnLiveTraffic()
    const now = this.effectiveNow()
    this.lastConnectStateAt = now
    this.hasMainFrameLoadFailed = false
    this.loggedOfflineDeferral = false
    if (source === 'ws') {
      this.consecutiveRecoveries = 0
      this.lastDealerActivityAt = now
      this.dealerDisconnectedSince = null
    } else if (
      this.dealerOpenCount > 0 &&
      this.lastDealerActivityAt !== null &&
      now - this.lastDealerActivityAt < DEALER_SILENT_TIMEOUT_MS
    ) {
      this.consecutiveRecoveries = 0
    }

    // If Spotify already completed a fresh sync after a wake/unlock event before our grace timer
    // fired, skip the redundant reload.
    if (this.delayedReason && this.delayedScheduledAt !== null && now >= this.delayedScheduledAt) {
      const canCancelWake =
        source === 'http' &&
        (this.delayedReason === 'system-resume' ||
          this.delayedReason === 'timer-stall' ||
          this.delayedReason === 'screen-unlock')
      const canCancelUnlockWs = source === 'ws' && this.delayedReason === 'screen-unlock'
      if (canCancelWake || canCancelUnlockWs) {
        this.clearDelayedTimer()
      }
    }
  }

  tick(): void {
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    const elapsedSinceLastTick = wallNow >= this.lastTickAt ? wallNow - this.lastTickAt : 0
    const prevTickWall = this.lastTickAt
    const prevTickMono = this.lastTickMonoAt
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow

    if (this.deps.isBusy()) {
      return
    }

    if (this.isSuspended) {
      if (elapsedSinceLastTick > TIMER_STALL_THRESHOLD_MS) {
        this.isSuspended = false
        const refWall = this.suspendedWallAt ?? prevTickWall
        const refMono = this.suspendedMonoAt ?? prevTickMono
        this.absorbUncountedSleep(refWall, refMono, wallNow, monoNow)
        this.suspendedWallAt = null
        this.suspendedMonoAt = null
        this.wasLongIdle = false
        this.consecutiveRecoveries = 0
        this.overrunRecoveredAnchorAt = null
        this.scheduleDelayedRecovery(POST_WAKE_DELAY_MS, 'timer-stall')
      }
      return
    }

    if (elapsedSinceLastTick > TIMER_STALL_THRESHOLD_MS) {
      this.absorbUncountedSleep(prevTickWall, prevTickMono, wallNow, monoNow)
      this.wasLongIdle = false
      this.consecutiveRecoveries = 0
      this.overrunRecoveredAnchorAt = null
      this.scheduleDelayedRecovery(POST_WAKE_DELAY_MS, 'timer-stall')
      return
    }

    this.checkIdleReturn(this.effectiveNow(monoNow))
    this.evaluateHealth()
  }

  private resetSessionTracking(): void {
    const wallNow = this.now()
    const monoNow = this.monotonicNow()
    const effNow = this.effectiveNow(monoNow)
    this.startedAt = effNow
    this.dealerWindowStartAt = effNow
    this.lastTickAt = wallNow
    this.lastTickMonoAt = monoNow
    this.isSuspended = false
    this.suspendedWallAt = null
    this.suspendedMonoAt = null
    this.lockedAt = null
    this.wasLongIdle = false
    this.dealerOpenCount = 0
    this.dealerDisconnectedSince = null
    this.lastDealerActivityAt = null
    this.lastConnectStateAt = null
    this.hasMainFrameLoadFailed = false
    this.pendingRecoveryReason = null
    this.loggedOfflineDeferral = false
    this.lastRecoveryAt = null
    this.consecutiveRecoveries = 0
    this.overrunRecoveredAnchorAt = null
  }

  private clearDelayedTimer(): void {
    if (this.delayedTimer !== null) {
      clearTimeout(this.delayedTimer)
      this.delayedTimer = null
    }
    this.delayedReason = null
    this.delayedScheduledAt = null
  }

  private scheduleDelayedRecovery(delayMs: number, reason: SpotifyRecoveryReason): void {
    this.clearDelayedTimer()
    this.delayedReason = reason
    this.delayedScheduledAt = this.effectiveNow()
    this.delayedTimer = setTimeout(() => {
      const activeReason = this.delayedReason ?? reason
      this.delayedTimer = null
      this.delayedReason = null
      this.delayedScheduledAt = null
      this.tryRecover(activeReason)
    }, delayMs)
    this.delayedTimer.unref?.()
  }

  private safeGetSystemIdleTime(): number {
    try {
      const idle = this.deps.getSystemIdleTime()
      return typeof idle === 'number' && Number.isFinite(idle) && idle >= 0 ? idle : 0
    } catch {
      return 0
    }
  }

  private checkIdleReturn(t: number): void {
    const idleSec = this.safeGetSystemIdleTime()
    if (idleSec >= LONG_IDLE_THRESHOLD_SEC) {
      this.wasLongIdle = true
    } else if (this.wasLongIdle && idleSec < this.prevIdleSec) {
      this.wasLongIdle = false
      const snapshot = this.deps.getPlaybackSnapshot()
      const recentlyRecovered =
        this.lastRecoveryAt !== null && t - this.lastRecoveryAt < RECENT_RECOVERY_DEDUPE_MS
      const stateQuiet =
        this.lastConnectStateAt === null ||
        t - this.lastConnectStateAt >= IDLE_RETURN_STATE_STALE_MS
      if (snapshot.isLoggedIn === true && !recentlyRecovered && !this.delayedTimer && stateQuiet) {
        this.consecutiveRecoveries = 0
        this.overrunRecoveredAnchorAt = null
        this.tryRecover('idle-return')
      }
    }
    this.prevIdleSec = idleSec
  }

  private evaluateHealth(): void {
    if (this.isSuspended || this.deps.isBusy() || this.delayedTimer !== null) {
      return
    }
    const wallNow = this.now()
    const now = this.effectiveNow()
    const snapshot = this.deps.getPlaybackSnapshot()

    if (snapshot.isLoggedIn === false) {
      if (this.hasMainFrameLoadFailed) {
        this.tryRecover('load-failed')
        return
      }
      this.pendingRecoveryReason = null
      this.loggedOfflineDeferral = false
      return
    }

    if (this.pendingRecoveryReason !== null && this.deps.isOnline()) {
      this.tryRecover(this.pendingRecoveryReason)
      return
    }

    if (this.hasMainFrameLoadFailed) {
      this.tryRecover('load-failed')
      return
    }

    if (snapshot.isLoggedIn !== true) {
      return
    }

    // 1. Dealer WebSocket disconnected and failed to reconnect within grace period.
    if (
      this.dealerDisconnectedSince !== null &&
      this.dealerOpenCount === 0 &&
      now - this.dealerDisconnectedSince >= DEALER_DISCONNECT_GRACE_MS
    ) {
      this.tryRecover('dealer-disconnected')
      return
    }

    // 2. Dealer WebSocket silent (no pong or message frames received — half-open or frozen).
    const dealerRef =
      this.lastDealerActivityAt !== null
        ? Math.max(this.lastDealerActivityAt, this.dealerWindowStartAt)
        : this.dealerWindowStartAt
    if (now - dealerRef >= DEALER_SILENT_TIMEOUT_MS) {
      this.tryRecover('dealer-silent')
      return
    }

    // 3. Playback says `isPlaying: true` well past the end of the track with no update.
    if (
      snapshot.isPlaying &&
      snapshot.durationMs > 0 &&
      snapshot.playbackSpeed > 0 &&
      snapshot.lastUpdatedAt !== null &&
      this.overrunRecoveredAnchorAt !== snapshot.lastUpdatedAt
    ) {
      const elapsedSinceAnchor = Math.max(0, wallNow - snapshot.lastUpdatedAt)
      const estimatedPosition = snapshot.positionMs + elapsedSinceAnchor * snapshot.playbackSpeed
      const sinceLastConnect =
        this.lastConnectStateAt !== null ? now - this.lastConnectStateAt : elapsedSinceAnchor
      if (
        estimatedPosition > snapshot.durationMs + STALE_PLAYING_OVERRUN_MS &&
        sinceLastConnect >= STALE_PLAYING_OVERRUN_MS
      ) {
        if (this.tryRecover('playing-overrun')) {
          this.overrunRecoveredAnchorAt = snapshot.lastUpdatedAt
        }
        return
      }
    }

    // 4. Long silent pause refresh so Spotify Connect does not silently evict the hidden session.
    const baseQuietRef = this.lastConnectStateAt ?? this.startedAt
    const quietRef =
      this.lastRecoveryAt !== null ? Math.max(baseQuietRef, this.lastRecoveryAt) : baseQuietRef
    if (!snapshot.isPlaying && now - quietRef >= PAUSED_SILENCE_REFRESH_MS) {
      this.tryRecover('paused-idle-refresh')
    }
  }

  private tryRecover(reason: SpotifyRecoveryReason): boolean {
    if (this.isSuspended || this.deps.isBusy()) {
      return false
    }
    const snapshot = this.deps.getPlaybackSnapshot()
    const isLoadFailedRecovery =
      this.hasMainFrameLoadFailed && (reason === 'load-failed' || reason === 'pending-online')
    if (snapshot.isLoggedIn === false && !isLoadFailedRecovery) {
      this.pendingRecoveryReason = null
      this.loggedOfflineDeferral = false
      return false
    }
    if (snapshot.isLoggedIn === null && !this.hasMainFrameLoadFailed) {
      return false
    }

    if (!this.deps.isOnline()) {
      this.pendingRecoveryReason = reason
      if (!this.loggedOfflineDeferral) {
        this.loggedOfflineDeferral = true
        this.deps.log?.info(`Deferring Spotify recovery (${reason}) while offline`)
      }
      return false
    }

    const now = this.effectiveNow()
    const backoffIndex = Math.min(this.consecutiveRecoveries, RECOVERY_BACKOFF_MS.length - 1)
    const minWaitMs = Math.max(MIN_RECOVERY_DEBOUNCE_MS, RECOVERY_BACKOFF_MS[backoffIndex])
    if (this.lastRecoveryAt !== null && now - this.lastRecoveryAt < minWaitMs) {
      return false
    }

    const mode: SpotifyRecoveryMode =
      !this.deps.isSpotifyPlayerPage() ||
      this.hasMainFrameLoadFailed ||
      this.consecutiveRecoveries >= 1
        ? 'login'
        : 'reload'

    this.pendingRecoveryReason = null
    this.loggedOfflineDeferral = false
    this.hasMainFrameLoadFailed = false
    this.lastRecoveryAt = now
    this.dealerWindowStartAt = now
    this.consecutiveRecoveries += 1
    this.dealerOpenCount = 0
    this.dealerDisconnectedSince = null
    this.lastDealerActivityAt = null

    this.deps.log?.info(`Recovering Spotify player via ${mode} (reason: ${reason})`)
    void Promise.resolve(this.deps.recover(mode, reason)).catch((error) => {
      this.deps.log?.warn(`Spotify recovery (${mode}/${reason}) failed`, error)
    })
    return true
  }
}
