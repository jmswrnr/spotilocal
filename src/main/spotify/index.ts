import './system-clock-offset'
import './resolver'

import './file-exports/album'
import './file-exports/track'
import './file-exports/images'
import './file-exports/history'

import { mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { initializeDefaultImageFiles } from './file-exports/images'
import { initializeTrackFiles } from './file-exports/track'
import { initializeAlbumFiles } from './file-exports/album'
import { initializeHistoryFiles } from './file-exports/history'
import { atomicDeleteFile } from './file-exports/atomic-write'
import { jsonOutputLegacy, outputDirectory, recentTracksCachePathLegacy } from '../constants'

const ORPHAN_TMP_RE = /^\.Spotilocal.*\.tmp$/

const sweepOrphanedTempFiles = () => {
  try {
    if (typeof readdirSync !== 'function') {
      return
    }
    const entries = readdirSync(outputDirectory)
    for (const entry of entries) {
      if (typeof entry === 'string' && ORPHAN_TMP_RE.test(entry)) {
        void atomicDeleteFile(path.join(outputDirectory, entry))
      }
    }
  } catch {
    // Best-effort cleanup of interrupted temp files.
  }
}

export const initFiles = () => {
  mkdirSync(outputDirectory, { recursive: true })
  sweepOrphanedTempFiles()

  // Best-effort cleanup of removed legacy files from earlier builds.
  void atomicDeleteFile(jsonOutputLegacy)
  void atomicDeleteFile(recentTracksCachePathLegacy)

  initializeDefaultImageFiles()
  initializeTrackFiles()
  initializeAlbumFiles()
  initializeHistoryFiles()
}
