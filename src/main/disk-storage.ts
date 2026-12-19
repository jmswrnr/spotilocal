import { UserSettings } from '@shared/types/state'
import Store from 'electron-store'
import { logger } from './logger'

type SettingsDiskStoreLike = {
  store: Partial<UserSettings>
  flush: () => boolean
}

const RETRY_DELAYS_MS = [250, 1000, 3000]

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

const createSettingsDiskStore = (): SettingsDiskStoreLike => {
  const tryCreateStore = (): Store<Partial<UserSettings>> | null => {
    try {
      return new Store<Partial<UserSettings>>({
        name: 'settings',
        clearInvalidConfig: true
      })
    } catch (error) {
      logger.error('settings', 'Failed to load settings.json; falling back to defaults', error)
      return null
    }
  }

  let backingStore = tryCreateStore()
  let fallback: Partial<UserSettings> = {}
  let hasInMemoryOverride = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }

  const tryPersist = (value: Partial<UserSettings>): boolean => {
    if (!backingStore) {
      backingStore = tryCreateStore()
    }
    if (!backingStore) {
      return false
    }
    try {
      backingStore.store = { ...value }
      hasInMemoryOverride = false
      retryAttempt = 0
      clearRetryTimer()
      return true
    } catch (error) {
      logger.error('settings', 'Failed to persist settings.json; keeping in-memory state', error)
      return false
    }
  }

  const scheduleRetry = () => {
    clearRetryTimer()
    if (retryAttempt >= RETRY_DELAYS_MS.length) {
      return
    }
    const delay = RETRY_DELAYS_MS[retryAttempt]
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!hasInMemoryOverride) {
        return
      }
      if (!tryPersist(fallback)) {
        scheduleRetry()
      }
    }, delay)
    retryTimer.unref?.()
  }

  return {
    get store() {
      if (hasInMemoryOverride) {
        return { ...fallback }
      }
      if (backingStore) {
        try {
          const raw = backingStore.store
          if (isPlainRecord(raw)) {
            fallback = { ...(raw as Partial<UserSettings>) }
            return { ...fallback }
          }
          logger.warn('settings', 'Ignoring non-object settings.json payload; using fallback')
          return { ...fallback }
        } catch (error) {
          logger.error('settings', 'Failed to read settings.json; using fallback', error)
          return { ...fallback }
        }
      }
      return { ...fallback }
    },
    set store(value: Partial<UserSettings>) {
      const normalized = isPlainRecord(value) ? { ...(value as Partial<UserSettings>) } : {}
      fallback = normalized
      hasInMemoryOverride = true
      retryAttempt = 0
      if (!tryPersist(normalized)) {
        scheduleRetry()
      }
    },
    flush() {
      clearRetryTimer()
      if (!hasInMemoryOverride) {
        return true
      }
      return tryPersist(fallback)
    }
  }
}

export const settingsDiskStore: SettingsDiskStoreLike = createSettingsDiskStore()
