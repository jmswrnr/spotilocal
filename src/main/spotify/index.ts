import './system-clock-offset'
import './resolver'

import './file-exports/album'
import './file-exports/track'
import './file-exports/images'
import './file-exports/history'

import { mkdirSync } from 'node:fs'
import { initializeDefaultImageFiles } from './file-exports/images'
import { initializeTrackFiles } from './file-exports/track'
import { initializeAlbumFiles } from './file-exports/album'
import { initializeHistoryFiles } from './file-exports/history'
import { atomicDeleteFile } from './file-exports/atomic-write'
import { jsonOutputLegacy, outputDirectory, recentTracksCachePathLegacy } from '../constants'

export const initFiles = () => {
  mkdirSync(outputDirectory, { recursive: true })

  // Best-effort cleanup of removed legacy files from earlier builds.
  void atomicDeleteFile(jsonOutputLegacy)
  void atomicDeleteFile(recentTracksCachePathLegacy)

  initializeDefaultImageFiles()
  initializeTrackFiles()
  initializeAlbumFiles()
  initializeHistoryFiles()
}
