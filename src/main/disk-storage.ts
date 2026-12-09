import { UserSettings } from '@shared/types/state'
import Store from 'electron-store'
import { logger } from './logger'

type SettingsDiskStoreLike = {
  store: Partial<UserSettings>
}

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
  if (backingStore) {
    return backingStore
  }

  let fallback: Partial<UserSettings> = {}
  return {
    get store() {
      return backingStore ? backingStore.store : fallback
    },
    set store(value: Partial<UserSettings>) {
      fallback = value
      if (!backingStore) {
        backingStore = tryCreateStore()
      }
      if (backingStore) {
        try {
          backingStore.store = value
        } catch (error) {
          logger.error(
            'settings',
            'Failed to persist settings.json; keeping in-memory state',
            error
          )
        }
      }
    }
  }
}

export const settingsDiskStore: SettingsDiskStoreLike = createSettingsDiskStore()
