import path from 'node:path'
import type { Size } from 'electron'
import { SPOTILOCAL_DEFAULT_PORT, UserSettings } from '@shared/types/state'
import { DEFAULT_TEXT_FORMAT } from '@shared/utils'
export const filePrefix = 'Spotilocal'
import { app } from 'electron'

export const outputDirectory =
  process.env.PORTABLE_EXECUTABLE_DIR || path.join(app.getPath('userData'), 'Output')

export const txtTrack = path.join(outputDirectory, `${filePrefix}_Track.txt`)
export const txtURILegacy = path.join(outputDirectory, `${filePrefix}_URI.txt`)
export const txtArtist = path.join(outputDirectory, `${filePrefix}_Artist.txt`)
export const txtAlbum = path.join(outputDirectory, `${filePrefix}_Album.txt`)
export const txtMain = path.join(outputDirectory, `${filePrefix}.txt`)
// Legacy output/cache files cleaned up on startup.
export const jsonOutputLegacy = path.join(outputDirectory, `${filePrefix}.json`)

export const historyJsonOutput = path.join(outputDirectory, `${filePrefix}_History.json`)
export const historyTxtOutput = path.join(outputDirectory, `${filePrefix}_History.txt`)
export const historyCsvOutput = path.join(outputDirectory, `${filePrefix}_History.csv`)
export const recentTracksCachePathLegacy = path.join(app.getPath('userData'), 'recent-tracks.json')

export const imgOutputLegacy = path.join(outputDirectory, `${filePrefix}.png`)
export const imgOutputSmall = path.join(outputDirectory, `${filePrefix}_Small.png`)
export const imgOutputMedium = path.join(outputDirectory, `${filePrefix}_Medium.png`)
export const imgOutputLarge = path.join(outputDirectory, `${filePrefix}_Large.png`)

export const SETTINGS_WINDOW_SIZE: Size = { width: 268, height: 250 }
export const WINDOWED_SETTINGS_WINDOW_SIZE: Size = { width: 320, height: 250 }

export const transparent1px = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
)

export const DEFAULT_USER_SETTINGS: UserSettings = {
  emptyFilesWhenPaused: true,
  saveTextFiles: false,
  textFormat: DEFAULT_TEXT_FORMAT,
  saveSmallImage: false,
  saveMediumImage: false,
  saveLargeImage: false,
  enableWebWidget: false,
  webWidgetPort: SPOTILOCAL_DEFAULT_PORT,
  allowExtraMetadata: false,
  allowPlaybackControl: false,
  allowSearch: false,
  enableHistory: false,
  runOnStartup: false,
  receiveBetaUpdates: null
}
