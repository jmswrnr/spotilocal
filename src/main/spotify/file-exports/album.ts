import { SpotilocalCurrent } from '@shared/types/state'
import { txtAlbum } from '../../constants'
import { applicationStore } from '../../state'
import { shallow } from 'zustand/shallow'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'

enum AlbumFileState {
  Deleted = '__deleted__',
  Blank = '__blank__'
}

let savedAlbumKey: string | AlbumFileState = AlbumFileState.Deleted

const deleteAlbumFileFromDisk = () => {
  savedAlbumKey = AlbumFileState.Deleted
  void atomicDeleteFile(txtAlbum)
}

export const initializeAlbumFiles = () => {
  if (applicationStore.getState().userSettings.saveTextFiles) {
    writeBlankAlbumToDisk()
  } else {
    deleteAlbumFileFromDisk()
  }
}

const extractCollectionName = (
  current: SpotilocalCurrent | null
): { key: string; name: string } | null => {
  if (!current) return null
  switch (current.type) {
    case 'track':
      return current.album.name
        ? { key: `${current.album.uri ?? ''}\0${current.album.name}`, name: current.album.name }
        : null
    case 'episode':
      return current.show.name
        ? { key: `${current.show.uri ?? ''}\0${current.show.name}`, name: current.show.name }
        : null
    case 'chapter':
      return current.audiobook.name
        ? {
            key: `${current.audiobook.uri ?? ''}\0${current.audiobook.name}`,
            name: current.audiobook.name
          }
        : null
    case 'ad':
    case 'unknown':
      return null
  }
}

const writeAlbumToDisk = (key: string, name: string) => {
  savedAlbumKey = key
  void atomicWriteFile(txtAlbum, name).then((ok) => {
    if (!ok && savedAlbumKey === key) {
      savedAlbumKey = AlbumFileState.Deleted
    }
  })
}

export const writeBlankAlbumToDisk = () => {
  savedAlbumKey = AlbumFileState.Blank
  void atomicWriteFile(txtAlbum, '').then((ok) => {
    if (!ok && savedAlbumKey === AlbumFileState.Blank) {
      savedAlbumKey = AlbumFileState.Deleted
    }
  })
}

const saveCurrentAlbum = (
  isPlaying: boolean,
  current: SpotilocalCurrent | null,
  emptyFilesWhenPaused: boolean,
  saveTextFiles: boolean
) => {
  if (!saveTextFiles) {
    return
  }

  const shouldBeEmpty = !isPlaying && emptyFilesWhenPaused
  const collection = !shouldBeEmpty ? extractCollectionName(current) : null

  if (collection) {
    if (savedAlbumKey !== collection.key) {
      writeAlbumToDisk(collection.key, collection.name)
    }
    return
  }

  if (savedAlbumKey !== AlbumFileState.Blank) {
    writeBlankAlbumToDisk()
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
    saveTextFiles: state.userSettings.saveTextFiles
  }),
  (slice, prevSlice) => {
    if (!slice.saveTextFiles) {
      if (prevSlice.saveTextFiles) {
        deleteAlbumFileFromDisk()
      }
      return
    }
    if (slice.isTransitionPreview || (!slice.isStateHealthy && slice.currentTrackUri)) {
      return
    }
    saveCurrentAlbum(
      slice.isPlaying,
      slice.current,
      slice.emptyFilesWhenPaused,
      slice.saveTextFiles
    )
  },
  { equalityFn: shallow }
)
