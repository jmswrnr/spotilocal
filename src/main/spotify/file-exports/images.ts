import { SpotilocalCurrent, SpotilocalImageSize } from '@shared/types/state'
import { getArtworkUrl } from '@spotilocal/client/helpers'
import {
  imgOutputLarge,
  imgOutputLegacy,
  imgOutputMedium,
  imgOutputSmall,
  transparent1px
} from '../../constants'
import { applicationStore } from '../../state'
import { shallow } from 'zustand/shallow'
import { fetchImage } from '../fetch-image'
import { atomicDeleteFile, atomicWriteFile } from './atomic-write'
import { logger } from '../../logger'

enum ImageState {
  Deleted = 'deleted',
  Transparent = 'transparent',
  Failed = 'failed'
}

const savedImageUrls: Record<SpotilocalImageSize, string | ImageState> = {
  small: ImageState.Deleted,
  medium: ImageState.Deleted,
  large: ImageState.Deleted
}

const imageRequestSeq: Record<SpotilocalImageSize, number> = {
  small: 0,
  medium: 0,
  large: 0
}

const activeImageControllers: Record<SpotilocalImageSize, AbortController | null> = {
  small: null,
  medium: null,
  large: null
}

const abortActiveImageRequest = (size: SpotilocalImageSize) => {
  const controller = activeImageControllers[size]
  if (controller) {
    activeImageControllers[size] = null
    controller.abort()
  }
}

const writeTrackImageToDisk = async (
  size: SpotilocalImageSize,
  outputPath: string,
  imageUrl: string
) => {
  abortActiveImageRequest(size)
  const controller = new AbortController()
  activeImageControllers[size] = controller
  const seq = ++imageRequestSeq[size]
  savedImageUrls[size] = imageUrl
  try {
    const imagedata = await fetchImage(imageUrl, controller.signal)
    if (activeImageControllers[size] === controller) {
      activeImageControllers[size] = null
    }
    if (imageRequestSeq[size] === seq && savedImageUrls[size] === imageUrl) {
      const ok = await atomicWriteFile(outputPath, imagedata)
      if (!ok && imageRequestSeq[size] === seq) {
        savedImageUrls[size] = ImageState.Failed
      }
    }
  } catch (error) {
    if (activeImageControllers[size] === controller) {
      activeImageControllers[size] = null
    }
    // Replace any stale previous track artwork with transparent 1px and mark as Failed
    // (distinct from Deleted so cleanupImages still unlinks if Cover Art is later disabled).
    if (imageRequestSeq[size] === seq) {
      savedImageUrls[size] = ImageState.Failed
      await atomicWriteFile(outputPath, transparent1px)
    }
    const wasAborted =
      controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
    if (imageRequestSeq[size] === seq || !wasAborted) {
      logger.error('images', `Failed to download ${size} cover art (${imageUrl})`, error)
    }
  }
}

const writeBlankImageToDisk = async (size: SpotilocalImageSize, outputPath: string) => {
  abortActiveImageRequest(size)
  const seq = ++imageRequestSeq[size]
  savedImageUrls[size] = ImageState.Transparent
  const ok = await atomicWriteFile(outputPath, transparent1px)
  if (!ok && imageRequestSeq[size] === seq) {
    savedImageUrls[size] = ImageState.Failed
  }
}

const deleteImageFromDisk = async (size: SpotilocalImageSize, targetPath: string) => {
  abortActiveImageRequest(size)
  imageRequestSeq[size] += 1
  savedImageUrls[size] = ImageState.Deleted
  await atomicDeleteFile(targetPath)
}

export const initializeDefaultImageFiles = () => {
  const {
    userSettings: { saveSmallImage, saveMediumImage, saveLargeImage }
  } = applicationStore.getState()

  if (saveSmallImage) {
    void writeBlankImageToDisk('small', imgOutputSmall)
  } else {
    void deleteImageFromDisk('small', imgOutputSmall)
  }

  if (saveMediumImage) {
    void writeBlankImageToDisk('medium', imgOutputMedium)
  } else {
    void deleteImageFromDisk('medium', imgOutputMedium)
  }

  if (saveLargeImage) {
    void writeBlankImageToDisk('large', imgOutputLarge)
  } else {
    void deleteImageFromDisk('large', imgOutputLarge)
  }

  void atomicDeleteFile(imgOutputLegacy)
}

