import './system-clock-offset'
import './resolver'

import './file-exports/album'
import './file-exports/track'
import './file-exports/images'
import './file-exports/json'
import './file-exports/history'

import { mkdirSync } from 'node:fs'
import { initializeDefaultImageFiles } from './file-exports/images'
import { initializeTrackFiles } from './file-exports/track'
import { initializeAlbumFiles } from './file-exports/album'
import { initializeJsonFile } from './file-exports/json'
import { initializeHistoryFiles } from './file-exports/history'
import { outputDirectory } from '../constants'

export const initFiles = () => {
  mkdirSync(outputDirectory, { recursive: true })

  initializeDefaultImageFiles()
  initializeTrackFiles()
  initializeAlbumFiles()
  initializeJsonFile()
  initializeHistoryFiles()
}
