import { UserSettings } from '@shared/types/state'
import { is } from '@electron-toolkit/utils'

const BOOLEAN_USER_SETTING_KEYS: ReadonlyArray<keyof UserSettings> = [
  'emptyFilesWhenPaused',
  'saveTextFiles',
  'saveSmallImage',
  'saveMediumImage',
  'saveLargeImage',
  'enableWebWidget',
  'allowExtraMetadata',
  'allowPlaybackControl',
  'allowSearch',
  'enableHistory',
  'runOnStartup',
  'dev_showSpotifyPlayer',
  'dev_windowedMode'
]

const DEV_ONLY_SETTING_KEYS = new Set<keyof UserSettings>([
  'dev_showSpotifyPlayer',
  'dev_windowedMode'
])

export const MAX_TEXT_FORMAT_LENGTH = 500

export const sanitizeUserSettingsPatch = (
  input: unknown,
  options?: { allowLegacyUnsetPort?: boolean; allowDevSettings?: boolean }
): Partial<UserSettings> => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {}
  }
  const allowDev = options?.allowDevSettings ?? is.dev
  const raw = input as Record<string, unknown>
  const patch: Partial<UserSettings> = {}
  for (const key of BOOLEAN_USER_SETTING_KEYS) {
    if (DEV_ONLY_SETTING_KEYS.has(key) && !allowDev) {
      continue
    }
    if (Object.hasOwn(raw, key) && typeof raw[key] === 'boolean') {
      ;(patch as Record<string, unknown>)[key] = raw[key]
    }
  }
  if (
    Object.hasOwn(raw, 'receiveBetaUpdates') &&
    (typeof raw.receiveBetaUpdates === 'boolean' || raw.receiveBetaUpdates === null)
  ) {
    patch.receiveBetaUpdates = raw.receiveBetaUpdates
  }
  if (
    Object.hasOwn(raw, 'textFormat') &&
    typeof raw.textFormat === 'string' &&
    raw.textFormat.length <= MAX_TEXT_FORMAT_LENGTH
  ) {
    patch.textFormat = raw.textFormat
  }
  if (
    Object.hasOwn(raw, 'webWidgetPort') &&
    typeof raw.webWidgetPort === 'number' &&
    Number.isInteger(raw.webWidgetPort)
  ) {
    if (raw.webWidgetPort >= 0 && raw.webWidgetPort <= 65535) {
      patch.webWidgetPort = raw.webWidgetPort
    } else if (options?.allowLegacyUnsetPort && raw.webWidgetPort === -1) {
      patch.webWidgetPort = 0
    }
  }
  return patch
}