const createImageUpdaterFunction =
  (size: SpotilocalImageSize) =>
  async (
    current: SpotilocalCurrent | null,
    shouldBeEmpty: boolean,
    shouldBeSaved: boolean,
    outputPath: string
  ) => {
    if (!shouldBeSaved) {
      return
    }

    const imageUrl = !shouldBeEmpty && current?.type !== 'ad' ? getArtworkUrl(current, size) : null

    if (imageUrl) {
      if (savedImageUrls[size] !== imageUrl) {
        await writeTrackImageToDisk(size, outputPath, imageUrl)
      }
      return
    }

    if (savedImageUrls[size] !== ImageState.Transparent) {
      await writeBlankImageToDisk(size, outputPath)
    }
  }

const updateSmallImage = createImageUpdaterFunction('small')
const updateMediumImage = createImageUpdaterFunction('medium')
const updateLargeImage = createImageUpdaterFunction('large')

const saveCurrentImage = async (
  isPlaying: boolean,
  current: SpotilocalCurrent | null,
  emptyFilesWhenPaused: boolean,
  saveSmallImage: boolean,
  saveMediumImage: boolean,
  saveLargeImage: boolean
) => {
  const shouldBeEmpty = !isPlaying && emptyFilesWhenPaused
  await Promise.allSettled([
    updateSmallImage(current, shouldBeEmpty, saveSmallImage, imgOutputSmall),
    updateMediumImage(current, shouldBeEmpty, saveMediumImage, imgOutputMedium),
    updateLargeImage(current, shouldBeEmpty, saveLargeImage, imgOutputLarge)
  ])
}

applicationStore.subscribe(
  (state) => ({
    isPlaying: state.isPlaying,
    isTransitionPreview: state.isTransitionPreview,
    current: state.current,
    currentTrackUri: state.currentTrackUri,
    isStateHealthy: state.isStateHealthy,
    emptyFilesWhenPaused: state.userSettings.emptyFilesWhenPaused,
    saveSmallImage: state.userSettings.saveSmallImage,
    saveMediumImage: state.userSettings.saveMediumImage,
    saveLargeImage: state.userSettings.saveLargeImage
  }),
  (slice) => {
    // Hold previous track artwork during Mix Editor transition previews or brief metadata resolution.
    if (slice.isTransitionPreview || (!slice.isStateHealthy && slice.currentTrackUri)) {
      return
    }
    void saveCurrentImage(
      slice.isPlaying,
      slice.current,
      slice.emptyFilesWhenPaused,
      slice.saveSmallImage,
      slice.saveMediumImage,
      slice.saveLargeImage
    )
  },
  { equalityFn: shallow }
)

const cleanupImages = async (
  saveSmallImage: boolean,
  saveMediumImage: boolean,
  saveLargeImage: boolean
) => {
  if (!saveSmallImage) {
    abortActiveImageRequest('small')
    if (savedImageUrls.small !== ImageState.Deleted) {
      void deleteImageFromDisk('small', imgOutputSmall)
    }
  }
  if (!saveMediumImage) {
    abortActiveImageRequest('medium')
    if (savedImageUrls.medium !== ImageState.Deleted) {
      void deleteImageFromDisk('medium', imgOutputMedium)
    }
  }
  if (!saveLargeImage) {
    abortActiveImageRequest('large')
    if (savedImageUrls.large !== ImageState.Deleted) {
      void deleteImageFromDisk('large', imgOutputLarge)
    }
  }
}

applicationStore.subscribe(
  (state) => ({
    saveSmallImage: state.userSettings.saveSmallImage,
    saveMediumImage: state.userSettings.saveMediumImage,
    saveLargeImage: state.userSettings.saveLargeImage
  }),
  (slice) => void cleanupImages(slice.saveSmallImage, slice.saveMediumImage, slice.saveLargeImage),
  { equalityFn: shallow }
)
