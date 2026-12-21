import type { ApplicationState, ContextTrack, SpotilocalPlaybackSource } from '@shared/types/state'

const ownString = (record: Record<string, string> | undefined, key: string): string | undefined => {
  if (!record || !Object.hasOwn(record, key)) {
    return undefined
  }
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

export const normalizeTrackUid = (uid?: string, meta?: Record<string, string>): string | null => {
  if (typeof uid !== 'string' || !uid) {
    return null
  }
  const rawIteration = ownString(meta, 'iteration')
  const iteration = rawIteration ? rawIteration.trim() : ''
  if (iteration && iteration !== '0') {
    return `${uid}:${iteration}`
  }
  return uid
}

export const parsePlaybackSource = (
  provider?: string,
  meta?: Record<string, string>
): SpotilocalPlaybackSource => {
  const normalized = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (normalized === 'queue' || ownString(meta, 'is_queued') === 'true') {
    return 'queue'
  }
  if (normalized === 'autoplay') {
    return 'autoplay'
  }
  if (normalized === 'context' || normalized === 'unavailable') {
    return 'context'
  }
  return 'unknown'
}

export const isAdItem = (
  uri: string | undefined,
  meta?: Record<string, string>,
  provider?: string
): boolean =>
  Boolean(
    (typeof uri === 'string' && uri.startsWith('spotify:ad:')) ||
    provider === 'ad' ||
    ownString(meta, 'is_advertisement') === 'true'
  )

export const isNonAudibleQueueMarker = (
  context: ContextTrack,
  repeatMode: ApplicationState['repeatMode']
): boolean => {
  const meta = context.metadata
  if (ownString(meta, 'hidden') === 'true' || ownString(meta, 'removed') === 'true') {
    return true
  }
  if (Array.isArray(context.removed) && context.removed.length > 0) {
    return true
  }
  if (context.uri.startsWith('spotify:meta:')) {
    return true
  }
  if (
    context.uri === 'spotify:delimiter' &&
    (repeatMode === 'context' || ownString(meta, 'hidden') === 'true')
  ) {
    return true
  }
  return false
}

export const isOmittedFromExposedQueue = (
  context: ContextTrack,
  repeatMode: ApplicationState['repeatMode']
): boolean => {
  if (isNonAudibleQueueMarker(context, repeatMode)) {
    return true
  }
  const meta = context.metadata
  return (
    context.uri === 'spotify:delimiter' ||
    context.provider === 'interruption' ||
    ownString(meta, 'hidden_in_queue') === 'true' ||
    isAdItem(context.uri, meta, context.provider)
  )
}
