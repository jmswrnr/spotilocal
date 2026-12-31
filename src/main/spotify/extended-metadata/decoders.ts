import {
  SpotilocalBeats,
  SpotilocalCanvasArtist,
  SpotilocalCanvasMeta,
  SpotilocalCanvasType,
  SpotilocalColorSet,
  SpotilocalContrastSet,
  SpotilocalImages,
  SpotilocalLyricLine,
  SpotilocalLyrics,
  SpotilocalReleaseDatePrecision,
  SpotilocalTrackAudioMeta,
  SpotilocalTrackGenre,
  SpotilocalVisualAsset,
  SpotilocalVocals,
  SpotilocalWaveform
} from '@shared/types/state'
import { isAllowedSpotifyImageUrl, isSafeHttpsUrl, spotifyImageToUrl } from '../image-url'
import { ProtoReader } from './proto-reader'

export const EXT_TRACK_DESCRIPTOR = 6
export const EXT_ALBUM_V4 = 9
export const EXT_TRACK_V4 = 10
export const EXT_CANVAS_V1 = 16
export const EXT_IDENTITY_TRAIT = 178
export const EXT_VISUAL_IDENTITY_TRAIT = 179
export const EXT_CONSUMPTION_EXPERIENCE_TRAIT = 182
export const EXT_PUBLISHING_METADATA_TRAIT = 183
export const EXT_ON_PLATFORM_REPUTATION_TRAIT = 185
export const EXT_LIST_METADATA_V2 = 205
export const EXT_BEATS = 217
export const EXT_VOCAL_ACTIVITY = 218
export const EXT_AUDIO_ATTRIBUTES_V2 = 222
export const EXT_MIX_STATE = 225
export const EXT_THREEBAND_WAVEFORMS = 237

export type RawExtensionItem = {
  extensionKind: number
  entityUri: string
  statusCode: number
  etag: string
  cacheTtlInSeconds: number
  value: Uint8Array | null
}

export type DecodedVisualIdentity = {
  square: SpotilocalVisualAsset | null
  widescreen: SpotilocalVisualAsset | null
  wideBanner: SpotilocalVisualAsset | null
  curatedColors: SpotilocalColorSet | null
  colors: SpotilocalColorSet | null
  images: SpotilocalImages | null
}

export type DecodedReputationTrait = {
  followers: number | null
  playCount: number | null
  monthlyListeners: number | null
  isVerified: boolean
  aiPersona: 'confirmed' | 'likely' | null
}

export type DecodedReleaseDate = {
  date: string
  precision: SpotilocalReleaseDatePrecision
}

export type DecodedTrackV4Image = {
  width: number
  height: number
  url: string
}

export type DecodedTrackV4Info = {
  uri: string | null
  name: string
  explicit?: boolean
  durationMs: number | null
  album: {
    uri: string
    name: string
    images: DecodedTrackV4Image[]
  }
  artists: Array<{
    uri: string
    name: string
  }>
}

export type DecodedTrackV4LookupInfo = {
  uri: string | null
  name: string
  explicit: boolean
  durationMs: number | null
  album: {
    uri: string | null
    name: string
    images: DecodedTrackV4Image[]
  }
  artists: Array<{
    uri: string
    name: string
  }>
}

export type DecodedTrackV4 = {
  label: string | null
  releaseDate: DecodedReleaseDate | null
  discNumber: number | null
  trackNumber: number | null
  durationMs: number | null
  popularity: number | null
  isrc: string | null
  languages: string[]
  canonicalUri: string | null
  originalTitle: string | null
  versionTitle: string | null
  isPlayable: boolean | null
  trackInfo?: DecodedTrackV4Info
  lookupTrackInfo?: DecodedTrackV4LookupInfo
}

export type DecodedAlbumV4 = {
  name: string | null
  label: string | null
  upc: string | null
  discCount: number | null
  originalTitle: string | null
  versionTitle: string | null
}

export type DecodedPublishingMetadata = {
  releaseDate: DecodedReleaseDate | null
  copyrights: string[]
}

export type DecodedIdentityTrait = {
  type: string | null
  name: string | null
  description: string | null
  owner: { name: string; uri: string | null } | null
  contributors: Array<{ name: string; uri: string | null }>
}

export type DecodedListMetadataV2 = {
  name: string | null
  trackCount: number | null
  format: string | null
}

export type SpotilocalWaveformWire = {
  sampleRate: number
  sampleWindowSizeMs: number
  sampleCount: number
  durationMs: number
  peaks: string
  lows: string
  mids: string
  highs: string
}

export type SpotilocalBeatsWire = {
  beatsPerBar: number
  count: number
  timesMs: string
  beatInBar: string
  barIndices: string
}

export type SpotilocalVocalsWire = {
  sampleRate: number
  sampleWindowSizeMs: number
  sampleCount: number
  durationMs: number
  peak: number
  activity: string
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1

const clampByte = (value: number): number => {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(255, Math.round(value)))
}

const hex2 = (value: number): string => clampByte(value).toString(16).padStart(2, '0')

const formatDateParts = (year: number, month?: number, day?: number): DecodedReleaseDate | null => {
  if (!Number.isInteger(year) || year <= 0 || year > 9999) {
    return null
  }
  const y = String(year).padStart(4, '0')
  if (typeof month === 'number' && Number.isInteger(month) && month >= 1 && month <= 12) {
    const m = String(month).padStart(2, '0')
    if (typeof day === 'number' && Number.isInteger(day) && day >= 1 && day <= 31) {
      const d = String(day).padStart(2, '0')
      return { date: `${y}-${m}-${d}`, precision: 'day' }
    }
    return { date: `${y}-${m}`, precision: 'month' }
  }
  return { date: y, precision: 'year' }
}

const isValidCanvasMp4Url = (value: string): boolean => {
  if (!isSafeHttpsUrl(value)) {
    return false
  }
  try {
    const parsed = new URL(value)
    return parsed.pathname.toLowerCase().endsWith('.mp4')
  } catch {
    return false
  }
}

const bytesToBase64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')

