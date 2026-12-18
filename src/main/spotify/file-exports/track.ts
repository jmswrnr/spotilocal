import { SpotilocalCurrent } from '@shared/types/state'
import { formatTrackText } from '@shared/utils'
import { getDisplaySubtitle } from '@spotilocal/client/helpers'
import { EOL } from 'node:os'
import { txtArtist, txtMain, txtTrack, txtURILegacy } from '../../constants'
import { applicationStore } from '../../state'
import { shallow } from 'zustand/shallow'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'

enum TextFileState {
  Deleted = '__deleted__',
  Blank = '__blank__'
}

let savedTrackKey: string | TextFileState = TextFileState.Deleted

const deleteTrackFilesFromDisk = () => {
  savedTrackKey = TextFileState.Deleted
  void atomicDeleteFile(txtTrack)
  void atomicDeleteFile(txtArtist)
  void atomicDeleteFile(txtMain)
}

export const initializeTrackFiles = () => {
  void atomicDeleteFile(txtURILegacy)
  if (applicationStore.getState().userSettings.saveTextFiles) {
    writeBlankTrackToDisk()
  } else {
    deleteTrackFilesFromDisk()
  }
}

const writeTrackToDisk = (key: string, title: string, subtitle: string, mainLine: string) => {
  savedTrackKey = key
  void Promise.all([
    atomicWriteFile(txtMain, mainLine),
    atomicWriteFile(txtArtist, subtitle),
    atomicWriteFile(txtTrack, title)
  ]).then((results) => {
    if (results.some((ok) => !ok) && savedTrackKey === key) {
      savedTrackKey = TextFileState.Deleted
    }
  })
}

export const writeBlankTrackToDisk = () => {
  savedTrackKey = TextFileState.Blank
  void Promise.all([
    atomicWriteFile(txtTrack, ''),
    atomicWriteFile(txtArtist, ''),
    atomicWriteFile(txtMain, '')
  ]).then((results) => {
    if (results.some((ok) => !ok) && savedTrackKey === TextFileState.Blank) {
      savedTrackKey = TextFileState.Deleted
    }
  })
}

const saveCurrentTrack = (
  isPlaying: boolean,
  current: SpotilocalCurrent | null,
  emptyFilesWhenPaused: boolean,
  saveTextFiles: boolean,
  textFormat: string
) => {
  if (!saveTextFiles) {
    return
  }

  const shouldBeEmpty = !isPlaying && emptyFilesWhenPaused

  if (!shouldBeEmpty && current && current.type !== 'ad' && current.name) {
    const subtitle = getDisplaySubtitle(current)
    const mainLine = formatTrackText(textFormat, current, EOL)
    const key = `${current.uri}\0${current.name}\0${subtitle}\0${mainLine}`
    if (savedTrackKey !== key) {
      writeTrackToDisk(key, current.name, subtitle, mainLine)
    }
    return
  }

  if (savedTrackKey !== TextFileState.Blank) {
    writeBlankTrackToDisk()
  }
}

applicationStore.subscribe(
  (state) => ({
    isPlaying: state.isPlaying,
    isTransitionPreview: state.isTransitionPreview,
    current: state.current,
    currentTrackUri: state.currentTrackUri,
    isStateHealthy: state.isStateHealthy,
    emptyFilesWhenPaused: state.userSettings.emptyFilesWhenPaused,
    saveTextFiles: state.userSettings.saveTextFiles,
    textFormat: state.userSettings.textFormat
  }),
  (slice, prevSlice) => {
    if (!slice.saveTextFiles) {
      if (prevSlice.saveTextFiles) {
        deleteTrackFilesFromDisk()
      }
      return
    }
    // Hold previous track text during Mix Editor transition previews or brief metadata resolution
    // so OBS text sources stay frozen while auditioning transitions and do not flash blank on skips.
    if (slice.isTransitionPreview || (!slice.isStateHealthy && slice.currentTrackUri)) {
      return
    }
    saveCurrentTrack(
      slice.isPlaying,
      slice.current,
      slice.emptyFilesWhenPaused,
      slice.saveTextFiles,
      slice.textFormat
    )
  },
  { equalityFn: shallow }
)
