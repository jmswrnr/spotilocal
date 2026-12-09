import { UserExposedState } from '@shared/types/state'
import { shallow } from 'zustand/shallow'
import { jsonOutput } from '../../constants'
import { applicationStore, userStateSlice } from '../../state'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'

let lastWrittenJson: string | undefined
let lastObservedSlice: UserExposedState | undefined
let prevPreviousLength = applicationStore.getState().previous.length

export const initializeJsonFile = () => {
  if (!applicationStore.getState().userSettings.saveJsonFile) {
    lastWrittenJson = undefined
    lastObservedSlice = undefined
    void atomicDeleteFile(jsonOutput)
  }
}

const writeJsonSlice = (slice: UserExposedState) => {
  if (lastObservedSlice && shallow(lastObservedSlice, slice) && lastWrittenJson !== undefined) {
    return
  }
  lastObservedSlice = slice
  const serialized = JSON.stringify(slice, null, 2)
  if (serialized === lastWrittenJson) {
    return
  }
  lastWrittenJson = serialized
  void atomicWriteFile(jsonOutput, serialized, 'utf-8').then((ok) => {
    if (!ok && lastWrittenJson === serialized) {
      lastWrittenJson = undefined
    }
  })
}

const handleStateUpdate = (
  slice: UserExposedState,
  saveJsonFile: boolean,
  prevSaveJsonFile: boolean,
  isStateHealthy: boolean
) => {
  const previousCleared = prevPreviousLength > 0 && slice.previous.length === 0
  prevPreviousLength = slice.previous.length

  if (!saveJsonFile) {
    lastWrittenJson = undefined
    lastObservedSlice = undefined
    if (prevSaveJsonFile) {
      void atomicDeleteFile(jsonOutput)
    }
    return
  }
  if (!isStateHealthy) {
    if (previousCleared) {
      writeJsonSlice({ ...(lastObservedSlice ?? slice), previous: [] })
    }
    return
  }
  writeJsonSlice(slice)
}

let prevSaveJsonFile = applicationStore.getState().userSettings.saveJsonFile

applicationStore.subscribe((state) => {
  const saveJsonFile = state.userSettings.saveJsonFile
  handleStateUpdate(userStateSlice(state), saveJsonFile, prevSaveJsonFile, state.isStateHealthy)
  prevSaveJsonFile = saveJsonFile
})