const float32ArrayToLittleEndianBase64 = (arr: Float32Array): string => {
  if (IS_LITTLE_ENDIAN) {
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64')
  }
  const out = new Uint8Array(arr.length * 4)
  const view = new DataView(out.buffer)
  for (let i = 0; i < arr.length; i++) {
    view.setFloat32(i * 4, arr[i], true)
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64')
}

const uint16ArrayToLittleEndianBase64 = (arr: Uint16Array): string => {
  if (IS_LITTLE_ENDIAN) {
    return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64')
  }
  const out = new Uint8Array(arr.length * 2)
  const view = new DataView(out.buffer)
  for (let i = 0; i < arr.length; i++) {
    view.setUint16(i * 2, arr[i], true)
  }
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64')
}

// --- Envelope ---

const readExtensionHeader = (
  reader: ProtoReader
): { statusCode: number; etag: string; cacheTtlInSeconds: number } => {
  let statusCode = 0
  let etag = ''
  let cacheTtlInSeconds = 0
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      statusCode = reader.readInt32()
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      etag = reader.readString()
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      cacheTtlInSeconds = reader.readInt64Number()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return { statusCode, etag, cacheTtlInSeconds }
}

const readProtoAnyValue = (reader: ProtoReader): Uint8Array | null => {
  let value: Uint8Array | null = null
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 2 && tag.wireType === 2) {
      value = reader.readBytes()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return value
}

const readEntityExtensionData = (
  reader: ProtoReader,
  extensionKind: number
): RawExtensionItem | null => {
  let statusCode = 0
  let etag = ''
  let cacheTtlInSeconds = 0
  let entityUri = ''
  let value: Uint8Array | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const header = readExtensionHeader(reader.readSubReader())
      statusCode = header.statusCode
      etag = header.etag
      cacheTtlInSeconds = header.cacheTtlInSeconds
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      entityUri = reader.readString()
    } else if (tag.fieldNumber === 3 && tag.wireType === 2) {
      value = readProtoAnyValue(reader.readSubReader())
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!entityUri) {
    return null
  }
  return {
    extensionKind,
    entityUri,
    statusCode,
    etag,
    cacheTtlInSeconds,
    value
  }
}

export const decodeBatchedExtensionResponse = (bytes: Uint8Array): RawExtensionItem[] => {
  const results: RawExtensionItem[] = []
  const root = new ProtoReader(bytes)
  while (root.hasMore()) {
    const tag = root.readTag()
    if (!tag) break
    if (tag.fieldNumber === 2 && tag.wireType === 2) {
      const arrReader = root.readSubReader()
      let extensionKind = 0
      const pendingEntities: Uint8Array[] = []
      while (arrReader.hasMore()) {
        const arrTag = arrReader.readTag()
        if (!arrTag) break
        if (arrTag.fieldNumber === 2 && arrTag.wireType === 0) {
          extensionKind = arrReader.readInt32()
        } else if (arrTag.fieldNumber === 3 && arrTag.wireType === 2) {
          pendingEntities.push(arrReader.readBytes())
        } else {
          arrReader.skipField(arrTag.wireType)
        }
      }
      if (extensionKind > 0) {
        for (const entityBytes of pendingEntities) {
          try {
            const item = readEntityExtensionData(new ProtoReader(entityBytes), extensionKind)
            if (item) {
              results.push(item)
            }
          } catch {
            // Isolate per-entity protobuf errors so one malformed item never drops the batch.
          }
        }
      }
    } else {
      root.skipField(tag.wireType)
    }
  }
  return results
}

// --- 179: VISUAL_IDENTITY_TRAIT ---

const decodeRgbaHex = (reader: ProtoReader): string => {
  let r = 0
  let g = 0
  let b = 0
  let a = 255
  let hasAlpha = false

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      r = reader.readInt32()
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      g = reader.readInt32()
    } else if (tag.fieldNumber === 3 && tag.wireType === 0) {
      b = reader.readInt32()
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      a = reader.readInt32()
      hasAlpha = true
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const clampedAlpha = clampByte(a)
  if (hasAlpha && clampedAlpha < 255) {
    return `#${hex2(r)}${hex2(g)}${hex2(b)}${hex2(clampedAlpha)}`
  }
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`
}

const decodeContrastSet = (reader: ProtoReader): SpotilocalContrastSet | null => {
  let background: string | null = null
  let backgroundTinted: string | null = null
  let text: string | null = null
  let textSubdued: string | null = null
  let textAccent: string | null = null
  let hasAny = false

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.wireType === 2 && tag.fieldNumber >= 1 && tag.fieldNumber <= 5) {
      const hex = decodeRgbaHex(reader.readSubReader())
      hasAny = true
      if (tag.fieldNumber === 1) background = hex
      else if (tag.fieldNumber === 2) backgroundTinted = hex
      else if (tag.fieldNumber === 3) text = hex
      else if (tag.fieldNumber === 4) textSubdued = hex
      else if (tag.fieldNumber === 5) textAccent = hex
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!hasAny) {
    return null
  }
  return {
    background: background ?? '#000000',
    backgroundTinted: backgroundTinted ?? background ?? '#000000',
    text: text ?? '#000000',
    textSubdued: textSubdued ?? text ?? '#000000',
    textAccent: textAccent ?? text ?? '#000000'
  }
}

const decodeExtractedColorSet = (reader: ProtoReader): SpotilocalColorSet | null => {
  let minContrast: SpotilocalContrastSet | null = null
  let highContrast: SpotilocalContrastSet | null = null
  let higherContrast: SpotilocalContrastSet | null = null
  let accent: string | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      minContrast = decodeContrastSet(reader.readSubReader())
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      highContrast = decodeContrastSet(reader.readSubReader())
    } else if (tag.fieldNumber === 3 && tag.wireType === 2) {
      higherContrast = decodeContrastSet(reader.readSubReader())
    } else if (tag.fieldNumber === 4 && tag.wireType === 2) {
      accent = decodeRgbaHex(reader.readSubReader())
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!minContrast && !highContrast && !higherContrast && !accent) {
    return null
  }
  return { accent, minContrast, highContrast, higherContrast }
}

const decodeFlatFileUrl = (reader: ProtoReader): string | null => {
  let url: string | null = null
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const candidate = reader.readString()
      url = spotifyImageToUrl(candidate) ?? (isAllowedSpotifyImageUrl(candidate) ? candidate : null)
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return url
}

// Spotify's 179 VISUAL_IDENTITY_TRAIT has no width/height fields and tags its `ab6742d3`
// widescreen/video thumbnails inverted: `ab6742d3000053b7` (1280x720 / 640x480) arrives as
// size=2, while `ab6742d3000052b7` (640x360 / 480x360) arrives as size=3. Normalize those two
// known CDN size hashes so `{ small, medium, large }` stay ascending (small=52b7, medium/large=53b7).
const normalizeVisualIdentitySize = (size: number, url: string): number => {
  if (/\/ab6742d3000052b7/i.test(url)) return 1
  if (/\/ab6742d3000053b7/i.test(url)) return 3
  return size
}

const decodeVisualIdentityImage = (
  reader: ProtoReader
): { images: SpotilocalImages | null; colors: SpotilocalColorSet | null } => {
  const instances: Array<{ size: number; url: string }> = []
  let colors: SpotilocalColorSet | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const instReader = reader.readSubReader()
      let url: string | null = null
      let size = 0
      while (instReader.hasMore()) {
        const instTag = instReader.readTag()
        if (!instTag) break
        if (instTag.fieldNumber === 1 && instTag.wireType === 2) {
          url = decodeFlatFileUrl(instReader.readSubReader())
        } else if (instTag.fieldNumber === 2 && instTag.wireType === 0) {
          size = instReader.readInt32()
        } else {
          instReader.skipField(instTag.wireType)
        }
      }
      if (url) {
        instances.push({ size: normalizeVisualIdentitySize(size, url), url })
      }
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      colors = decodeExtractedColorSet(reader.readSubReader())
    } else {
      reader.skipField(tag.wireType)
    }
  }

  let images: SpotilocalImages | null = null
  if (instances.length > 0) {
    instances.sort((a, b) => a.size - b.size)
    const exactSmall = instances.find((i) => i.size === 1)?.url ?? instances[0]?.url ?? null
    const exactMedium =
      instances.find((i) => i.size === 2)?.url ??
      instances[Math.min(1, instances.length - 1)]?.url ??
      null
    const exactLarge =
      [...instances].reverse().find((i) => i.size >= 3)?.url ??
      instances[instances.length - 1]?.url ??
      null
    images = {
      small: exactSmall ?? exactMedium ?? exactLarge,
      medium: exactMedium ?? exactLarge ?? exactSmall,
      large: exactLarge ?? exactMedium ?? exactSmall
    }
  }

  return { images, colors }
}

const toVisualAsset = (
  decoded: { images: SpotilocalImages | null; colors: SpotilocalColorSet | null } | null
): SpotilocalVisualAsset | null =>
  decoded?.images ? { images: decoded.images, colors: decoded.colors } : null

export const decodeVisualIdentity = (bytes: Uint8Array): DecodedVisualIdentity | null => {
  const reader = new ProtoReader(bytes)
  let squareRaw: { images: SpotilocalImages | null; colors: SpotilocalColorSet | null } | null =
    null
  let sixteenByNineRaw: {
    images: SpotilocalImages | null
    colors: SpotilocalColorSet | null
  } | null = null
  let squareFullBleedRaw: {
    images: SpotilocalImages | null
    colors: SpotilocalColorSet | null
  } | null = null
  let wideFullBleedRaw: {
    images: SpotilocalImages | null
    colors: SpotilocalColorSet | null
  } | null = null
  let curatedColors: SpotilocalColorSet | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      squareRaw = decodeVisualIdentityImage(reader.readSubReader())
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      sixteenByNineRaw = decodeVisualIdentityImage(reader.readSubReader())
    } else if (tag.fieldNumber === 5 && tag.wireType === 2) {
      squareFullBleedRaw = decodeVisualIdentityImage(reader.readSubReader())
    } else if (tag.fieldNumber === 6 && tag.wireType === 2) {
      wideFullBleedRaw = decodeVisualIdentityImage(reader.readSubReader())
    } else if (tag.fieldNumber === 7 && tag.wireType === 2) {
      curatedColors = decodeExtractedColorSet(reader.readSubReader())
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const square = toVisualAsset(squareRaw) ?? toVisualAsset(squareFullBleedRaw)
  const widescreen = toVisualAsset(sixteenByNineRaw)
  const wideBanner = widescreen ?? toVisualAsset(wideFullBleedRaw)
  const colors =
    squareRaw?.colors ?? squareFullBleedRaw?.colors ?? curatedColors ?? wideBanner?.colors ?? null
  const images = square?.images ?? null

  if (!square && !widescreen && !wideBanner && !colors) {
    return null
  }
  return {
    square,
    widescreen,
    wideBanner,
    curatedColors,
    colors,
    images
  }
}

// --- 16: CANVAS_V1 ---

const mapCanvasType = (value: number): SpotilocalCanvasType | null => {
  if (value === 1) return 'video'
  if (value === 2) return 'video_looping'
  if (value === 3) return 'video_looping_random'
  return null
}

export const decodeCanvasV1 = (bytes: Uint8Array): SpotilocalCanvasMeta | null => {
  const reader = new ProtoReader(bytes)
  let url = ''
  let typeCode = -1
  let artist: SpotilocalCanvasArtist | null = null
  let uploadedBy: string | null = null
  let bestPoster: string | null = null
  let bestPosterArea = -1

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 2 && tag.wireType === 2) {
      url = reader.readString()
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      typeCode = reader.readInt32()
    } else if (tag.fieldNumber === 6 && tag.wireType === 2) {
      const aReader = reader.readSubReader()
      let uri: string | null = null
      let name: string | null = null
      let avatar: string | null = null
      while (aReader.hasMore()) {
        const aTag = aReader.readTag()
        if (!aTag) break
        if (aTag.fieldNumber === 1 && aTag.wireType === 2) {
          uri = aReader.readString() || null
        } else if (aTag.fieldNumber === 2 && aTag.wireType === 2) {
          name = aReader.readString() || null
        } else if (aTag.fieldNumber === 3 && aTag.wireType === 2) {
          avatar = spotifyImageToUrl(aReader.readString())
        } else {
          aReader.skipField(aTag.wireType)
        }
      }
      if (uri || name || avatar) {
        artist = { uri, name, avatar }
      }
    } else if (tag.fieldNumber === 8 && tag.wireType === 2) {
      uploadedBy = reader.readString() || null
    } else if (tag.fieldNumber === 13 && tag.wireType === 2) {
      const tReader = reader.readSubReader()
      let height = 0
      let width = 0
      let thumbUrl: string | null = null
      while (tReader.hasMore()) {
        const tTag = tReader.readTag()
        if (!tTag) break
        if (tTag.fieldNumber === 1 && tTag.wireType === 0) {
          height = tReader.readInt32()
        } else if (tTag.fieldNumber === 2 && tTag.wireType === 0) {
          width = tReader.readInt32()
        } else if (tTag.fieldNumber === 3 && tTag.wireType === 2) {
          thumbUrl = spotifyImageToUrl(tReader.readString())
        } else {
          tReader.skipField(tTag.wireType)
        }
      }
      if (thumbUrl) {
        const area = Math.max(0, width) * Math.max(0, height)
        if (area >= bestPosterArea) {
          bestPosterArea = area
          bestPoster = thumbUrl
        }
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const canvasType = mapCanvasType(typeCode)
  if (!canvasType || !isValidCanvasMp4Url(url)) {
    return null
  }
  return {
    url,
    poster: bestPoster,
    type: canvasType,
    artist,
    uploadedBy
  }
}

// --- 222: AUDIO_ATTRIBUTES_V2 ---

export const decodeAudioAttributesV2 = (bytes: Uint8Array): SpotilocalTrackAudioMeta | null => {
  const reader = new ProtoReader(bytes)
  let bpm: number | null = null
  let key: string | null = null
  let mode: 'major' | 'minor' | null = null
  let camelot: string | null = null
  let camelotColor: string | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 1) {
      const rawBpm = reader.readFloat64()
      bpm = Number.isFinite(rawBpm) && rawBpm > 0 ? rawBpm : null
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      const kReader = reader.readSubReader()
      while (kReader.hasMore()) {
        const kTag = kReader.readTag()
        if (!kTag) break
        if (kTag.fieldNumber === 1 && kTag.wireType === 2) {
          key = kReader.readString().trim() || null
        } else if (kTag.fieldNumber === 2 && kTag.wireType === 0) {
          const modeCode = kReader.readInt32()
          mode = modeCode === 1 ? 'minor' : modeCode === 2 ? 'major' : null
        } else if (kTag.fieldNumber === 3 && kTag.wireType === 2) {
          const cReader = kReader.readSubReader()
          while (cReader.hasMore()) {
            const cTag = cReader.readTag()
            if (!cTag) break
            if (cTag.fieldNumber === 1 && cTag.wireType === 2) {
              camelot = cReader.readString().trim() || null
            } else if (cTag.fieldNumber === 2 && cTag.wireType === 2) {
              const rawColor = cReader.readString().trim()
              camelotColor = HEX_COLOR_RE.test(rawColor) ? rawColor : null
            } else {
              cReader.skipField(cTag.wireType)
            }
          }
        } else {
          kReader.skipField(kTag.wireType)
        }
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (bpm === null && key === null && camelot === null) {
    return null
  }
  const keyLabel = key ? (mode ? `${key} ${mode === 'major' ? 'Major' : 'Minor'}` : key) : null
  return {
    bpm,
    key,
    mode,
    keyLabel,
    camelot,
    camelotColor
  }
}

// --- 185: ON_PLATFORM_REPUTATION_TRAIT ---

export const decodeReputationTrait = (bytes: Uint8Array): DecodedReputationTrait => {
  const reader = new ProtoReader(bytes)
  let followers: number | null = null
  let playCount: number | null = null
  let monthlyListeners: number | null = null
  let isVerifiedTop = false
  let isVerifiedNested = false
  let aiPersona: 'confirmed' | 'likely' | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      const val = reader.readInt64Number()
      if (Number.isFinite(val) && val >= 0) followers = val
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      isVerifiedTop = reader.readBool()
    } else if (tag.fieldNumber === 3 && tag.wireType === 0) {
      const val = reader.readInt64Number()
      if (Number.isFinite(val) && val >= 0) playCount = val
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      const val = reader.readInt64Number()
      if (Number.isFinite(val) && val >= 0) monthlyListeners = val
    } else if (tag.fieldNumber === 9 && tag.wireType === 2) {
      const vReader = reader.readSubReader()
      while (vReader.hasMore()) {
        const vTag = vReader.readTag()
        if (!vTag) break
        if (vTag.fieldNumber === 2 && vTag.wireType === 0) {
          isVerifiedNested = vReader.readBool()
        } else if (vTag.fieldNumber === 3 && vTag.wireType === 2) {
          const aiReader = vReader.readSubReader()
          while (aiReader.hasMore()) {
            const aiTag = aiReader.readTag()
            if (!aiTag) break
            if (aiTag.fieldNumber === 1 && aiTag.wireType === 2) {
              aiReader.skipField(aiTag.wireType)
              aiPersona = 'confirmed'
            } else if (aiTag.fieldNumber === 2 && aiTag.wireType === 2) {
              aiReader.skipField(aiTag.wireType)
              if (aiPersona !== 'confirmed') {
                aiPersona = 'likely'
              }
            } else {
              aiReader.skipField(aiTag.wireType)
            }
          }
        } else {
          vReader.skipField(vTag.wireType)
        }
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  return {
    followers,
    playCount,
    monthlyListeners,
    isVerified: Boolean(isVerifiedTop || isVerifiedNested),
    aiPersona
  }
}

// --- 6: TRACK_DESCRIPTOR ---

export const decodeTrackDescriptors = (bytes: Uint8Array): SpotilocalTrackGenre[] | null => {
  const reader = new ProtoReader(bytes)
  const genres: SpotilocalTrackGenre[] = []

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const dReader = reader.readSubReader()
      let id = ''
      let name = ''
      let weight = 0
      let uri: string | null = null
      while (dReader.hasMore()) {
        const dTag = dReader.readTag()
        if (!dTag) break
        if (dTag.fieldNumber === 1 && dTag.wireType === 2) {
          id = dReader.readString().trim()
        } else if (dTag.fieldNumber === 2 && dTag.wireType === 5) {
          const rawWeight = dReader.readFloat32()
          weight = Number.isFinite(rawWeight) ? Math.round(rawWeight * 10_000) / 10_000 : 0
        } else if (dTag.fieldNumber === 4 && dTag.wireType === 2) {
          uri = dReader.readString().trim() || null
        } else if (dTag.fieldNumber === 5 && dTag.wireType === 2) {
          name = dReader.readString().trim()
        } else {
          dReader.skipField(dTag.wireType)
        }
      }
      if (id && name) {
        genres.push({ id, name, weight, uri })
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (genres.length === 0) {
    return null
  }
  genres.sort((a, b) => b.weight - a.weight)
  return genres
}

// --- 10: TRACK_V4 (ZigZag sint32!) ---

const BASE62_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'

export const hasTrackV4Catalog = (t4: DecodedTrackV4 | null | undefined): t4 is DecodedTrackV4 =>
  Boolean(
    t4 &&
    (t4.label !== null ||
      t4.releaseDate !== null ||
      t4.discNumber !== null ||
      t4.trackNumber !== null ||
      t4.durationMs !== null ||
      t4.popularity !== null ||
      t4.isrc !== null ||
      t4.languages.length > 0 ||
      t4.canonicalUri !== null ||
      t4.originalTitle !== null ||
      t4.versionTitle !== null)
  )

export const gidToSpotifyUri = (
  gid: Uint8Array,
  entityType: 'track' | 'album' | 'artist'
): string | null => {
  if (gid.byteLength !== 16) {
    return null
  }
  let value = 0n
  for (let i = 0; i < 16; i++) {
    value = (value << 8n) | BigInt(gid[i])
  }
  if (value === 0n) {
    return null
  }
  let encoded = ''
  while (value > 0n) {
    encoded = BASE62_ALPHABET[Number(value % 62n)] + encoded
    value /= 62n
  }
  return `spotify:${entityType}:${encoded.padStart(22, '0')}`
}

const bytesToLowerHex = (bytes: Uint8Array): string => {
  let out = ''
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, '0')
  }
  return out
}

const IMAGE_SIZE_TO_WIDTH: Record<number, number> = {
  0: 300, // DEFAULT
  1: 64, // SMALL
  2: 640, // LARGE
  3: 1200 // XLARGE
}

const decodeMetadataV4Image = (reader: ProtoReader): DecodedTrackV4Image | null => {
  let fileIdHex = ''
  let sizeEnum = 0
  let width = 0
  let height = 0

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const bytes = reader.readBytes()
      if (bytes.byteLength > 0 && bytes.byteLength <= 64) {
        fileIdHex = bytesToLowerHex(bytes)
      }
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      sizeEnum = reader.readInt32()
    } else if (tag.fieldNumber === 3 && tag.wireType === 0) {
      width = reader.readSint32()
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      height = reader.readSint32()
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!fileIdHex) {
    return null
  }
  const url = spotifyImageToUrl(`spotify:image:${fileIdHex}`)
  if (!url) {
    return null
  }
  const resolvedWidth = width > 0 ? width : (IMAGE_SIZE_TO_WIDTH[sizeEnum] ?? 300)
  const resolvedHeight = height > 0 ? height : resolvedWidth
  return { width: resolvedWidth, height: resolvedHeight, url }
}

const decodeMetadataV4ImageGroup = (reader: ProtoReader): DecodedTrackV4Image[] => {
  const images: DecodedTrackV4Image[] = []
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const img = decodeMetadataV4Image(reader.readSubReader())
      if (img) {
        images.push(img)
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return images
}

const decodeMetadataV4Artist = (reader: ProtoReader): { uri: string; name: string } | null => {
  let uri: string | null = null
  let name = ''
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      uri = gidToSpotifyUri(reader.readBytes(), 'artist')
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      name = reader.readString().trim()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return uri && name ? { uri, name } : null
}

const decodeZigZagDate = (reader: ProtoReader): DecodedReleaseDate | null => {
  let year = 0
  let month: number | undefined
  let day: number | undefined

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      year = reader.readSint32()
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      month = reader.readSint32()
    } else if (tag.fieldNumber === 3 && tag.wireType === 0) {
      day = reader.readSint32()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return formatDateParts(year, month, day)
}

const decodeExternalId = (reader: ProtoReader): { type: string; id: string } | null => {
  let type = ''
  let id = ''
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      type = reader.readString().trim().toLowerCase()
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      id = reader.readString().trim()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return type && id ? { type, id } : null
}

const classifyAllowedCountriesRestriction = (
  reader: ProtoReader
): 'empty' | 'non-empty' | 'none' => {
  let result: 'empty' | 'non-empty' | 'none' = 'none'
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    // spotify.metadata.Restriction field 2 = countries_allowed (empty string = blocked in market)
    if (tag.fieldNumber === 2 && tag.wireType === 2) {
      const bytes = reader.readBytes()
      result = bytes.byteLength === 0 ? 'empty' : 'non-empty'
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return result
}

const isAlternativeTrackPlayable = (reader: ProtoReader): boolean => {
  let fileCount = 0
  let sawEmptyAllowedCountries = false
  let sawNonEmptyAllowedCountries = false
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 11 && tag.wireType === 2) {
      const restriction = classifyAllowedCountriesRestriction(reader.readSubReader())
      if (restriction === 'empty') {
        sawEmptyAllowedCountries = true
      } else if (restriction === 'non-empty') {
        sawNonEmptyAllowedCountries = true
      }
    } else if (tag.fieldNumber === 12 && tag.wireType === 2) {
      // Only count format entry presence; do not retain or expose any audio file identifiers.
      reader.skipField(tag.wireType)
      fileCount += 1
    } else {
      reader.skipField(tag.wireType)
    }
  }
  const blockedByRestriction = sawEmptyAllowedCountries && !sawNonEmptyAllowedCountries
  return fileCount > 0 && !blockedByRestriction
}

export const decodeTrackV4 = (bytes: Uint8Array): DecodedTrackV4 | null => {
  const reader = new ProtoReader(bytes)
  let trackUri: string | null = null
  let trackName = ''
  let explicit: boolean | undefined
  let albumUri: string | null = null
  let albumName = ''
  const albumCoverImages: DecodedTrackV4Image[] = []
  const albumCoverGroupImages: DecodedTrackV4Image[] = []
  const artists: Array<{ uri: string; name: string }> = []
  let label: string | null = null
  let releaseDate: DecodedReleaseDate | null = null
  let discNumber: number | null = null
  let trackNumber: number | null = null
  let durationMs: number | null = null
  let popularity: number | null = null
  let isrc: string | null = null
  const languageSet = new Set<string>()
  let canonicalUri: string | null = null
  let originalTitle: string | null = null
  let versionTitle: string | null = null
  let ownFileCount = 0
  let ownSawEmptyAllowedCountries = false
  let ownSawNonEmptyAllowedCountries = false
  let hasPlayableAlternative = false
  let hasAny = false

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      trackUri = gidToSpotifyUri(reader.readBytes(), 'track')
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      trackName = reader.readString().trim()
    } else if (tag.fieldNumber === 3 && tag.wireType === 2) {
      const aReader = reader.readSubReader()
      while (aReader.hasMore()) {
        const aTag = aReader.readTag()
        if (!aTag) break
        if (aTag.fieldNumber === 1 && aTag.wireType === 2) {
          albumUri = gidToSpotifyUri(aReader.readBytes(), 'album')
        } else if (aTag.fieldNumber === 2 && aTag.wireType === 2) {
          albumName = aReader.readString().trim()
        } else if (aTag.fieldNumber === 5 && aTag.wireType === 2) {
          label = aReader.readString().trim() || null
          if (label) hasAny = true
        } else if (aTag.fieldNumber === 6 && aTag.wireType === 2) {
          releaseDate = decodeZigZagDate(aReader.readSubReader())
          if (releaseDate) hasAny = true
        } else if (aTag.fieldNumber === 9 && aTag.wireType === 2) {
          const img = decodeMetadataV4Image(aReader.readSubReader())
          if (img) albumCoverImages.push(img)
        } else if (aTag.fieldNumber === 17 && aTag.wireType === 2) {
          const groupImgs = decodeMetadataV4ImageGroup(aReader.readSubReader())
          if (groupImgs.length > 0) albumCoverGroupImages.push(...groupImgs)
        } else {
          aReader.skipField(aTag.wireType)
        }
      }
    } else if (tag.fieldNumber === 4 && tag.wireType === 2) {
      const artist = decodeMetadataV4Artist(reader.readSubReader())
      if (artist) artists.push(artist)
    } else if (tag.fieldNumber === 5 && tag.wireType === 0) {
      const val = reader.readSint32()
      if (val > 0) {
        trackNumber = val
        hasAny = true
      }
    } else if (tag.fieldNumber === 6 && tag.wireType === 0) {
      const val = reader.readSint32()
      if (val > 0) {
        discNumber = val
        hasAny = true
      }
    } else if (tag.fieldNumber === 7 && tag.wireType === 0) {
      const val = reader.readSint32()
      if (val > 0) {
        durationMs = val
        hasAny = true
      }
    } else if (tag.fieldNumber === 8 && tag.wireType === 0) {
      const val = reader.readSint32()
      if (val >= 0 && val <= 100) {
        popularity = val
        hasAny = true
      }
    } else if (tag.fieldNumber === 9 && tag.wireType === 0) {
      explicit = reader.readBool()
    } else if (tag.fieldNumber === 10 && tag.wireType === 2) {
      const ext = decodeExternalId(reader.readSubReader())
      if (ext && ext.type === 'isrc') {
        isrc = ext.id
        hasAny = true
      }
    } else if (tag.fieldNumber === 11 && tag.wireType === 2) {
      const restriction = classifyAllowedCountriesRestriction(reader.readSubReader())
      if (restriction === 'empty') {
        ownSawEmptyAllowedCountries = true
      } else if (restriction === 'non-empty') {
        ownSawNonEmptyAllowedCountries = true
      }
    } else if (tag.fieldNumber === 12 && tag.wireType === 2) {
      // Only count format entry presence; do not retain or expose any audio file identifiers.
      reader.skipField(tag.wireType)
      ownFileCount += 1
    } else if (tag.fieldNumber === 13 && tag.wireType === 2) {
      if (isAlternativeTrackPlayable(reader.readSubReader())) {
        hasPlayableAlternative = true
      }
    } else if (tag.fieldNumber === 22 && tag.wireType === 2) {
      const lang = reader.readString().trim()
      if (lang) {
        languageSet.add(lang)
        hasAny = true
      }
    } else if (tag.fieldNumber === 27 && tag.wireType === 2) {
      originalTitle = reader.readString().trim() || null
      if (originalTitle) hasAny = true
    } else if (tag.fieldNumber === 28 && tag.wireType === 2) {
      versionTitle = reader.readString().trim() || null
      if (versionTitle) hasAny = true
    } else if (tag.fieldNumber === 36 && tag.wireType === 2) {
      canonicalUri = reader.readString().trim() || null
      if (canonicalUri) hasAny = true
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const albumImages = albumCoverGroupImages.length > 0 ? albumCoverGroupImages : albumCoverImages
  const trackInfo: DecodedTrackV4Info | undefined =
    trackName && albumUri && albumName && albumImages.length > 0 && artists.length > 0
      ? {
          uri: trackUri,
          name: trackName,
          ...(typeof explicit === 'boolean' ? { explicit } : {}),
          durationMs,
          album: {
            uri: albumUri,
            name: albumName,
            images: albumImages
          },
          artists
        }
      : undefined

  const lookupTrackInfo: DecodedTrackV4LookupInfo | undefined = trackName
    ? {
        uri: trackUri,
        name: trackName,
        explicit: explicit === true,
        durationMs,
        album: {
          uri: albumUri,
          name: albumName,
          images: albumImages
        },
        artists
      }
    : undefined

  const ownBlockedByRestriction = ownSawEmptyAllowedCountries && !ownSawNonEmptyAllowedCountries
  const isPlayable: boolean | null =
    (ownFileCount > 0 && !ownBlockedByRestriction) || hasPlayableAlternative
      ? true
      : ownBlockedByRestriction || Boolean(lookupTrackInfo)
        ? false
        : null

  if (!hasAny && !trackInfo && !lookupTrackInfo) {
    return null
  }
  return {
    label,
    releaseDate,
    discNumber,
    trackNumber,
    durationMs,
    popularity,
    isrc,
    languages: Array.from(languageSet),
    canonicalUri,
    originalTitle,
    versionTitle,
    isPlayable,
    ...(trackInfo ? { trackInfo } : {}),
    ...(lookupTrackInfo ? { lookupTrackInfo } : {})
  }
}

// --- 9: ALBUM_V4 ---

export const decodeAlbumV4 = (bytes: Uint8Array): DecodedAlbumV4 | null => {
  const reader = new ProtoReader(bytes)
  let name: string | null = null
  let label: string | null = null
  let upc: string | null = null
  let ean: string | null = null
  let discEntries = 0
  let originalTitle: string | null = null
  let versionTitle: string | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 2 && tag.wireType === 2) {
      name = reader.readString().trim() || null
    } else if (tag.fieldNumber === 5 && tag.wireType === 2) {
      label = reader.readString().trim() || null
    } else if (tag.fieldNumber === 10 && tag.wireType === 2) {
      const ext = decodeExternalId(reader.readSubReader())
      if (ext?.type === 'upc') {
        upc = ext.id
      } else if (ext?.type === 'ean' && !ean) {
        ean = ext.id
      }
    } else if (tag.fieldNumber === 11 && tag.wireType === 2) {
      reader.skipField(tag.wireType)
      discEntries += 1
    } else if (tag.fieldNumber === 18 && tag.wireType === 2) {
      originalTitle = reader.readString().trim() || null
    } else if (tag.fieldNumber === 19 && tag.wireType === 2) {
      versionTitle = reader.readString().trim() || null
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const finalUpc = upc ?? ean
  const discCount = discEntries > 0 ? discEntries : null
  if (!name && !label && !finalUpc && discCount === null && !originalTitle && !versionTitle) {
    return null
  }
  return { name, label, upc: finalUpc, discCount, originalTitle, versionTitle }
}

// --- 183: PUBLISHING_METADATA_TRAIT ---

const decodePlainIntDate = (
  reader: ProtoReader,
  precision: SpotilocalReleaseDatePrecision
): DecodedReleaseDate | null => {
  let year = 0
  let month: number | undefined
  let day: number | undefined

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      year = reader.readInt32()
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      month = reader.readInt32()
    } else if (tag.fieldNumber === 3 && tag.wireType === 0) {
      day = reader.readInt32()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  if (precision === 'year') return formatDateParts(year)
  if (precision === 'month') return formatDateParts(year, month)
  return formatDateParts(year, month, day)
}

export const decodePublishingMetadata = (bytes: Uint8Array): DecodedPublishingMetadata | null => {
  const reader = new ProtoReader(bytes)
  let releaseDate: DecodedReleaseDate | null = null
  const copyrights: string[] = []

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const dateReader = reader.readSubReader()
      while (dateReader.hasMore()) {
        const dTag = dateReader.readTag()
        if (!dTag) break
        if (dTag.fieldNumber === 1 && dTag.wireType === 2) {
          releaseDate = decodePlainIntDate(dateReader.readSubReader(), 'year')
        } else if (dTag.fieldNumber === 2 && dTag.wireType === 2) {
          releaseDate = decodePlainIntDate(dateReader.readSubReader(), 'month')
        } else if (dTag.fieldNumber === 3 && dTag.wireType === 2) {
          releaseDate = decodePlainIntDate(dateReader.readSubReader(), 'day')
        } else {
          dateReader.skipField(dTag.wireType)
        }
      }
    } else if (tag.fieldNumber === 4 && tag.wireType === 2) {
      const text = reader.readString().trim()
      if (text) copyrights.push(text)
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!releaseDate && copyrights.length === 0) {
    return null
  }
  return { releaseDate, copyrights }
}

// --- 182: CONSUMPTION_EXPERIENCE_TRAIT ---

export const decodeConsumptionExperience = (bytes: Uint8Array): number | null => {
  const reader = new ProtoReader(bytes)
  let durationMs: number | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      const dReader = reader.readSubReader()
      let seconds = 0
      let nanos = 0
      while (dReader.hasMore()) {
        const dTag = dReader.readTag()
        if (!dTag) break
        if (dTag.fieldNumber === 1 && dTag.wireType === 0) {
          seconds = dReader.readInt64Number()
        } else if (dTag.fieldNumber === 2 && dTag.wireType === 0) {
          nanos = dReader.readInt32()
        } else {
          dReader.skipField(dTag.wireType)
        }
      }
      const total = Math.round(seconds * 1000 + nanos / 1_000_000)
      if (Number.isFinite(total) && total > 0) {
        durationMs = total
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  return durationMs
}

// --- 178: IDENTITY_TRAIT ---

const decodeNameUriRef = (reader: ProtoReader): { name: string; uri: string | null } | null => {
  let name = ''
  let uri: string | null = null
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      name = reader.readString().trim()
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      uri = reader.readString().trim() || null
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return name ? { name, uri } : null
}

export const decodeIdentityTrait = (bytes: Uint8Array): DecodedIdentityTrait | null => {
  const reader = new ProtoReader(bytes)
  let type: string | null = null
  let name: string | null = null
  let description: string | null = null
  let owner: { name: string; uri: string | null } | null = null
  const contributors: Array<{ name: string; uri: string | null }> = []

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 2) {
      type = reader.readString().trim() || null
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      name = reader.readString().trim() || null
    } else if (tag.fieldNumber === 3 && tag.wireType === 2) {
      description = reader.readString().trim() || null
    } else if (tag.fieldNumber === 4 && tag.wireType === 2) {
      owner = decodeNameUriRef(reader.readSubReader())
    } else if (tag.fieldNumber === 5 && tag.wireType === 2) {
      const contributor = decodeNameUriRef(reader.readSubReader())
      if (contributor) contributors.push(contributor)
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (!type && !name && !description && !owner && contributors.length === 0) {
    return null
  }
  return { type, name, description, owner, contributors }
}

// --- 205: LIST_METADATA_V2 ---

export const decodeListMetadataV2 = (bytes: Uint8Array): DecodedListMetadataV2 | null => {
  const reader = new ProtoReader(bytes)
  let name: string | null = null
  let trackCount: number | null = null
  let format: string | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 3 && tag.wireType === 2) {
      name = reader.readString().trim() || null
    } else if (tag.fieldNumber === 13 && tag.wireType === 0) {
      const count = reader.readInt64Number()
      if (Number.isFinite(count) && count >= 0) {
        trackCount = count
      }
    } else if (tag.fieldNumber === 23 && tag.wireType === 2) {
      format = reader.readString().trim() || null
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (name === null && trackCount === null && format === null) {
    return null
  }
  return { name, trackCount, format }
}

// --- 225: MIX_STATE (playlists only!) ---

export const decodeMixState = (bytes: Uint8Array): boolean => {
  const reader = new ProtoReader(bytes)
  let isMixed = false
  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      isMixed = reader.readBool()
    } else {
      reader.skipField(tag.wireType)
    }
  }
  return isMixed
}

// --- 237: THREEBAND_WAVEFORMS ---

export const decodeThreeBandWaveforms = (bytes: Uint8Array): SpotilocalWaveform | null => {
  const reader = new ProtoReader(bytes)
  let sampleRate = 44100
  let sampleWindowSizeMs = 0
  const rawLows: number[] = []
  const rawMids: number[] = []
  const rawHighs: number[] = []

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      const rate = reader.readInt32()
      if (rate > 0) sampleRate = rate
    } else if (tag.fieldNumber === 2 && tag.wireType === 0) {
      sampleWindowSizeMs = reader.readInt32()
    } else if (tag.fieldNumber === 3) {
      if (tag.wireType === 0) rawLows.push(reader.readInt32())
      else if (tag.wireType === 2) reader.readPackedInt32s(rawLows)
      else reader.skipField(tag.wireType)
    } else if (tag.fieldNumber === 4) {
      if (tag.wireType === 0) rawMids.push(reader.readInt32())
      else if (tag.wireType === 2) reader.readPackedInt32s(rawMids)
      else reader.skipField(tag.wireType)
    } else if (tag.fieldNumber === 5) {
      if (tag.wireType === 0) rawHighs.push(reader.readInt32())
      else if (tag.wireType === 2) reader.readPackedInt32s(rawHighs)
      else reader.skipField(tag.wireType)
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const sampleCount = Math.min(rawLows.length, rawMids.length, rawHighs.length)
  if (sampleCount <= 0 || sampleWindowSizeMs <= 0) {
    return null
  }

  const lows = new Uint8Array(sampleCount)
  const mids = new Uint8Array(sampleCount)
  const highs = new Uint8Array(sampleCount)
  const peaks = new Uint8Array(sampleCount)

  for (let i = 0; i < sampleCount; i++) {
    const l = clampByte(rawLows[i])
    const m = clampByte(rawMids[i])
    const h = clampByte(rawHighs[i])
    lows[i] = l
    mids[i] = m
    highs[i] = h
    peaks[i] = l >= m ? (l >= h ? l : h) : m >= h ? m : h
  }

  return {
    sampleRate,
    sampleWindowSizeMs,
    sampleCount,
    durationMs: Math.round(sampleCount * sampleWindowSizeMs),
    peaks,
    lows,
    mids,
    highs
  }
}

export const encodeWaveformWire = (waveform: SpotilocalWaveform): SpotilocalWaveformWire => ({
  sampleRate: waveform.sampleRate,
  sampleWindowSizeMs: waveform.sampleWindowSizeMs,
  sampleCount: waveform.sampleCount,
  durationMs: waveform.durationMs,
  peaks: bytesToBase64(waveform.peaks),
  lows: bytesToBase64(waveform.lows),
  mids: bytesToBase64(waveform.mids),
  highs: bytesToBase64(waveform.highs)
})

const maxPoolUint8 = (src: Uint8Array, outCount: number): Uint8Array => {
  const n = src.length
  const out = new Uint8Array(outCount)
  for (let b = 0; b < outCount; b++) {
    const start = Math.floor((b * n) / outCount)
    const end = Math.max(start + 1, Math.min(n, Math.floor(((b + 1) * n) / outCount)))
    let max = 0
    for (let i = start; i < end; i++) {
      if (src[i] > max) max = src[i]
    }
    out[b] = max
  }
  return out
}

export const binWaveformWire = (
  waveform: SpotilocalWaveform,
  bins: number
): SpotilocalWaveformWire => {
  if (!Number.isFinite(bins) || bins >= waveform.sampleCount) {
    return encodeWaveformWire(waveform)
  }
  const outCount = Math.max(1, Math.floor(bins))
  const lows = maxPoolUint8(waveform.lows, outCount)
  const mids = maxPoolUint8(waveform.mids, outCount)
  const highs = maxPoolUint8(waveform.highs, outCount)
  const peaks = maxPoolUint8(waveform.peaks, outCount)
  return {
    sampleRate: waveform.sampleRate,
    sampleWindowSizeMs: waveform.durationMs / outCount,
    sampleCount: outCount,
    durationMs: waveform.durationMs,
    peaks: bytesToBase64(peaks),
    lows: bytesToBase64(lows),
    mids: bytesToBase64(mids),
    highs: bytesToBase64(highs)
  }
}

// --- 217: BEATS ---

export const decodeBeats = (bytes: Uint8Array): SpotilocalBeats | null => {
  const reader = new ProtoReader(bytes)
  let beatsPerBar = 4
  const parsed: Array<{ timeMs: number; value: number }> = []

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 0) {
      const bpb = reader.readUint32()
      if (bpb > 0 && bpb <= 255) beatsPerBar = bpb
    } else if (tag.fieldNumber === 2 && tag.wireType === 2) {
      const bReader = reader.readSubReader()
      // Proto3 omits default-zero float `time = 0.0` on the wire (common on beat 0 of electronic/DJ tracks).
      let timeSec = 0
      let value = 0
      let hasAnyField = false
      while (bReader.hasMore()) {
        const bTag = bReader.readTag()
        if (!bTag) break
        hasAnyField = true
        if (bTag.fieldNumber === 1 && bTag.wireType === 5) {
          timeSec = bReader.readFloat32()
        } else if (bTag.fieldNumber === 3 && bTag.wireType === 0) {
          value = bReader.readUint32()
        } else {
          bReader.skipField(bTag.wireType)
        }
      }
      if (hasAnyField && Number.isFinite(timeSec) && timeSec >= 0) {
        const timeMs = timeSec * 1000
        if (Number.isFinite(Math.fround(timeMs))) {
          parsed.push({ timeMs, value })
        }
      }
    } else {
      reader.skipField(tag.wireType)
    }
  }

  const count = parsed.length
  if (count === 0) {
    return null
  }

  let needsSort = false
  for (let i = 1; i < count; i++) {
    if (parsed[i].timeMs < parsed[i - 1].timeMs) {
      needsSort = true
      break
    }
  }
  if (needsSort) {
    parsed.sort((a, b) => a.timeMs - b.timeMs)
  }

  const timesMs = new Float32Array(count)
  const beatInBar = new Uint8Array(count)
  const barIndices = new Uint16Array(count)
  let barIdx = 0
  let prevBeatVal = 0

  for (let i = 0; i < count; i++) {
    timesMs[i] = parsed[i].timeMs
    const beatVal = Math.max(0, Math.min(255, parsed[i].value))
    beatInBar[i] = beatVal
    if (i > 0 && (beatVal === 1 || (beatVal > 0 && prevBeatVal > 0 && beatVal <= prevBeatVal))) {
      barIdx = Math.min(65_535, barIdx + 1)
    }
    barIndices[i] = barIdx
    prevBeatVal = beatVal
  }

  return {
    beatsPerBar,
    count,
    timesMs,
    beatInBar,
    barIndices
  }
}

export const encodeBeatsWire = (beats: SpotilocalBeats): SpotilocalBeatsWire => ({
  beatsPerBar: beats.beatsPerBar,
  count: beats.count,
  timesMs: float32ArrayToLittleEndianBase64(beats.timesMs),
  beatInBar: bytesToBase64(beats.beatInBar),
  barIndices: uint16ArrayToLittleEndianBase64(beats.barIndices)
})

// --- 218: VOCAL_ACTIVITY ---

export const decodeVocalActivity = (bytes: Uint8Array): SpotilocalVocals | null => {
  const reader = new ProtoReader(bytes)
  let sampleRate = 0
  let hopSize = 0
  let rawActivity: Uint8Array | null = null

  while (reader.hasMore()) {
    const tag = reader.readTag()
    if (!tag) break
    if (tag.fieldNumber === 1 && tag.wireType === 5) {
      sampleRate = reader.readFloat32()
    } else if (tag.fieldNumber === 4 && tag.wireType === 0) {
      hopSize = reader.readInt32()
    } else if (tag.fieldNumber === 5 && tag.wireType === 2) {
      rawActivity = reader.readBytes()
    } else {
      reader.skipField(tag.wireType)
    }
  }

  if (
    !rawActivity ||
    rawActivity.byteLength === 0 ||
    !Number.isFinite(sampleRate) ||
    sampleRate <= 0 ||
    hopSize <= 0
  ) {
    return null
  }

  const activity = new Uint8Array(rawActivity.byteLength)
  let peak = 0
  for (let i = 0; i < rawActivity.byteLength; i++) {
    const val = Math.min(100, rawActivity[i])
    activity[i] = val
    if (val > peak) peak = val
  }

  const sampleWindowSizeMs = (hopSize / sampleRate) * 1000
  const sampleCount = activity.length
  const durationMs = Math.round(sampleCount * sampleWindowSizeMs)
  if (
    !Number.isFinite(sampleWindowSizeMs) ||
    sampleWindowSizeMs <= 0 ||
    sampleWindowSizeMs > Number.MAX_SAFE_INTEGER ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0
  ) {
    return null
  }
  return {
    sampleRate,
    sampleWindowSizeMs,
    sampleCount,
    durationMs,
    peak,
    activity
  }
}

export const encodeVocalsWire = (vocals: SpotilocalVocals): SpotilocalVocalsWire => ({
  sampleRate: vocals.sampleRate,
  sampleWindowSizeMs: vocals.sampleWindowSizeMs,
  sampleCount: vocals.sampleCount,
  durationMs: vocals.durationMs,
  peak: vocals.peak,
  activity: bytesToBase64(vocals.activity)
})

export const binVocalsWire = (vocals: SpotilocalVocals, bins: number): SpotilocalVocalsWire => {
  if (!Number.isFinite(bins) || bins >= vocals.sampleCount) {
    return encodeVocalsWire(vocals)
  }
  const outCount = Math.max(1, Math.floor(bins))
  const pooled = maxPoolUint8(vocals.activity, outCount)
  return {
    sampleRate: vocals.sampleRate,
    sampleWindowSizeMs: vocals.durationMs / outCount,
    sampleCount: outCount,
    durationMs: vocals.durationMs,
    peak: vocals.peak,
    activity: bytesToBase64(pooled)
  }
}

// --- Passive /color-lyrics/v2/track/<id> JSON ---

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value))

export const decodeColorLyrics = (payload: unknown): SpotilocalLyrics | null => {
  if (!isRecord(payload)) {
    return null
  }
  const lyrics = isRecord(payload.lyrics) ? payload.lyrics : null
  if (!lyrics) {
    return null
  }

  const syncType: 'line' | 'unsynced' =
    typeof lyrics.syncType === 'string' && lyrics.syncType.toUpperCase() === 'LINE_SYNCED'
      ? 'line'
      : 'unsynced'
  const isCapped =
    typeof lyrics.capStatus === 'string' && lyrics.capStatus.toUpperCase() === 'CAPPED'
  const language =
    typeof lyrics.language === 'string' && lyrics.language.trim() ? lyrics.language.trim() : null
  const isRtl = Boolean(lyrics.isRtlLanguage)
  const provider =
    (typeof lyrics.providerDisplayName === 'string' && lyrics.providerDisplayName.trim()) ||
    (typeof lyrics.provider === 'string' && lyrics.provider.trim()) ||
    null

  if (isCapped) {
    // Do not misread previewLines as full lyrics when Spotify reports CAPPED.
    return {
      syncType,
      language,
      isRtl,
      provider,
      isCapped: true,
      lines: []
    }
  }

  const rawLines = Array.isArray(lyrics.lines) ? lyrics.lines : []
  const lines: SpotilocalLyricLine[] = []
  for (const rawLine of rawLines) {
    if (!isRecord(rawLine)) continue
    const words = typeof rawLine.words === 'string' ? rawLine.words : ''
    let startTimeMs: number | null = null
    if (
      syncType === 'line' &&
      rawLine.startTimeMs !== undefined &&
      rawLine.startTimeMs !== null &&
      !(typeof rawLine.startTimeMs === 'string' && rawLine.startTimeMs.trim() === '')
    ) {
      const parsed = Number(rawLine.startTimeMs)
      if (Number.isFinite(parsed) && parsed >= 0) {
        startTimeMs = Math.round(parsed)
      }
    }
    lines.push({ startTimeMs, words })
  }

  if (lines.length === 0) {
    return null
  }

  return {
    syncType,
    language,
    isRtl,
    provider,
    isCapped: false,
    lines
  }
}
