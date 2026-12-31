import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockNetFetch = vi.fn()

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  },
  net: {
    fetch: (...args: unknown[]) => mockNetFetch(...args)
  }
}))

vi.mock('../../disk-storage', () => ({
  settingsDiskStore: { store: {} }
}))

vi.mock('../../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(() => {
      throw new Error('ENOENT')
    }),
    existsSync: vi.fn().mockReturnValue(false)
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

import { ProtoDecodeError, ProtoReader } from './proto-reader'
import {
  binVocalsWire,
  binWaveformWire,
  decodeAlbumV4,
  decodeAudioAttributesV2,
  decodeBatchedExtensionResponse,
  decodeBeats,
  decodeCanvasV1,
  decodeColorLyrics,
  decodeConsumptionExperience,
  decodeIdentityTrait,
  decodeListMetadataV2,
  decodeMixState,
  decodePublishingMetadata,
  decodeReputationTrait,
  decodeThreeBandWaveforms,
  decodeTrackDescriptors,
  decodeTrackV4,
  decodeVisualIdentity,
  decodeVocalActivity,
  encodeBeatsWire,
  EXT_ALBUM_V4,
  EXT_AUDIO_ATTRIBUTES_V2,
  EXT_CANVAS_V1,
  EXT_IDENTITY_TRAIT,
  EXT_MIX_STATE,
  EXT_ON_PLATFORM_REPUTATION_TRAIT,
  EXT_PUBLISHING_METADATA_TRAIT,
  EXT_THREEBAND_WAVEFORMS,
  EXT_TRACK_V4,
  EXT_VISUAL_IDENTITY_TRAIT,
  gidToSpotifyUri
} from './decoders'
import { ExtendedMetadataCache } from './cache'
import {
  canonicalizeContextUriForFetch,
  EXTENDED_METADATA_ENDPOINT,
  ExtendedMetadataFetcher
} from './fetcher'
import { applicationStore } from '../../state'

// --- Minimal test-only Protobuf wire encoder ---

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((acc, p) => acc + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

const varint = (value: number | bigint): Uint8Array => {
  let v = typeof value === 'bigint' ? value : BigInt(value)
  if (v < 0n) {
    v = (1n << 64n) + v
  }
  const bytes: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v !== 0n) b |= 0x80
    bytes.push(b)
  } while (v !== 0n)
  return new Uint8Array(bytes)
}

const zigzag32 = (n: number): number => ((n << 1) ^ (n >> 31)) >>> 0

const tag = (fieldNumber: number, wireType: number): Uint8Array =>
  varint((fieldNumber << 3) | wireType)

const pbVarint = (fieldNumber: number, value: number | bigint): Uint8Array =>
  concatBytes(tag(fieldNumber, 0), varint(value))

const pbSint32 = (fieldNumber: number, value: number): Uint8Array =>
  pbVarint(fieldNumber, zigzag32(value))

const pbFloat32 = (fieldNumber: number, value: number): Uint8Array => {
  const buf = new ArrayBuffer(4)
  new DataView(buf).setFloat32(0, value, true)
  return concatBytes(tag(fieldNumber, 5), new Uint8Array(buf))
}

const pbFloat64 = (fieldNumber: number, value: number): Uint8Array => {
  const buf = new ArrayBuffer(8)
  new DataView(buf).setFloat64(0, value, true)
  return concatBytes(tag(fieldNumber, 1), new Uint8Array(buf))
}

const pbBytes = (fieldNumber: number, payload: Uint8Array): Uint8Array =>
  concatBytes(tag(fieldNumber, 2), varint(payload.byteLength), payload)

const pbString = (fieldNumber: number, value: string): Uint8Array =>
  pbBytes(fieldNumber, new TextEncoder().encode(value))

const pbMessage = (fieldNumber: number, ...fields: Uint8Array[]): Uint8Array =>
  pbBytes(fieldNumber, concatBytes(...fields))

const pbPackedInt32 = (fieldNumber: number, values: number[]): Uint8Array =>
  pbBytes(fieldNumber, concatBytes(...values.map((v) => varint(v))))

const buildBatchedResponse = (
  entries: Array<{
    kind: number
    entityUri: string
    statusCode: number
    etag?: string
    ttl?: number
    value?: Uint8Array | null
  }>
): Uint8Array => {
  const byKind = new Map<number, typeof entries>()
  for (const e of entries) {
    const list = byKind.get(e.kind) ?? []
    list.push(e)
    byKind.set(e.kind, list)
  }
  const arrays: Uint8Array[] = []
  for (const [kind, items] of byKind.entries()) {
    const entityFields = items.map((item) => {
      const header = pbMessage(
        1,
        pbVarint(1, item.statusCode),
        ...(item.etag ? [pbString(2, item.etag)] : []),
        ...(item.ttl !== undefined ? [pbVarint(4, item.ttl)] : [])
      )
      const parts = [header, pbString(2, item.entityUri)]
      if (item.value !== undefined && item.value !== null) {
        parts.push(pbMessage(3, pbString(1, 'type.googleapis.com/test'), pbBytes(2, item.value)))
      }
      return pbMessage(3, ...parts)
    })
    arrays.push(pbMessage(2, pbVarint(2, kind), ...entityFields))
  }
  return concatBytes(...arrays)
}

const makeBinaryResponse = (
  bytes: Uint8Array,
  init: { status?: number; headers?: Record<string, string> } = {}
) => {
  const status = init.status ?? 200
  const headers = new Headers(init.headers)
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) {
        controller.enqueue(bytes)
      }
      controller.close()
    }
  })
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body: stream,
    arrayBuffer: async () => bytes.slice().buffer
  } as unknown as Response
}

describe('ProtoReader', () => {
  it('reads varints, zigzag sint32, signed int64, float32/64 LE, packed int32, and skips groups/unknown fields', () => {
    const payload = concatBytes(
      pbVarint(1, 150),
      pbSint32(2, -42),
      pbFloat32(3, 12.5),
      pbFloat64(4, 128.125),
      pbPackedInt32(5, [1, 2, -3]),
      pbString(6, 'hello'),
      tag(7, 3), // deprecated start-group
      pbVarint(1, 999),
      tag(7, 4), // matching end-group
      pbVarint(8, -1n)
    )
    const r = new ProtoReader(payload)
    const vals: Record<number, unknown> = {}
    while (r.hasMore()) {
      const t = r.readTag()!
      if (t.fieldNumber === 1) vals[1] = r.readUint32()
      else if (t.fieldNumber === 2) vals[2] = r.readSint32()
      else if (t.fieldNumber === 3) vals[3] = r.readFloat32()
      else if (t.fieldNumber === 4) vals[4] = r.readFloat64()
      else if (t.fieldNumber === 5) {
        const out: number[] = []
        r.readPackedInt32s(out)
        vals[5] = out
      } else if (t.fieldNumber === 6) vals[6] = r.readString()
      else if (t.fieldNumber === 8) vals[8] = r.readInt64Number()
      else r.skipField(t.wireType)
    }
    expect(vals[1]).toBe(150)
    expect(vals[2]).toBe(-42)
    expect(vals[3]).toBeCloseTo(12.5)
    expect(vals[4]).toBeCloseTo(128.125)
    expect(vals[5]).toEqual([1, 2, -3])
    expect(vals[6]).toBe('hello')
    expect(vals[8]).toBe(-1)
  })

  it('throws ProtoDecodeError on truncated inputs, invalid field number 0, unsupported wire types, and depth > 32', () => {
    expect(() => new ProtoReader(new Uint8Array([0x00])).readTag()).toThrow(ProtoDecodeError)
    // Truncated varint (continuation bit set on final byte)
    expect(() => new ProtoReader(new Uint8Array([0x80, 0x80])).readUint32()).toThrow(
      ProtoDecodeError
    )
    expect(() => new ProtoReader(new Uint8Array([0x0e])).skipField(6)).toThrow(ProtoDecodeError)
    // Unterminated deprecated start-group (wireType 3 without matching wireType 4)
    expect(() => new ProtoReader(concatBytes(tag(7, 3), pbVarint(1, 42))).skipField(3)).toThrow(
      ProtoDecodeError
    )
    // Build 34 nested submessages to exceed MAX_PROTO_DEPTH (32)
    let nested: Uint8Array = new Uint8Array([0x08, 0x01])
    for (let i = 0; i < 34; i++) {
      nested = pbBytes(1, nested)
    }
    expect(() => {
      let reader = new ProtoReader(nested)
      while (reader.hasMore()) {
        const t = reader.readTag()
        if (!t || t.wireType !== 2) break
        reader = reader.readSubReader()
      }
    }).toThrow(ProtoDecodeError)
  })
})

describe('Extended metadata protobuf & lyrics decoders', () => {
  it('decodes BatchedExtensionResponse including 304 Not Modified and isolates malformed entities', () => {
    const valid = buildBatchedResponse([
      {
        kind: EXT_MIX_STATE,
        entityUri: 'spotify:playlist:abc',
        statusCode: 200,
        etag: 'e1',
        ttl: 600,
        value: pbVarint(1, 1)
      },
      {
        kind: EXT_MIX_STATE,
        entityUri: 'spotify:playlist:cached',
        statusCode: 304,
        etag: 'e2',
        ttl: 300,
        value: null
      }
    ])
    const items = decodeBatchedExtensionResponse(valid)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      extensionKind: EXT_MIX_STATE,
      entityUri: 'spotify:playlist:abc',
      statusCode: 200,
      etag: 'e1',
      cacheTtlInSeconds: 600
    })
    expect(items[1]).toMatchObject({
      extensionKind: EXT_MIX_STATE,
      entityUri: 'spotify:playlist:cached',
      statusCode: 304,
      etag: 'e2',
      cacheTtlInSeconds: 300,
      value: null
    })
  })

  it('decodes 179 VISUAL_IDENTITY_TRAIT RGBA defaults, alpha hex, 0-byte black, curated fallback, and widescreen/banner images', () => {
    const rgba = (r: number, g: number, b: number, a?: number) =>
      concatBytes(
        ...(r ? [pbVarint(1, r)] : []),
        ...(g ? [pbVarint(2, g)] : []),
        ...(b ? [pbVarint(3, b)] : []),
        ...(a !== undefined ? [pbVarint(4, a)] : [])
      )
    const contrast = pbMessage(
      1,
      pbBytes(1, new Uint8Array(0)), // 0-byte Rgba -> #000000
      pbBytes(2, rgba(16, 32, 48, 128)), // alpha < 255 -> #10203080
      pbBytes(3, rgba(255, 255, 255)) // omitted alpha -> #ffffff
    )
    const colorSet = pbMessage(
      2,
      contrast,
      pbBytes(4, rgba(29, 185, 84)) // accent #1db954
    )
    const makeImgInst = (url: string, size: number) =>
      pbMessage(1, pbMessage(1, pbString(1, url)), pbVarint(2, size))
    const square = pbMessage(
      1,
      makeImgInst('https://i.scdn.co/image/sq-small', 1),
      makeImgInst('https://i.scdn.co/image/sq-large', 3),
      colorSet
    )
    const widescreen = pbMessage(2, makeImgInst('https://i.scdn.co/image/wide-16x9', 3), colorSet)
    const decoded = decodeVisualIdentity(concatBytes(square, widescreen))
    expect(decoded?.colors?.accent).toBe('#1db954')
    expect(decoded?.colors?.minContrast?.background).toBe('#000000')
    expect(decoded?.colors?.minContrast?.backgroundTinted).toBe('#10203080')
    expect(decoded?.colors?.minContrast?.text).toBe('#ffffff')
    expect(decoded?.square?.images.small).toBe('https://i.scdn.co/image/sq-small')
    expect(decoded?.square?.images.large).toBe('https://i.scdn.co/image/sq-large')
    expect(decoded?.widescreen?.images.large).toBe('https://i.scdn.co/image/wide-16x9')
    expect(decoded?.wideBanner?.images.large).toBe('https://i.scdn.co/image/wide-16x9')

    // Field 6 (wide_full_bleed) falls through to wideBanner when field 2 (sixteen_by_nine) is absent
    const bannerOnly = decodeVisualIdentity(
      pbMessage(6, makeImgInst('https://i.scdn.co/image/banner', 3))
    )
    expect(bannerOnly?.widescreen).toBeNull()
    expect(bannerOnly?.wideBanner?.images.large).toBe('https://i.scdn.co/image/banner')

    // Field 7 (curated_color) fallback when square has no extracted colors
    const curatedOnly = decodeVisualIdentity(pbMessage(7, pbBytes(4, rgba(10, 20, 30))))
    expect(curatedOnly?.colors?.accent).toBe('#0a141e')

    // Spotify's 179 widescreen ab6742d3 thumbnails invert size=2 (53b7, 1280x720) vs size=3 (52b7, 640x360)
    const hdUrl = 'https://i.scdn.co/image/ab6742d3000053b7f4a9ea2f20e596465de0ccec'
    const sdUrl = 'https://i.scdn.co/image/ab6742d3000052b7f4a9ea2f20e596465de0ccec'
    const invertedWide = decodeVisualIdentity(
      pbMessage(2, makeImgInst(hdUrl, 2), makeImgInst(sdUrl, 3))
    )
    expect(invertedWide?.widescreen?.images).toEqual({
      small: sdUrl,
      medium: hdUrl,
      large: hdUrl
    })
  })

  it('decodes 16 CANVAS_V1 accepting video/looping/random, rejecting image/gif and non-mp4 URLs, and selecting largest poster', () => {
    const validBytes = concatBytes(
      pbString(2, 'https://canvaz.scdn.co/upload/artist/clip.mp4'),
      pbVarint(4, 2), // VIDEO_LOOPING
      pbMessage(
        6,
        pbString(1, 'spotify:artist:ar1'),
        pbString(2, 'Artist One'),
        pbString(3, 'https://i.scdn.co/image/avatar')
      ),
      pbString(8, 'uploader'),
      pbMessage(
        13,
        pbVarint(1, 300),
        pbVarint(2, 300),
        pbString(3, 'https://i.scdn.co/image/small-thumb')
      ),
      pbMessage(
        13,
        pbVarint(1, 640),
        pbVarint(2, 640),
        pbString(3, 'https://i.scdn.co/image/large-thumb')
      )
    )
    expect(decodeCanvasV1(validBytes)).toEqual({
      url: 'https://canvaz.scdn.co/upload/artist/clip.mp4',
      poster: 'https://i.scdn.co/image/large-thumb',
      type: 'video_looping',
      artist: {
        uri: 'spotify:artist:ar1',
        name: 'Artist One',
        avatar: 'https://i.scdn.co/image/avatar'
      },
      uploadedBy: 'uploader'
    })

    // Type 0 (IMAGE) rejected
    expect(
      decodeCanvasV1(concatBytes(pbString(2, 'https://canvaz.scdn.co/x.mp4'), pbVarint(4, 0)))
    ).toBeNull()
    // Type 4 (GIF) rejected
    expect(
      decodeCanvasV1(concatBytes(pbString(2, 'https://canvaz.scdn.co/x.mp4'), pbVarint(4, 4)))
    ).toBeNull()
    // Non-mp4 URL rejected
    expect(
      decodeCanvasV1(concatBytes(pbString(2, 'https://canvaz.scdn.co/x.jpg'), pbVarint(4, 1)))
    ).toBeNull()
  })

  it('decodes 222 AUDIO_ATTRIBUTES_V2, 185 ON_PLATFORM_REPUTATION_TRAIT, 6 TRACK_DESCRIPTOR', () => {
    // 222: raw float64 BPM + Key submessage (1=pitch, 2=mode, 3=Camelot submessage)
    const audioBytes = concatBytes(
      pbFloat64(1, 128.0056),
      pbMessage(
        2,
        pbString(1, 'A'),
        pbVarint(2, 1), // minor -> "A Minor"
        pbMessage(3, pbString(1, '8A'), pbString(2, '#12ab34'))
      )
    )
    expect(decodeAudioAttributesV2(audioBytes)).toEqual({
      bpm: 128.0056,
      key: 'A',
      mode: 'minor',
      keyLabel: 'A Minor',
      camelot: '8A',
      camelotColor: '#12ab34'
    })
    expect(decodeAudioAttributesV2(new Uint8Array(0))).toBeNull()

    // 185: unverified 200 OK -> isVerified: false; nested verification + aiPersona
    expect(decodeReputationTrait(pbVarint(1, 1234))).toEqual({
      followers: 1234,
      playCount: null,
      monthlyListeners: null,
      isVerified: false,
      aiPersona: null
    })
    expect(
      decodeReputationTrait(
        concatBytes(
          pbVarint(3, 987654321), // play_count
          pbVarint(4, 42000), // monthly_listeners
          pbMessage(
            9,
            pbVarint(2, 1), // is_verified
            pbMessage(3, pbBytes(2, new Uint8Array(0))) // likely AI persona
          )
        )
      )
    ).toEqual({
      followers: null,
      playCount: 987654321,
      monthlyListeners: 42000,
      isVerified: true,
      aiPersona: 'likely'
    })

    // 6: genres sorted by descending weight (1=id, 2=weight, 4=uri, 5=name)
    const genreBytes = concatBytes(
      pbMessage(1, pbString(1, 'g2'), pbFloat32(2, 0.4), pbString(5, 'Indie')),
      pbMessage(
        1,
        pbString(1, 'g1'),
        pbFloat32(2, 0.9),
        pbString(4, 'spotify:genre:synthpop'),
        pbString(5, 'Synthpop')
      )
    )
    expect(decodeTrackDescriptors(genreBytes)).toEqual([
      { id: 'g1', name: 'Synthpop', weight: expect.closeTo(0.9, 4), uri: 'spotify:genre:synthpop' },
      { id: 'g2', name: 'Indie', weight: expect.closeTo(0.4, 4), uri: null }
    ])
  })

  it('decodes 10 TRACK_V4 (ZigZag sint32 + languages), 183 PUBLISHING_METADATA (zero-date guard), 9 ALBUM_V4, 182, 178, 205, 225', () => {
    // 10 TRACK_V4 (field 3=album[5=label,6=date], 5=number/trackNumber, 6=discNumber, 7=durationMs, 8=popularity, 10=extId, 22=language, 36=canonicalUri)
    const trackV4Bytes = concatBytes(
      pbMessage(
        3,
        pbString(5, 'RCA Records'),
        pbMessage(6, pbSint32(1, 1987), pbSint32(2, 11), pbSint32(3, 16))
      ),
      pbSint32(5, 6), // trackNumber (`number`)
      pbSint32(6, 2), // discNumber (`disc_number`)
      pbSint32(7, 213573), // durationMs
      pbSint32(8, 84), // popularity
      pbMessage(10, pbString(1, 'isrc'), pbString(2, 'GBARL9300135')),
      pbString(22, 'en'),
      pbString(22, 'fr'),
      pbString(36, 'spotify:track:canonical123')
    )
    expect(decodeTrackV4(trackV4Bytes)).toEqual({
      label: 'RCA Records',
      releaseDate: { date: '1987-11-16', precision: 'day' },
      discNumber: 2,
      trackNumber: 6,
      durationMs: 213573,
      popularity: 84,
      isrc: 'GBARL9300135',
      languages: ['en', 'fr'],
      canonicalUri: 'spotify:track:canonical123',
      originalTitle: null,
      versionTitle: null,
      isPlayable: null
    })

    // 183 PUBLISHING_METADATA_TRAIT (field 1=releaseDate[3=day], 4=copyrights)
    expect(
      decodePublishingMetadata(
        concatBytes(
          pbMessage(1, pbMessage(3, pbVarint(1, 2024), pbVarint(2, 5), pbVarint(3, 10))),
          pbString(4, '2024 Label')
        )
      )
    ).toEqual({
      releaseDate: { date: '2024-05-10', precision: 'day' },
      copyrights: ['2024 Label']
    })
    // Zero year must NEVER emit '0000-00-00'
    expect(
      decodePublishingMetadata(
        pbMessage(1, pbMessage(3, pbVarint(1, 0), pbVarint(2, 0), pbVarint(3, 0)))
      )
    ).toBeNull()

    // 9 ALBUM_V4 (field 2=name, 5=label, 10=external_id)
    expect(
      decodeAlbumV4(
        concatBytes(
          pbString(2, 'Whenever You Need Somebody'),
          pbString(5, 'RCA'),
          pbMessage(10, pbString(1, 'upc'), pbString(2, '0078635682229'))
        )
      )
    ).toEqual({
      name: 'Whenever You Need Somebody',
      label: 'RCA',
      upc: '0078635682229',
      discCount: null,
      originalTitle: null,
      versionTitle: null
    })

    // 182 CONSUMPTION_EXPERIENCE_TRAIT
    expect(
      decodeConsumptionExperience(pbMessage(1, pbVarint(1, 185), pbVarint(2, 500_000_000)))
    ).toBe(185_500)

    // 178 IDENTITY_TRAIT (1=type, 2=name, 3=description, 4=owner, 5=contributors)
    expect(
      decodeIdentityTrait(
        concatBytes(
          pbString(1, 'playlist'),
          pbString(2, 'Mix Playlist'),
          pbString(3, 'Desc'),
          pbMessage(4, pbString(1, 'Owner Name'), pbString(2, 'spotify:user:owner')),
          pbMessage(5, pbString(1, 'Contrib'), pbString(2, 'spotify:user:contrib'))
        )
      )
    ).toEqual({
      type: 'playlist',
      name: 'Mix Playlist',
      description: 'Desc',
      owner: { name: 'Owner Name', uri: 'spotify:user:owner' },
      contributors: [{ name: 'Contrib', uri: 'spotify:user:contrib' }]
    })

    // 205 LIST_METADATA_V2 (3=name, 13=trackCount, 23=format)
    expect(
      decodeListMetadataV2(
        concatBytes(pbString(3, 'List Name'), pbVarint(13, 42), pbString(23, 'editorial'))
      )
    ).toEqual({
      name: 'List Name',
      trackCount: 42,
      format: 'editorial'
    })

    // 225 MIX_STATE
    expect(decodeMixState(new Uint8Array(0))).toBe(false)
    expect(decodeMixState(pbVarint(1, 0))).toBe(false)
    expect(decodeMixState(pbVarint(1, 1))).toBe(true)
  })

  it('decodes gidToSpotifyUri and full EXT_TRACK_V4 trackInfo (cover_group, legacy cover, artists, explicit)', () => {
    // 16-byte GID -> 22-char base62 Spotify URI (rejects all-zero and wrong-length GIDs)
    expect(gidToSpotifyUri(new Uint8Array(16), 'track')).toBeNull()
    const lastByte61 = new Uint8Array(16)
    lastByte61[15] = 61
    expect(gidToSpotifyUri(lastByte61, 'album')).toBe('spotify:album:000000000000000000000Z')
    const lastByte35 = new Uint8Array(16)
    lastByte35[15] = 35
    expect(gidToSpotifyUri(lastByte35, 'track')).toBe('spotify:track:000000000000000000000z')
    expect(gidToSpotifyUri(new Uint8Array(15), 'track')).toBeNull()
    expect(gidToSpotifyUri(new Uint8Array(17), 'track')).toBeNull()

    const trackGid = new Uint8Array(16)
    trackGid[15] = 1
    const albumGid = new Uint8Array(16)
    albumGid[15] = 2
    const artistGid = new Uint8Array(16)
    artistGid[15] = 3
    const fileIdSmall = Uint8Array.from({ length: 20 }, (_, i) => i + 1)
    const fileIdLarge = Uint8Array.from({ length: 20 }, (_, i) => 0xa0 + i)
    const hexOf = (bytes: Uint8Array) =>
      Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

    const fullTrackV4Bytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'Krack (Release B)'),
      pbMessage(
        3,
        pbBytes(1, albumGid),
        pbString(2, 'Nite Versions'),
        pbString(5, 'PIAS'),
        pbMessage(
          17, // cover_group (width/height are ZigZag sint32 per metadata.proto!)
          pbMessage(1, pbBytes(1, fileIdSmall), pbVarint(2, 1), pbSint32(3, 64), pbSint32(4, 64)),
          pbMessage(1, pbBytes(1, fileIdLarge), pbVarint(2, 2), pbSint32(3, 640), pbSint32(4, 640)),
          pbMessage(1, pbBytes(1, fileIdLarge), pbVarint(2, 3)) // omitted width/height -> XLARGE enum (1200 > 640)
        )
      ),
      pbMessage(4, pbBytes(1, artistGid), pbString(2, 'Soulwax')),
      pbSint32(7, 326387),
      pbVarint(9, 1), // explicit = true
      pbString(36, 'spotify:track:0000000000000000000001')
    )
    const decoded = decodeTrackV4(fullTrackV4Bytes)
    expect(decoded?.trackInfo).toEqual({
      uri: 'spotify:track:0000000000000000000001',
      name: 'Krack (Release B)',
      durationMs: 326387,
      explicit: true,
      album: {
        uri: 'spotify:album:0000000000000000000002',
        name: 'Nite Versions',
        images: [
          {
            width: 64,
            height: 64,
            url: `https://i.scdn.co/image/${hexOf(fileIdSmall)}`
          },
          {
            width: 640,
            height: 640,
            url: `https://i.scdn.co/image/${hexOf(fileIdLarge)}`
          },
          {
            width: 1200,
            height: 1200,
            url: `https://i.scdn.co/image/${hexOf(fileIdLarge)}`
          }
        ]
      },
      artists: [{ uri: 'spotify:artist:0000000000000000000003', name: 'Soulwax' }]
    })

    // Legacy Album.cover (field 9) fallback when cover_group (17) is absent
    const legacyCoverBytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'Legacy Cover Track'),
      pbMessage(
        3,
        pbBytes(1, albumGid),
        pbString(2, 'Legacy Album'),
        pbMessage(9, pbBytes(1, fileIdLarge), pbVarint(2, 0)) // size=DEFAULT (300)
      ),
      pbMessage(4, pbBytes(1, artistGid), pbString(2, 'Soulwax'))
    )
    expect(decodeTrackV4(legacyCoverBytes)?.trackInfo?.album.images).toEqual([
      {
        width: 300,
        height: 300,
        url: `https://i.scdn.co/image/${hexOf(fileIdLarge)}`
      }
    ])

    // Multiple cover_group fields append rather than overwriting earlier image variants
    const multiCoverGroupBytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'Multi CoverGroup Track'),
      pbMessage(
        3,
        pbBytes(1, albumGid),
        pbString(2, 'Multi Group Album'),
        pbMessage(
          17,
          pbMessage(1, pbBytes(1, fileIdSmall), pbVarint(2, 1), pbSint32(3, 64), pbSint32(4, 64))
        ),
        pbMessage(
          17,
          pbMessage(1, pbBytes(1, fileIdLarge), pbVarint(2, 2), pbSint32(3, 640), pbSint32(4, 640))
        )
      ),
      pbMessage(4, pbBytes(1, artistGid), pbString(2, 'Soulwax'))
    )
    expect(decodeTrackV4(multiCoverGroupBytes)?.trackInfo?.album.images).toHaveLength(2)

    // Partial payloads missing artists, albumName, or albumImages omit trackInfo cleanly
    const noArtistsBytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'No Artist'),
      pbMessage(3, pbBytes(1, albumGid), pbString(2, 'Album')),
      pbSint32(8, 50)
    )
    expect(decodeTrackV4(noArtistsBytes)?.trackInfo).toBeUndefined()

    const emptyAlbumNameBytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'No Album Name'),
      pbMessage(
        3,
        pbBytes(1, albumGid),
        pbMessage(17, pbMessage(1, pbBytes(1, fileIdLarge), pbVarint(2, 2)))
      ),
      pbMessage(4, pbBytes(1, artistGid), pbString(2, 'Soulwax'))
    )
    expect(decodeTrackV4(emptyAlbumNameBytes)?.trackInfo).toBeUndefined()

    const noAlbumImagesBytes = concatBytes(
      pbBytes(1, trackGid),
      pbString(2, 'No Album Images'),
      pbMessage(3, pbBytes(1, albumGid), pbString(2, 'Album With No Art')),
      pbMessage(4, pbBytes(1, artistGid), pbString(2, 'Soulwax'))
    )
    expect(decodeTrackV4(noAlbumImagesBytes)?.trackInfo).toBeUndefined()
  })

  it('decodes 237 THREEBAND_WAVEFORMS, 217 BEATS, 218 VOCAL_ACTIVITY, binning, and passive color-lyrics', () => {
    // 237 packed + unpacked + clamping + binning (field 2 is window duration in ms, e.g. 20 ms)
    const wfBytes = concatBytes(
      pbVarint(1, 44100),
      pbVarint(2, 20),
      pbPackedInt32(3, [-5, 100, 200, 300]),
      pbVarint(4, 10),
      pbVarint(4, 20),
      pbVarint(4, 30),
      pbVarint(4, 40),
      pbPackedInt32(5, [5, 250, 15, 25])
    )
    const wf = decodeThreeBandWaveforms(wfBytes)!
    expect(wf.sampleRate).toBe(44100)
    expect(wf.sampleWindowSizeMs).toBe(20)
    expect(wf.sampleCount).toBe(4)
    expect(wf.durationMs).toBe(80)
    expect([...wf.lows]).toEqual([0, 100, 200, 255])
    expect([...wf.mids]).toEqual([10, 20, 30, 40])
    expect([...wf.highs]).toEqual([5, 250, 15, 25])
    expect([...wf.peaks]).toEqual([10, 250, 200, 255])

    const binnedWf = binWaveformWire(wf, 2)
    expect(binnedWf.sampleCount).toBe(2)
    expect(binnedWf.sampleWindowSizeMs).toBeCloseTo(40)
    expect(binnedWf.durationMs).toBe(80)
    expect([...Buffer.from(binnedWf.lows, 'base64')]).toEqual([100, 255])
    expect([...Buffer.from(binnedWf.peaks, 'base64')]).toEqual([250, 255])

    // 217 BEATS with pickup beat (starts on beat 4) and downbeat bar increments
    const beatsBytes = concatBytes(
      pbVarint(1, 4),
      pbMessage(2, pbFloat32(1, 0.25), pbVarint(3, 4)),
      pbMessage(2, pbFloat32(1, 0.75), pbVarint(3, 1)),
      pbMessage(2, pbFloat32(1, 1.25), pbVarint(3, 2)),
      pbMessage(2, pbFloat32(1, 1.75), pbVarint(3, 1))
    )
    const beats = decodeBeats(beatsBytes)!
    expect(beats.beatsPerBar).toBe(4)
    expect([...beats.timesMs]).toEqual([250, 750, 1250, 1750])
    expect([...beats.beatInBar]).toEqual([4, 1, 2, 1])
    expect([...beats.barIndices]).toEqual([0, 1, 1, 2])
    const beatsWire = encodeBeatsWire(beats)
    expect(Buffer.from(beatsWire.barIndices, 'base64').byteLength).toBe(8)

    // 217 BEATS: proto3 omits default-zero float `time = 0.0` on wire -> must NOT drop beat 0!
    const zeroTimeBeatsBytes = concatBytes(
      pbVarint(1, 4),
      pbMessage(2, pbVarint(3, 1)), // time omitted (0.0s), downbeat value=1
      pbMessage(2, pbFloat32(1, 0.5), pbVarint(3, 2))
    )
    const zeroBeats = decodeBeats(zeroTimeBeatsBytes)!
    expect(zeroBeats.count).toBe(2)
    expect([...zeroBeats.timesMs]).toEqual([0, 500])
    expect([...zeroBeats.beatInBar]).toEqual([1, 2])
    expect([...zeroBeats.barIndices]).toEqual([0, 0])

    // 217 BEATS: mid-track non-1 meter resets increment barIdx, while 0 -> 0 and 0 -> N do NOT
    const meterResetBeats = decodeBeats(
      concatBytes(
        pbVarint(1, 4),
        pbMessage(2, pbFloat32(1, 0.5), pbVarint(3, 1)),
        pbMessage(2, pbFloat32(1, 1.0), pbVarint(3, 2)),
        pbMessage(2, pbFloat32(1, 1.5), pbVarint(3, 3)),
        pbMessage(2, pbFloat32(1, 2.0), pbVarint(3, 4)),
        pbMessage(2, pbFloat32(1, 2.5), pbVarint(3, 2)), // non-1 reset (2 <= 4) -> bar 1
        pbMessage(2, pbFloat32(1, 3.0), pbVarint(3, 2)), // repeated non-zero (2 <= 2) -> bar 2
        pbMessage(2, pbFloat32(1, 3.5), pbVarint(3, 3))
      )
    )!
    expect([...meterResetBeats.barIndices]).toEqual([0, 0, 0, 0, 1, 2, 2])

    const zeroSeqBeats = decodeBeats(
      concatBytes(
        pbVarint(1, 4),
        pbMessage(2, pbFloat32(1, 0.5)), // value 0
        pbMessage(2, pbFloat32(1, 1.0)), // value 0 (0 -> 0 must NOT increment!)
        pbMessage(2, pbFloat32(1, 1.5), pbVarint(3, 2)), // 0 -> 2 must NOT increment!
        pbMessage(2, pbFloat32(1, 2.0), pbVarint(3, 3)),
        pbMessage(2, pbFloat32(1, 2.5), pbVarint(3, 2)) // 3 -> 2 increments!
      )
    )!
    expect([...zeroSeqBeats.beatInBar]).toEqual([0, 0, 2, 3, 2])
    expect([...zeroSeqBeats.barIndices]).toEqual([0, 0, 0, 0, 1])

    // 218 VOCAL_ACTIVITY
    const vocalsBytes = concatBytes(
      pbFloat32(1, 44100),
      pbVarint(4, 4410),
      pbBytes(5, new Uint8Array([0, 40, 85, 130]))
    )
    const vocals = decodeVocalActivity(vocalsBytes)!
    expect(vocals.sampleWindowSizeMs).toBeCloseTo(100)
    expect(vocals.peak).toBe(100)
    expect([...vocals.activity]).toEqual([0, 40, 85, 100])
    const binnedVocals = binVocalsWire(vocals, 2)
    expect(binnedVocals.sampleCount).toBe(2)
    expect([...Buffer.from(binnedVocals.activity, 'base64')]).toEqual([40, 100])

    // Passive /color-lyrics/v2 JSON
    expect(
      decodeColorLyrics({
        lyrics: {
          syncType: 'LINE_SYNCED',
          language: 'en',
          isRtlLanguage: false,
          providerDisplayName: 'Musixmatch',
          lines: [
            { startTimeMs: '1200', words: 'Hello' },
            { startTimeMs: '2400', words: 'World' }
          ]
        }
      })
    ).toEqual({
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [
        { startTimeMs: 1200, words: 'Hello' },
        { startTimeMs: 2400, words: 'World' }
      ]
    })

    // Empty string startTimeMs must map to null, NOT 0
    expect(
      decodeColorLyrics({
        lyrics: {
          syncType: 'LINE_SYNCED',
          lines: [
            { startTimeMs: '', words: 'No timestamp' },
            { startTimeMs: '1500', words: 'Timed' }
          ]
        }
      })?.lines
    ).toEqual([
      { startTimeMs: null, words: 'No timestamp' },
      { startTimeMs: 1500, words: 'Timed' }
    ])

    // CAPPED -> isCapped: true, lines: [] (ignores previewLines)
    expect(
      decodeColorLyrics({
        lyrics: {
          syncType: 'LINE_SYNCED',
          capStatus: 'CAPPED',
          language: 'en',
          lines: [{ startTimeMs: '1000', words: 'Preview' }]
        }
      })
    ).toEqual({
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: null,
      isCapped: true,
      lines: []
    })
  })
})

describe('ExtendedMetadataCache', () => {
  it('protects pinned URIs during eviction, preserves passive entries on clearActiveEntries, and refreshes 304 without changing references', () => {
    const cache = new ExtendedMetadataCache()
    const uriPinned = 'spotify:track:pinned'
    const uriOld = 'spotify:track:old'

    const colorsObj = {
      accent: '#112233',
      minContrast: null,
      highContrast: null,
      higherContrast: null
    }
    cache.setLightKind(
      uriPinned,
      EXT_VISUAL_IDENTITY_TRAIT,
      {
        square: null,
        widescreen: null,
        wideBanner: null,
        curatedColors: colorsObj,
        colors: colorsObj,
        images: null
      },
      { etag: 'e1', cacheTtlInSeconds: 600, source: 'passive' }
    )
    cache.setPassiveLyrics(uriPinned, {
      syncType: 'line',
      language: 'en',
      isRtl: false,
      provider: 'Musixmatch',
      isCapped: false,
      lines: [{ startTimeMs: 1000, words: 'Hi' }]
    })
    cache.setLightKind(
      uriPinned,
      EXT_AUDIO_ATTRIBUTES_V2,
      { bpm: 120, key: 'C', mode: 'major', keyLabel: 'C Major', camelot: '8B', camelotColor: null },
      { etag: 'ea', cacheTtlInSeconds: 600, source: 'active' }
    )
    cache.setLightKind(
      uriOld,
      EXT_AUDIO_ATTRIBUTES_V2,
      { bpm: 90, key: 'D', mode: 'minor', keyLabel: 'D Minor', camelot: '7A', camelotColor: null },
      { etag: 'eb', cacheTtlInSeconds: 600, source: 'active' }
    )

    // 304 Not Modified preserves exact object reference while updating etag
    const audioRefBefore = cache.getTrackAudio(uriPinned)
    expect(cache.refreshNotModified(uriPinned, EXT_AUDIO_ATTRIBUTES_V2, 'ea-new', 1200)).toBe(true)
    expect(cache.getTrackAudio(uriPinned)).toBe(audioRefBefore)
    expect(cache.getKindFreshness(uriPinned, EXT_AUDIO_ATTRIBUTES_V2).etag).toBe('ea-new')

    // clearActiveEntries wipes active audio but keeps passive colors & passive lyrics
    cache.clearActiveEntries()
    expect(cache.getTrackAudio(uriPinned)).toBeUndefined()
    expect(cache.getTrackAudio(uriOld)).toBeUndefined()
    expect(cache.getTrackColors(uriPinned)).toBe(colorsObj)
    expect(cache.getTrackLyrics(uriPinned)?.lines[0].words).toBe('Hi')

    // Pinned URI protection during heavy byte-budget eviction
    cache.setPinnedUris([uriPinned])
    const makeBigWaveform = () => ({
      sampleRate: 44100,
      sampleWindowSizeMs: 25,
      sampleCount: 300_000,
      durationMs: 7_500_000,
      peaks: new Uint8Array(300_000),
      lows: new Uint8Array(300_000),
      mids: new Uint8Array(300_000),
      highs: new Uint8Array(300_000)
    })
    cache.setWaveform(uriPinned, makeBigWaveform(), {
      etag: 'w-pin',
      cacheTtlInSeconds: 600,
      source: 'active'
    })
    // Add 10 unpinned heavy waveforms (> 28 MiB cap)
    for (let i = 0; i < 10; i++) {
      cache.setWaveform(`spotify:track:bulk${i}`, makeBigWaveform(), {
        etag: `w-${i}`,
        cacheTtlInSeconds: 600,
        source: 'active'
      })
    }
    // Pinned waveform must STILL be retained while early unpinned bulk waveforms were evicted
    expect(cache.getTrackWaveformWire(uriPinned, null)).not.toBeUndefined()
    expect(cache.getTrackWaveformWire('spotify:track:bulk0', null)).toBeUndefined()

    // clearAll wipes everything including passive entries
    cache.clearAll()
    expect(cache.getTrackColors(uriPinned)).toBeUndefined()
    expect(cache.getTrackLyrics(uriPinned)).toBeUndefined()
    expect(cache.getTrackWaveformWire(uriPinned, null)).toBeUndefined()
  })

  it('refreshes passive negative canvas TTL on repeated nulls and merges split relinked catalog (10 + 183)', () => {
    const cache = new ExtendedMetadataCache()
    cache.setPassiveCanvas('spotify:track:nc', null, 1_000)
    expect(cache.getKindFreshness('spotify:track:nc', 16, 1_000 + 5 * 60_000).isFresh).toBe(true)
    cache.setPassiveCanvas('spotify:track:nc', null, 1_000 + 8 * 60_000)
    // Refreshed TTL extends past original 10-minute mark
    expect(cache.getKindFreshness('spotify:track:nc', 16, 1_000 + 12 * 60_000).isFresh).toBe(true)

    // Split relinked catalog: 183 succeeded on exposedUri, 10 returned 404 on exposedUri & 200 on playingUri
    cache.setLightKind(
      'spotify:track:reqCat',
      EXT_PUBLISHING_METADATA_TRAIT,
      { releaseDate: { date: '2024-01-02', precision: 'day' }, copyrights: [] },
      { source: 'active' }
    )
    cache.setLightKind('spotify:track:reqCat', EXT_TRACK_V4, null, { source: 'active' })
    cache.setLightKind(
      'spotify:track:playCat',
      EXT_TRACK_V4,
      {
        label: 'Play Label',
        releaseDate: null,
        discNumber: 1,
        trackNumber: 3,
        durationMs: 200_000,
        popularity: 77,
        isrc: 'USPLAY123456',
        languages: ['en'],
        canonicalUri: 'spotify:track:playCat'
      },
      { source: 'active' }
    )
    expect(cache.isKindNull('spotify:track:reqCat', EXT_TRACK_V4)).toBe(true)
    expect(cache.isKindNull('spotify:track:reqCat', EXT_PUBLISHING_METADATA_TRAIT)).toBe(false)
    expect(
      cache.getTrackCatalogWithFallback('spotify:track:reqCat', ['spotify:track:playCat'])
    ).toMatchObject({
      releaseDate: '2024-01-02',
      releaseDatePrecision: 'day',
      label: 'Play Label',
      isrc: 'USPLAY123456',
      popularity: 77,
      languages: ['en']
    })

    // Pending (undefined) primary must NOT prematurely borrow a relink counterpart's catalog
    expect(
      cache.getTrackCatalogWithFallback('spotify:track:pendingPrimary', ['spotify:track:playCat'])
    ).toBeUndefined()
    expect(cache.getTrackV4('spotify:track:playCat')?.isrc).toBe('USPLAY123456')

    // Once primary receives confirmed 404 null for both 10 and 183, fallback activates cleanly
    cache.setLightKind('spotify:track:pendingPrimary', EXT_TRACK_V4, null, { source: 'active' })
    cache.setLightKind('spotify:track:pendingPrimary', EXT_PUBLISHING_METADATA_TRAIT, null, {
      source: 'active'
    })
    expect(
      cache.getTrackCatalogWithFallback('spotify:track:pendingPrimary', ['spotify:track:playCat'])
    ).toMatchObject({
      label: 'Play Label',
      isrc: 'USPLAY123456'
    })
  })
})

describe('ExtendedMetadataFetcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mockNetFetch.mockReset()
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: {
        ...s.userSettings,
        enableWebWidget: true,
        allowExtraMetadata: false
      }
    }))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('canonicalizes context URIs (playlists include 225, non-playlists exclude 225, synthetic skipped)', () => {
    const userPl = canonicalizeContextUriForFetch('spotify:user:alice:playlist:abc123', 'playlist')
    expect(userPl?.fetchUri).toBe('spotify:playlist:abc123')
    expect(userPl?.isPlaylist).toBe(true)
    expect(userPl?.kinds).toContain(EXT_MIX_STATE)

    const album = canonicalizeContextUriForFetch('spotify:album:alb123', 'album')
    expect(album?.fetchUri).toBe('spotify:album:alb123')
    expect(album?.isPlaylist).toBe(false)
    expect(album?.kinds).not.toContain(EXT_MIX_STATE)

    expect(
      canonicalizeContextUriForFetch('spotify:user:alice:collection', 'liked_songs')
    ).toBeNull()
    expect(canonicalizeContextUriForFetch('spotify:local-files', 'local_files')).toBeNull()

    // Multi-segment spotify:station:* URIs are accepted
    const trackStation = canonicalizeContextUriForFetch(
      'spotify:station:track:4cOdK2wGLETKBW3PvgPWqT',
      'station'
    )
    expect(trackStation).toEqual({
      fetchUri: 'spotify:station:track:4cOdK2wGLETKBW3PvgPWqT',
      isPlaylist: false,
      kinds: [EXT_IDENTITY_TRAIT, EXT_VISUAL_IDENTITY_TRAIT]
    })
    const artistStation = canonicalizeContextUriForFetch(
      'spotify:station:artist:43mWhBXSflupNLuNjM5vff',
      'station'
    )
    expect(artistStation?.fetchUri).toBe('spotify:station:artist:43mWhBXSflupNLuNjM5vff')
    const userPlaylistStation = canonicalizeContextUriForFetch(
      'spotify:station:user:john.doe:playlist:abc123',
      'station'
    )
    expect(userPlaylistStation?.fetchUri).toBe('spotify:station:user:john.doe:playlist:abc123')
    expect(canonicalizeContextUriForFetch('spotify:station:', 'station')).toBeNull()
    expect(canonicalizeContextUriForFetch('spotify:station:track:bad space', 'station')).toBeNull()
  })

  it('makes ZERO active requests when allowExtraMetadata is OFF, enableWebWidget is OFF, or logged out, while passive taps still work', async () => {
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setUserAgent('Mozilla/5.0')
    fetcher.setAccessToken('secret-token-1')

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:t1',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio', 'colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:t1']
    })

    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).not.toHaveBeenCalled()

    // Passive 179 + passive lyrics work while allowExtraMetadata is OFF!
    const passiveBytes = buildBatchedResponse([
      {
        kind: EXT_VISUAL_IDENTITY_TRAIT,
        entityUri: 'spotify:track:t1',
        statusCode: 200,
        etag: 'p1',
        ttl: 600,
        value: pbMessage(
          7,
          pbBytes(4, concatBytes(pbVarint(1, 255), pbVarint(2, 0), pbVarint(3, 0)))
        )
      }
    ])
    fetcher.handlePassiveExtendedMetadata(passiveBytes)
    expect(cache.getTrackColors('spotify:track:t1')?.accent).toBe('#ff0000')

    fetcher.handlePassiveLyricsData({
      trackUri: 'spotify:track:t1',
      status: 200,
      payload: {
        lyrics: {
          syncType: 'LINE_SYNCED',
          lines: [{ startTimeMs: '500', words: 'Passive' }]
        }
      }
    })
    expect(cache.getTrackLyrics('spotify:track:t1')?.lines[0].words).toBe('Passive')

    // 404 lyrics records confirmed null
    fetcher.handlePassiveLyricsData({ trackUri: 'spotify:track:t404', status: 404, payload: null })
    expect(cache.getTrackLyrics('spotify:track:t404')).toBeNull()

    // Logged out with allowExtraMetadata ON still makes zero requests
    applicationStore.setState((s) => ({
      isLoggedIn: false,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    fetcher.onAllowExtraMetadataChanged(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).not.toHaveBeenCalled()

    // Logged in with enableWebWidget OFF still makes zero requests
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: false, allowExtraMetadata: true }
    }))
    fetcher.onAllowExtraMetadataChanged(true)
    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).not.toHaveBeenCalled()
  })

  it('uses isolated net.fetch options, routes relinked audio on playingUri with exposedUri fallback, suppresses bogus 185 playCount=0 on 404, and handles 401/429 backoff', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setUserAgent('TestAgent/1.0')
    fetcher.setAccessToken('token-A')

    // 1. First request returns 401 -> enters backoff; new distinct token clears backoff immediately
    mockNetFetch.mockResolvedValueOnce(makeBinaryResponse(new Uint8Array(0), { status: 401 }))
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:req1',
          playingUri: 'spotify:track:play1',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio', 'stats', 'colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:req1', 'spotify:track:play1']
    })

    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    const [url, init] = mockNetFetch.mock.calls[0] as [string, RequestInit]
    expect(url).toBe(EXTENDED_METADATA_ENDPOINT)
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('manual')

    // Still backed off with same token
    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // 2. Fresh token clears 401 backoff immediately -> returns:
    //    - play1 audio (222) = 404 (so fetcher falls back to req1 for 222)
    //    - req1 colors (179) = 404 + req1 stats (185) = 200 with bogus playCount=0 (must be suppressed to null!)
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            { kind: EXT_AUDIO_ATTRIBUTES_V2, entityUri: 'spotify:track:play1', statusCode: 404 },
            { kind: EXT_VISUAL_IDENTITY_TRAIT, entityUri: 'spotify:track:req1', statusCode: 404 },
            {
              kind: EXT_ON_PLATFORM_REPUTATION_TRAIT,
              entityUri: 'spotify:track:req1',
              statusCode: 200,
              value: pbVarint(3, 0) // bogus playCount=0 alongside 179 404
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:req1',
              statusCode: 200,
              value: pbFloat64(1, 124.5)
            }
          ])
        )
      )

    fetcher.setAccessToken('token-B')
    await vi.advanceTimersByTimeAsync(100)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    // Relinked fallback succeeded on req1!
    expect(cache.getTrackAudio('spotify:track:req1')?.bpm).toBeCloseTo(124.5)
    // Bogus playCount=0 suppressed to null because 179 returned 404 in the same response!
    expect(cache.getTrackStats('spotify:track:req1')).toBeNull()

    // 3. 3xx redirect is rejected cleanly without following and enters error backoff
    mockNetFetch.mockResolvedValueOnce(makeBinaryResponse(new Uint8Array(0), { status: 302 }))
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:t2',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:t2']
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(cache.getTrackAudio('spotify:track:t2')).toBeUndefined()
    // Advance past 2s error backoff so step 4 runs cleanly
    mockNetFetch.mockResolvedValueOnce(
      makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '5' } })
    )
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:t429',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:t429']
    })
    // Wait for step 3's 2s backoff timer to fire the 429 request
    await vi.advanceTimersByTimeAsync(2_050)
    const after429Calls = mockNetFetch.mock.calls.length
    // Within the 5s Retry-After window, NO additional requests are sent
    await vi.advanceTimersByTimeAsync(3_000)
    expect(mockNetFetch.mock.calls.length).toBe(after429Calls)

    // 5. Local tracks are never fetched; episodes only query 179 (never 222/237/16/10)
    mockNetFetch.mockResolvedValueOnce(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_VISUAL_IDENTITY_TRAIT,
            entityUri: 'spotify:episode:ep1',
            statusCode: 200,
            value: pbMessage(
              7,
              pbBytes(4, concatBytes(pbVarint(1, 0), pbVarint(2, 128), pbVarint(3, 255)))
            )
          }
        ])
      )
    )
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:local:A:B:C:120',
          itemType: 'track',
          isLocal: true,
          fields: new Set(['colors', 'audio', 'waveform']),
          priority: 'high'
        },
        {
          exposedUri: 'spotify:episode:ep1',
          itemType: 'episode',
          isLocal: false,
          fields: new Set(['colors', 'audio', 'waveform']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:episode:ep1']
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(cache.getTrackColors('spotify:episode:ep1')?.accent).toBe('#0080ff')
    expect(cache.getTrackAudio('spotify:episode:ep1')).toBeUndefined()

    // 6. resetSession({ wipeToken: true }) clears cache and prevents further fetches
    fetcher.resetSession({ wipeToken: true })
    expect(cache.getTrackAudio('spotify:track:req1')).toBeUndefined()
    expect(fetcher.hasAccessToken()).toBe(false)
    const callsBefore = mockNetFetch.mock.calls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(mockNetFetch.mock.calls.length).toBe(callsBefore)
  })

  it('handles relinked split catalog (10=404 + 183=200), cross-batch 185 suppression, multi-batch splitting, 304 ETag round-trip, mid-flight abort, >8MB streamed cap, and boot onAuthReady', async () => {
    // 1. Boot auth race: token + demand arrive while isLoggedIn === null, then isLoggedIn flips true + onAuthReady()
    applicationStore.setState((s) => ({
      isLoggedIn: null,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('boot-token')
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:reqSplit',
          playingUri: 'spotify:track:playSplit',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['catalog']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:reqSplit', 'spotify:track:playSplit']
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(mockNetFetch).not.toHaveBeenCalled()

    // Now login completes -> onAuthReady() wakes lane!
    // Batch 1 returns 10=404 + 183=200 on reqSplit; Batch 2 falls back to fetch 10 on playSplit!
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            { kind: EXT_TRACK_V4, entityUri: 'spotify:track:reqSplit', statusCode: 404 },
            {
              kind: EXT_PUBLISHING_METADATA_TRAIT,
              entityUri: 'spotify:track:reqSplit',
              statusCode: 200,
              etag: 'pub-e1',
              ttl: 60,
              value: pbMessage(1, pbMessage(1, pbVarint(1, 2022)))
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: 'spotify:track:playSplit',
              statusCode: 200,
              etag: 't4-e1',
              ttl: 60,
              value: concatBytes(
                pbMessage(10, pbString(1, 'isrc'), pbString(2, 'GBSPLIT00001')),
                pbSint32(8, 65)
              )
            }
          ])
        )
      )

    applicationStore.setState({ isLoggedIn: true })
    fetcher.onAuthReady()
    await vi.advanceTimersByTimeAsync(100)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(
      cache.getTrackCatalogWithFallback('spotify:track:reqSplit', ['spotify:track:playSplit'])
    ).toMatchObject({
      releaseDate: '2022',
      isrc: 'GBSPLIT00001',
      popularity: 65
    })

    // 2. Cross-batch 185 bogus playCount=0 suppression (reqSplit already has 10=404 in cache from earlier batch!)
    mockNetFetch.mockResolvedValueOnce(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_ON_PLATFORM_REPUTATION_TRAIT,
            entityUri: 'spotify:track:reqSplit',
            statusCode: 200,
            value: pbVarint(3, 0)
          }
        ])
      )
    )
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:reqSplit',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['stats']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:reqSplit']
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(cache.getTrackStats('spotify:track:reqSplit')).toBeNull()

    // 3. ETag 304 Not Modified round-trip after 60s TTL expires (preserves exact cached value)
    const before304 = cache.getTrackCatalogWithFallback('spotify:track:reqSplit', [
      'spotify:track:playSplit'
    ])
    mockNetFetch.mockResolvedValueOnce(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_TRACK_V4,
            entityUri: 'spotify:track:playSplit',
            statusCode: 304,
            etag: 't4-e2',
            ttl: 600,
            value: null
          }
        ])
      )
    )
    await vi.advanceTimersByTimeAsync(61_000)
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:playSplit',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['catalog']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:playSplit']
    })
    await vi.advanceTimersByTimeAsync(50)
    const sentBody = JSON.parse(String((mockNetFetch.mock.calls.at(-1)?.[1] as RequestInit).body))
    const t4Query = sentBody.entityRequest[0].query.find(
      (q: { extensionKind: number }) => q.extensionKind === EXT_TRACK_V4
    )
    expect(t4Query.etag).toBe('t4-e1')
    expect(cache.getKindFreshness('spotify:track:playSplit', EXT_TRACK_V4).etag).toBe('t4-e2')
    expect(cache.getTrackCatalog('spotify:track:playSplit')?.isrc).toBe(before304?.isrc)

    // 4. Multi-batch splitting: 25 low-priority light + heavy entities -> 2 light batches (20+5) + 5 heavy batches (5x5) = 7 POSTs
    mockNetFetch.mockClear()
    mockNetFetch.mockImplementation(async () => makeBinaryResponse(new Uint8Array(0)))
    fetcher.setDemand({
      tracks: Array.from({ length: 25 }, (_, i) => ({
        exposedUri: `spotify:track:batch${i}`,
        itemType: 'track' as const,
        isLocal: false,
        fields: new Set(['audio', 'waveform'] as const),
        priority: 'low' as const
      })),
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    })
    await vi.advanceTimersByTimeAsync(200)
    expect(mockNetFetch).toHaveBeenCalledTimes(7)
    const batchSizes = mockNetFetch.mock.calls.map((c) => {
      const b = JSON.parse(String((c[1] as RequestInit).body))
      const hasHeavy = b.entityRequest.some((e: { query: Array<{ extensionKind: number }> }) =>
        e.query.some((q) => q.extensionKind === EXT_THREEBAND_WAVEFORMS)
      )
      return { count: b.entityRequest.length, hasHeavy }
    })
    expect(batchSizes.filter((b) => !b.hasHeavy).map((b) => b.count)).toEqual([20, 5])
    expect(batchSizes.filter((b) => b.hasHeavy).map((b) => b.count)).toEqual([5, 5, 5, 5, 5])

    // 5. Streamed > 8 MB response without content-length cancels reader cleanly without storing
    mockNetFetch.mockClear()
    let streamCancelled = false
    mockNetFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024)) // 2 MiB chunks -> exceeds 8 MiB on 5th chunk
        },
        cancel() {
          streamCancelled = true
        }
      })
    } as unknown as Response)
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:hugeStream',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:hugeStream']
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(streamCancelled).toBe(true)
    expect(cache.getTrackAudio('spotify:track:hugeStream')).toBeUndefined()

    // 6. Mid-flight AbortController abort on allowExtraMetadata -> false
    mockNetFetch.mockClear()
    await vi.advanceTimersByTimeAsync(3_000) // clear transient backoff from #5
    let capturedSignal: AbortSignal | undefined
    mockNetFetch.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined
          capturedSignal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
          })
        })
    )
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:inFlightAbort',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(capturedSignal?.aborted).toBe(false)
    fetcher.onAllowExtraMetadataChanged(false)
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('releases inFlightKeys before scheduleLanes on hadRelinkFallbackNeeded and supports one-shot priority fetch without permanent demand', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-oneshot')

    // 1. Verify keys are deleted from inFlightKeys BEFORE scheduleLanes() runs when hadRelinkFallbackNeeded is true
    const observedInFlightAtSchedule: boolean[] = []
    const internalFetcher = fetcher as unknown as {
      inFlightKeys: Set<string>
      scheduleLanes: () => void
    }
    const origSchedule = internalFetcher.scheduleLanes.bind(fetcher)
    vi.spyOn(internalFetcher, 'scheduleLanes').mockImplementation(() => {
      observedInFlightAtSchedule.push(
        internalFetcher.inFlightKeys.has(`spotify:track:evicted304|${EXT_AUDIO_ATTRIBUTES_V2}`)
      )
      origSchedule()
    })

    // Return 304 for a key not in cache -> refreshNotModified returns false -> hadRelinkFallbackNeeded = true
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:evicted304',
              statusCode: 304,
              etag: 'stale',
              ttl: 600,
              value: null
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:evicted304',
              statusCode: 200,
              etag: 'fresh',
              ttl: 600,
              value: pbFloat64(1, 126)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:evicted304',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    })

    await vi.advanceTimersByTimeAsync(100)
    // When scheduleLanes was called from executeBatch (after the 304), the key was ALREADY removed from inFlightKeys!
    expect(observedInFlightAtSchedule.every((v) => v === false)).toBe(true)
    expect(cache.getTrackAudio('spotify:track:evicted304')?.bpm).toBeCloseTo(126)

    // 2. One-shot demand fetch (with empty permanent demand) deduplicates concurrent callers,
    //    handles relink fallback (playingUri 404 -> exposedUri 200), and leaves NO permanent demand behind.
    fetcher.setDemand({ tracks: [], albums: [], artists: [], context: null, pinnedUris: [] })
    mockNetFetch.mockClear()

    let resolveRound1!: (res: Response) => void
    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveRound1 = resolve
          })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:reqOneShot',
              statusCode: 200,
              etag: 'os-2',
              ttl: 600,
              value: pbFloat64(1, 132)
            }
          ])
        )
      )

    const oneShotDemand = {
      tracks: [
        {
          exposedUri: 'spotify:track:reqOneShot',
          playingUri: 'spotify:track:playOneShot',
          itemType: 'track' as const,
          isLocal: false,
          fields: new Set(['audio'] as const),
          priority: 'high' as const
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    }

    expect(fetcher.hasUnsatisfiedDemand(oneShotDemand)).toBe(true)
    const p1 = fetcher.fetchOneShotDemand(oneShotDemand)
    const p2 = fetcher.fetchOneShotDemand(oneShotDemand)
    // Concurrent one-shot calls deduplicate on in-flight key: only 1 POST sent for round 1
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    resolveRound1(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_AUDIO_ATTRIBUTES_V2,
            entityUri: 'spotify:track:playOneShot',
            statusCode: 404
          }
        ])
      )
    )
    await Promise.all([p1, p2])
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(cache.getTrackAudio('spotify:track:reqOneShot')?.bpm).toBeCloseTo(132)
    expect(fetcher.hasUnsatisfiedDemand(oneShotDemand)).toBe(false)

    // Clearing cache and advancing timers triggers ZERO fetches because no permanent demand was left behind!
    cache.clearAll()
    mockNetFetch.mockClear()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockNetFetch).not.toHaveBeenCalled()

    // 3. Stale-generation aborted batch finally must NOT delete a newer generation's inFlightKeys entry
    mockNetFetch.mockClear()
    let rejectGen1!: (err: Error) => void
    let resolveGen2!: (res: Response) => void
    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((_resolve, reject) => {
            rejectGen1 = reject
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveGen2 = resolve
          })
      )

    const genDemand = {
      tracks: [
        {
          exposedUri: 'spotify:track:genRace',
          itemType: 'track' as const,
          isLocal: false,
          fields: new Set(['audio'] as const),
          priority: 'high' as const
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    }

    const gen1Promise = fetcher.fetchOneShotDemand(genDemand)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // Toggle OFF -> ON increments sessionGeneration and clears gen1's inFlightKeys
    fetcher.onAllowExtraMetadataChanged(false)
    fetcher.onAllowExtraMetadataChanged(true)

    // Start gen2 for the exact same key before gen1's promise settles
    const gen2Promise = fetcher.fetchOneShotDemand(genDemand)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)

    // Now settle gen1 (stale AbortError) -> must NOT clear gen2's inFlightKeys entry!
    rejectGen1(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
    await gen1Promise

    // Concurrent caller during gen2 must still deduplicate on gen2 (NO 3rd POST!)
    const gen2Dup = fetcher.fetchOneShotDemand(genDemand)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)

    resolveGen2(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_AUDIO_ATTRIBUTES_V2,
            entityUri: 'spotify:track:genRace',
            statusCode: 200,
            etag: 'g2',
            ttl: 600,
            value: pbFloat64(1, 140)
          }
        ])
      )
    )
    await Promise.all([gen2Promise, gen2Dup])
    expect(cache.getTrackAudio('spotify:track:genRace')?.bpm).toBeCloseTo(140)
  })

  it('pre-resolves queuePreresolveUris in two EXT_TRACK_V4 hops (requested -> canonicalUri), fires hydration after batch commit, and isolates relinked 179 colors to exposedUri', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-preresolve')

    const hydratedEvents: Array<{
      entityUri: string
      cachedBeforeCallback: boolean
      albumName: string | undefined
    }> = []
    let hydrationCallbackCount = 0
    fetcher.setTrackV4HydrationHandler((entries) => {
      hydrationCallbackCount += 1
      for (const { entityUri, decoded } of entries) {
        hydratedEvents.push({
          entityUri,
          cachedBeforeCallback: cache.getTrackV4(entityUri) !== undefined,
          albumName: decoded.trackInfo?.album.name
        })
      }
    })

    const makeTrackV4Payload = (
      trackByte: number,
      albumByte: number,
      artistByte: number,
      trackName: string,
      albumName: string,
      canonicalUri: string
    ) => {
      const tGid = new Uint8Array(16)
      tGid[15] = trackByte
      const aGid = new Uint8Array(16)
      aGid[15] = albumByte
      const arGid = new Uint8Array(16)
      arGid[15] = artistByte
      const coverId = new Uint8Array(20).fill(albumByte)
      return concatBytes(
        pbBytes(1, tGid),
        pbString(2, trackName),
        pbMessage(
          3,
          pbBytes(1, aGid),
          pbString(2, albumName),
          pbMessage(
            17,
            pbMessage(1, pbBytes(1, coverId), pbVarint(2, 2), pbSint32(3, 640), pbSint32(4, 640))
          )
        ),
        pbMessage(4, pbBytes(1, arGid), pbString(2, 'Soulwax')),
        pbString(36, canonicalUri)
      )
    }

    const qReq = 'spotify:track:qReqPre1'
    const qCanon = 'spotify:track:qCanonPre1'

    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: qReq,
              statusCode: 200,
              ttl: 600,
              value: makeTrackV4Payload(1, 10, 20, 'Krack', 'Release A', qCanon)
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: qCanon,
              statusCode: 200,
              ttl: 600,
              value: makeTrackV4Payload(2, 11, 20, 'Krack', 'Release B', qCanon)
            }
          ])
        )
      )

    // Zero WS ?meta= tracks — ONLY queuePreresolveUris!
    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [qReq, qCanon],
      queuePreresolveUris: [qReq]
    })

    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(hydratedEvents).toEqual([
      { entityUri: qReq, cachedBeforeCallback: true, albumName: 'Release A' },
      { entityUri: qCanon, cachedBeforeCallback: true, albumName: 'Release B' }
    ])

    // No further fetches once both requested & canonicalUri are cached
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)

    // Relinked fallbackUri: 222 audio falls back to fallbackUri on 404, but 179 colors MUST stay
    // strictly on exposedUri (never cross-fetch fallbackUri's colors!).
    mockNetFetch.mockClear()
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:playStrict',
              statusCode: 404
            },
            {
              kind: EXT_VISUAL_IDENTITY_TRAIT,
              entityUri: 'spotify:track:playStrict',
              statusCode: 404
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:reqStrict',
              statusCode: 200,
              value: pbFloat64(1, 127)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:playStrict',
          fallbackUri: 'spotify:track:reqStrict',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio', 'colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:playStrict', 'spotify:track:reqStrict']
    })

    await vi.advanceTimersByTimeAsync(150)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    const fallbackBody = JSON.parse(String((mockNetFetch.mock.calls[1][1] as RequestInit).body))
    expect(fallbackBody.entityRequest).toHaveLength(1)
    expect(fallbackBody.entityRequest[0].entityUri).toBe('spotify:track:reqStrict')
    expect(
      fallbackBody.entityRequest[0].query.map((q: { extensionKind: number }) => q.extensionKind)
    ).toEqual([EXT_AUDIO_ATTRIBUTES_V2])
    expect(cache.getTrackAudio('spotify:track:reqStrict')?.bpm).toBeCloseTo(127)

    // Medium #8: Hop 1 & Hop 2 freshness expiry (and negative-cache expiry) re-fetch cleanly
    mockNetFetch.mockClear()
    const expReq = 'spotify:track:qExpReq'
    const expCanon = 'spotify:track:qExpCanon'
    // Seed expired negative cache on both expReq & expCanon (TTL=60s, expired after 61s)
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: expReq,
              statusCode: 200,
              ttl: 60,
              value: makeTrackV4Payload(3, 12, 20, 'Exp', 'Exp A', expCanon)
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            { kind: EXT_TRACK_V4, entityUri: expCanon, statusCode: 404, ttl: 60 }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: expReq,
              statusCode: 200,
              ttl: 600,
              value: makeTrackV4Payload(3, 12, 20, 'Exp', 'Exp A2', expCanon)
            },
            {
              kind: EXT_TRACK_V4,
              entityUri: expCanon,
              statusCode: 200,
              ttl: 600,
              value: makeTrackV4Payload(4, 13, 20, 'Exp', 'Exp B', expCanon)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [expReq, expCanon],
      queuePreresolveUris: [expReq]
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(cache.getTrackV4(expCanon)).toBeNull()

    // Advance past 60s TTL (and negative-cache TTL 300s) -> re-setting demand re-fetches both hops!
    await vi.advanceTimersByTimeAsync(305_000)
    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [expReq, expCanon],
      queuePreresolveUris: [expReq]
    })
    await vi.advanceTimersByTimeAsync(500)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    expect(cache.getTrackV4(expCanon)?.trackInfo?.album.name).toBe('Exp B')

    // Medium #11: priorityTrackV4Uris fetches EXT_TRACK_V4 on the 15ms high-priority lane
    mockNetFetch.mockClear()
    const coldDirectUri = 'spotify:track:coldDirect1'
    mockNetFetch.mockResolvedValueOnce(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_TRACK_V4,
            entityUri: coldDirectUri,
            statusCode: 200,
            ttl: 600,
            value: makeTrackV4Payload(5, 14, 20, 'Cold Direct', 'Cold Album', coldDirectUri)
          }
        ])
      )
    )
    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [coldDirectUri],
      priorityTrackV4Uris: [coldDirectUri]
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    expect(cache.getTrackV4(coldDirectUri)?.trackInfo?.album.name).toBe('Cold Album')

    // Pass 2: batched hydration invokes handler ONCE per multi-item batch, and 304 re-emits cached trackInfo
    mockNetFetch.mockClear()
    hydrationCallbackCount = 0
    hydratedEvents.length = 0
    const batchU1 = 'spotify:track:qBatchHydrate1'
    const batchU2 = 'spotify:track:qBatchHydrate2'
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_TRACK_V4,
              entityUri: batchU1,
              statusCode: 200,
              etag: 'bh1',
              ttl: 60,
              value: makeTrackV4Payload(6, 15, 20, 'Batch 1', 'Batch Alb 1', batchU1)
            },
            {
              kind: EXT_TRACK_V4,
              entityUri: batchU2,
              statusCode: 200,
              etag: 'bh2',
              ttl: 60,
              value: makeTrackV4Payload(7, 16, 20, 'Batch 2', 'Batch Alb 2', batchU2)
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            { kind: EXT_TRACK_V4, entityUri: batchU1, statusCode: 304, etag: 'bh1-new', ttl: 600 },
            { kind: EXT_TRACK_V4, entityUri: batchU2, statusCode: 304, etag: 'bh2-new', ttl: 600 }
          ])
        )
      )
    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [batchU1, batchU2],
      queuePreresolveUris: [batchU1, batchU2]
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(hydrationCallbackCount).toBe(1)
    expect(hydratedEvents.map((e) => e.entityUri)).toEqual([batchU1, batchU2])

    // After 61s TTL expiry, 304 Not Modified refreshes AND re-invokes batched hydration handler once!
    await vi.advanceTimersByTimeAsync(61_000)
    hydrationCallbackCount = 0
    hydratedEvents.length = 0
    fetcher.setDemand({
      tracks: [],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [batchU1, batchU2],
      queuePreresolveUris: [batchU1, batchU2]
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(hydrationCallbackCount).toBe(1)
    expect(hydratedEvents.map((e) => e.entityUri)).toEqual([batchU1, batchU2])

    // Pass 2: k10=404 alone (from queue pre-resolve) while k183 is undefined must NOT emit premature catalog: null;
    // and trackInfo-only k10 (zero catalog fields) keeps isKindNull=false (preserving valid stats) while falling back!
    const onlyK10NullUri = 'spotify:track:onlyK10Null'
    const onlyK10NullFallback = 'spotify:track:onlyK10NullFallback'
    cache.setLightKind(onlyK10NullUri, EXT_TRACK_V4, null, { source: 'active' })
    cache.setLightKind(onlyK10NullFallback, EXT_TRACK_V4, null, { source: 'active' })
    expect(cache.getTrackCatalog(onlyK10NullUri)).toBeUndefined()
    expect(cache.getTrackCatalogWithFallback(onlyK10NullUri, [onlyK10NullFallback])).toBeUndefined()
    cache.setLightKind(onlyK10NullUri, EXT_PUBLISHING_METADATA_TRAIT, null, { source: 'active' })
    expect(cache.getTrackCatalog(onlyK10NullUri)).toBeNull()

    const trackInfoOnlyUri = 'spotify:track:trackInfoOnly1'
    const trackInfoFallbackUri = 'spotify:track:trackInfoFallback1'
    const trackInfoOnlyPayload = concatBytes(
      pbBytes(1, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8])),
      pbString(2, 'Sparse Track'),
      pbMessage(
        3,
        pbBytes(1, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 18])),
        pbString(2, 'Sparse Album'),
        pbMessage(
          17,
          pbMessage(
            1,
            pbBytes(1, new Uint8Array(20).fill(0x55)),
            pbVarint(2, 2),
            pbSint32(3, 640),
            pbSint32(4, 640)
          )
        )
      ),
      pbMessage(
        4,
        pbBytes(1, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 28])),
        pbString(2, 'Sparse Artist')
      )
    )
    const decodedSparse = decodeTrackV4(trackInfoOnlyPayload)
    expect(decodedSparse?.trackInfo?.name).toBe('Sparse Track')
    cache.setLightKind(trackInfoOnlyUri, EXT_TRACK_V4, decodedSparse, { source: 'active' })
    expect(cache.isKindNull(trackInfoOnlyUri, EXT_TRACK_V4)).toBe(false)
    expect(cache.isTrackV4CatalogEmpty(trackInfoOnlyUri)).toBe(true)
    expect(cache.getTrackCatalog(trackInfoOnlyUri)).toBeUndefined()
    cache.setLightKind(trackInfoFallbackUri, EXT_TRACK_V4, cache.getTrackV4(batchU1)!, {
      source: 'active'
    })
    expect(
      cache.getTrackCatalogWithFallback(trackInfoOnlyUri, [trackInfoFallbackUri])?.canonicalUri
    ).toBe(batchU1)
  })

  it('[S1-H3] does not wedge authBackoffUntil or errorBackoffUntil timers when Date.now() jumps backward while keeping Date.now() delta compatibility', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-clock-1')

    // 1. 429 Retry-After: 5s followed by a 1-hour backward wall-clock jump
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '5' } })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:clock429',
              statusCode: 200,
              value: pbFloat64(1, 128)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:clock429',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:clock429']
    })

    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    expect(fetcher.canActivelyFetchNow()).toBe(false)
    // Compatibility: passing Date.now()-based future timestamps still works accurately
    expect(fetcher.canActivelyFetchNow(Date.now() + 2_000)).toBe(false)
    expect(fetcher.canActivelyFetchNow(Date.now() + 5_500)).toBe(true)

    // Jump wall clock backward by 1 hour!
    vi.setSystemTime(Date.now() - 3_600_000)
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // Advancing 5.1s (NOT 1 hour) fires the Retry-After timer and completes the fetch
    await vi.advanceTimersByTimeAsync(5_100)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(fetcher.canActivelyFetchNow()).toBe(true)
    expect(cache.getTrackAudio('spotify:track:clock429')?.bpm).toBeCloseTo(128)

    // 2. 403 auth backoff (30s) followed by a 1-hour backward wall-clock jump
    mockNetFetch
      .mockResolvedValueOnce(makeBinaryResponse(new Uint8Array(0), { status: 403 }))
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:clock401',
              statusCode: 200,
              value: pbFloat64(1, 134)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:clock401',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:clock401']
    })

    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    vi.setSystemTime(Date.now() - 3_600_000)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(fetcher.canActivelyFetchNow()).toBe(false)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)

    // At 30s monotonic elapsed, authBackoffUntil expires cleanly without being wedged
    await vi.advanceTimersByTimeAsync(15_100)
    expect(fetcher.canActivelyFetchNow()).toBe(true)

    fetcher.onAuthReady()
    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(4)
    expect(cache.getTrackAudio('spotify:track:clock401')?.bpm).toBeCloseTo(134)
  })

  it('[S2-M1] prevents a concurrent 200 OK batch from clobbering 429 Retry-After or transient error backoff', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-concurrent-backoff')

    let resolveOkBatch!: (res: Response) => void
    let resolve429Batch!: (res: Response) => void
    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveOkBatch = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolve429Batch = resolve
          })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:concAfter',
              statusCode: 200,
              value: pbFloat64(1, 122)
            }
          ])
        )
      )

    const d1 = {
      tracks: [
        {
          exposedUri: 'spotify:track:concOk',
          itemType: 'track' as const,
          isLocal: false,
          fields: new Set(['audio'] as const),
          priority: 'high' as const
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    }
    const d2 = {
      tracks: [
        {
          exposedUri: 'spotify:track:conc429',
          itemType: 'track' as const,
          isLocal: false,
          fields: new Set(['audio'] as const),
          priority: 'high' as const
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    }

    const p1 = fetcher.fetchOneShotDemand(d1)
    const p2 = fetcher.fetchOneShotDemand(d2)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)

    // Batch 2 gets 429 Retry-After: 10 first
    resolve429Batch(
      makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '10' } })
    )
    await p2
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // Concurrent Batch 1 settles with 200 OK -> MUST NOT clobber Batch 2's 10s backoff!
    resolveOkBatch(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_AUDIO_ATTRIBUTES_V2,
            entityUri: 'spotify:track:concOk',
            statusCode: 200,
            value: pbFloat64(1, 118)
          }
        ])
      )
    )
    await p1
    expect(cache.getTrackAudio('spotify:track:concOk')?.bpm).toBeCloseTo(118)
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // New demand during the 10s Retry-After window must NOT fire immediately
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:concAfter',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // After the full 10s window elapses, backoff clears and the queued demand runs
    await vi.advanceTimersByTimeAsync(5_100)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    expect(cache.getTrackAudio('spotify:track:concAfter')?.bpm).toBeCloseTo(122)

    // Same protection for transient 500 error backoff
    fetcher.setDemand({ tracks: [], albums: [], artists: [], context: null, pinnedUris: [] })
    mockNetFetch.mockClear()
    let resolveOk2!: (res: Response) => void
    let resolve500!: (res: Response) => void
    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveOk2 = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolve500 = resolve
          })
      )
    const p3 = fetcher.fetchOneShotDemand({
      ...d1,
      tracks: [{ ...d1.tracks[0], exposedUri: 'spotify:track:concOk2' }]
    })
    const p4 = fetcher.fetchOneShotDemand({
      ...d2,
      tracks: [{ ...d2.tracks[0], exposedUri: 'spotify:track:conc500' }]
    })
    resolve500(makeBinaryResponse(new Uint8Array(0), { status: 500 }))
    await p4
    expect(fetcher.canActivelyFetchNow()).toBe(false)
    resolveOk2(
      makeBinaryResponse(
        buildBatchedResponse([
          {
            kind: EXT_AUDIO_ATTRIBUTES_V2,
            entityUri: 'spotify:track:concOk2',
            statusCode: 200,
            value: pbFloat64(1, 120)
          }
        ])
      )
    )
    await p3
    expect(fetcher.canActivelyFetchNow()).toBe(false)
  })

  it('[M1] concurrent 500 or shorter 429 never shortens an active longer 429 Retry-After backoff', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-m1')

    let resolveLong429!: (res: Response) => void
    let resolve500!: (res: Response) => void
    let resolveShort429!: (res: Response) => void

    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveLong429 = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolve500 = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveShort429 = resolve
          })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:afterLong429',
              statusCode: 200,
              value: pbFloat64(1, 128)
            }
          ])
        )
      )

    const makeDemand = (uri: string) => ({
      tracks: [
        {
          exposedUri: uri,
          itemType: 'track' as const,
          isLocal: false,
          fields: new Set<'audio'>(['audio']),
          priority: 'high' as const
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: []
    })

    const pLong = fetcher.fetchOneShotDemand(makeDemand('spotify:track:long429'))
    const p500 = fetcher.fetchOneShotDemand(makeDemand('spotify:track:err500'))
    const pShort = fetcher.fetchOneShotDemand(makeDemand('spotify:track:short429'))
    expect(mockNetFetch).toHaveBeenCalledTimes(3)

    // 60s rate limit arrives first
    resolveLong429(
      makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '60' } })
    )
    await pLong
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // Concurrent 500 (2s backoff) and shorter 429 (2s backoff) settle next -> MUST NOT shorten 60s window
    resolve500(makeBinaryResponse(new Uint8Array(0), { status: 500 }))
    await p500
    resolveShort429(
      makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '2' } })
    )
    await pShort

    fetcher.setDemand(makeDemand('spotify:track:afterLong429'))

    // Still backed off well past 2s / 5s / 55s
    await vi.advanceTimersByTimeAsync(55_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    expect(fetcher.canActivelyFetchNow()).toBe(false)

    // After the full 60s window elapses, queued demand executes
    await vi.advanceTimersByTimeAsync(5_100)
    expect(mockNetFetch).toHaveBeenCalledTimes(4)
    expect(cache.getTrackAudio('spotify:track:afterLong429')?.bpm).toBeCloseTo(128)
  })

  it('[S2-M3] refreshes expiresAt/etag when active 404 hits expired passive 179 visual identity so fetcher backs off', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-passive-179')

    const trackUri = 'spotify:track:passive179Exp'
    const passiveBytes = buildBatchedResponse([
      {
        kind: EXT_VISUAL_IDENTITY_TRAIT,
        entityUri: trackUri,
        statusCode: 200,
        etag: 'passive-etag-1',
        ttl: 60,
        value: pbMessage(
          7,
          pbBytes(4, concatBytes(pbVarint(1, 0x11), pbVarint(2, 0x22), pbVarint(3, 0x33)))
        )
      }
    ])
    fetcher.handlePassiveExtendedMetadata(passiveBytes)
    expect(cache.getTrackColors(trackUri)?.accent).toBe('#112233')
    expect(cache.getKindFreshness(trackUri, EXT_VISUAL_IDENTITY_TRAIT).isFresh).toBe(true)

    // Advance past passive 60s TTL -> entry is now stale
    await vi.advanceTimersByTimeAsync(61_000)
    expect(cache.getKindFreshness(trackUri, EXT_VISUAL_IDENTITY_TRAIT).isFresh).toBe(false)

    // Active fetch returns 404 for 179 (with ttl: 300, etag: 'neg-etag-2')
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_VISUAL_IDENTITY_TRAIT,
              entityUri: trackUri,
              statusCode: 404,
              etag: 'neg-etag-2',
              ttl: 300
            }
          ])
        )
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_VISUAL_IDENTITY_TRAIT,
              entityUri: trackUri,
              statusCode: 404,
              etag: 'neg-etag-3',
              ttl: 300
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackUri,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackUri]
    })

    await vi.advanceTimersByTimeAsync(500)
    // Must only fetch ONCE (no immediate retry loop!), preserve passive colors, and refresh expiry/etag!
    expect(mockNetFetch).toHaveBeenCalledTimes(1)
    expect(cache.getTrackColors(trackUri)?.accent).toBe('#112233')
    expect(cache.getKindFreshness(trackUri, EXT_VISUAL_IDENTITY_TRAIT)).toEqual({
      isFresh: true,
      etag: 'neg-etag-2',
      hasEntry: true
    })

    // Re-setting demand within the 300s negative TTL window makes zero additional requests
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackUri,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackUri]
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // Once the 300s negative TTL expires, active refetch resumes cleanly
    await vi.advanceTimersByTimeAsync(305_000)
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackUri,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['colors']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackUri]
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(cache.getTrackColors(trackUri)?.accent).toBe('#112233')
  })

  it('[S2-L1] guards protobuf audio decoders against subnormal sampleRate, Float32 beat overflow, and NaN bin counts', () => {
    // 1. Subnormal sampleRate in decodeVocalActivity would produce non-safe huge window/duration
    const subnormalVocals = concatBytes(
      pbFloat32(1, 1e-40),
      pbVarint(4, 512),
      pbBytes(5, new Uint8Array([10, 50, 80]))
    )
    expect(decodeVocalActivity(subnormalVocals)).toBeNull()

    // 2. Float32 timeSec * 1000 overflowing Float32 (1e36 * 1000 -> Infinity in Float32Array)
    const overflowBeatOnly = concatBytes(
      pbVarint(1, 4),
      pbMessage(2, pbFloat32(1, 1e36), pbVarint(3, 1))
    )
    expect(decodeBeats(overflowBeatOnly)).toBeNull()

    const mixedBeats = concatBytes(
      pbVarint(1, 4),
      pbMessage(2, pbFloat32(1, 1.5), pbVarint(3, 1)),
      pbMessage(2, pbFloat32(1, 1e36), pbVarint(3, 2))
    )
    const decodedMixedBeats = decodeBeats(mixedBeats)
    expect(decodedMixedBeats).not.toBeNull()
    expect(decodedMixedBeats!.count).toBe(1)
    expect(Number.isFinite(decodedMixedBeats!.timesMs[0])).toBe(true)

    // 3. NaN / Infinity bins fall back to unbinned wire encoding rather than empty/NaN output
    const waveform = {
      sampleRate: 44100,
      sampleWindowSizeMs: 50,
      sampleCount: 4,
      durationMs: 200,
      peaks: new Uint8Array([10, 20, 30, 40]),
      lows: new Uint8Array([10, 20, 30, 40]),
      mids: new Uint8Array([5, 10, 15, 20]),
      highs: new Uint8Array([1, 2, 3, 4])
    }
    const nanWaveform = binWaveformWire(waveform, Number.NaN)
    expect(nanWaveform.sampleCount).toBe(4)
    expect(nanWaveform.sampleWindowSizeMs).toBe(50)
    expect(nanWaveform.peaks.length).toBeGreaterThan(0)

    const vocals = {
      sampleRate: 44100,
      sampleWindowSizeMs: 50,
      sampleCount: 4,
      durationMs: 200,
      peak: 80,
      activity: new Uint8Array([10, 40, 80, 20])
    }
    const nanVocals = binVocalsWire(vocals, Number.NaN)
    expect(nanVocals.sampleCount).toBe(4)
    expect(nanVocals.sampleWindowSizeMs).toBe(50)
    expect(nanVocals.activity.length).toBeGreaterThan(0)
  })

  it('[S2-L2] parses RFC 7231 HTTP-date Retry-After headers on 429 and clamps within bounds', async () => {
    vi.setSystemTime(new Date('2026-10-21T07:28:00.000Z'))
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('tok-date-429')

    const trackUri = 'spotify:track:RetryAfterHttpDate1'
    const track2Uri = 'spotify:track:RetryAfterPastDate2'

    // 1. Future HTTP-date (+30s) must back off 30s (NOT the 10s default)
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(new Uint8Array(0), {
          status: 429,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:28:30 GMT' }
        })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: trackUri,
              statusCode: 200,
              value: pbFloat64(1, 124)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackUri,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackUri]
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // Still backed off at +15s (would have fired at +10s if HTTP-date were ignored)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // Fires after the 30s HTTP-date elapses
    await vi.advanceTimersByTimeAsync(16_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)
    expect(cache.getTrackAudio(trackUri)?.bpm).toBe(124)

    // 2. Past HTTP-date clamps to MIN_RATE_LIMIT_MS (2s)
    mockNetFetch
      .mockResolvedValueOnce(
        makeBinaryResponse(new Uint8Array(0), {
          status: 429,
          headers: { 'retry-after': 'Wed, 21 Oct 2026 07:00:00 GMT' }
        })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: track2Uri,
              statusCode: 200,
              value: pbFloat64(1, 130)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: track2Uri,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [track2Uri]
    })

    await vi.advanceTimersByTimeAsync(100)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)

    // Still backed off at +1s (min clamp 2s)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)

    // Fires after 2s min backoff
    await vi.advanceTimersByTimeAsync(1_500)
    expect(mockNetFetch).toHaveBeenCalledTimes(4)
    expect(cache.getTrackAudio(track2Uri)?.bpm).toBe(130)
  })

  it('re-arms shorter errorBackoffUntil timer on setAccessToken instead of staying stuck on 30s auth backoff timer', async () => {
    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))
    const cache = new ExtendedMetadataCache()
    const fetcher = new ExtendedMetadataFetcher(cache)
    fetcher.setAccessToken('token-auth-old')

    const trackA = 'spotify:track:AuthRaceTrackA1'
    const trackB = 'spotify:track:AuthRaceTrackB2'

    let resolveBatch1!: (res: Response) => void
    let resolveBatch2!: (res: Response) => void
    mockNetFetch
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveBatch1 = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            resolveBatch2 = resolve
          })
      )
      .mockResolvedValueOnce(
        makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: trackA,
              statusCode: 200,
              value: pbFloat64(1, 126)
            }
          ])
        )
      )

    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackA,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackA]
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(1)

    // Launch a second concurrent batch before Batch 1 returns
    fetcher.setDemand({
      tracks: [
        {
          exposedUri: trackA,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        },
        {
          exposedUri: trackB,
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: [trackA, trackB]
    })
    await vi.advanceTimersByTimeAsync(30)
    expect(mockNetFetch).toHaveBeenCalledTimes(2)

    // Batch 1 returns 401 (30s authBackoffUntil), then Batch 2 returns 429 (5s errorBackoffUntil)
    // which calls scheduleLanes() and arms backoffTimer for the max (30s)!
    resolveBatch1(makeBinaryResponse(new Uint8Array(0), { status: 401 }))
    await Promise.resolve()
    resolveBatch2(
      makeBinaryResponse(new Uint8Array(0), { status: 429, headers: { 'retry-after': '5' } })
    )
    await vi.advanceTimersByTimeAsync(1_000)

    // Fresh token arrives at +1s -> authBackoffUntil clears, and backoffTimer MUST be re-armed
    // for the remaining 4s of errorBackoffUntil (NOT stuck on the 30s auth timer!)
    fetcher.setAccessToken('token-auth-fresh')
    await vi.advanceTimersByTimeAsync(4_200)
    expect(mockNetFetch).toHaveBeenCalledTimes(3)
    expect(cache.getTrackAudio(trackA)?.bpm).toBeCloseTo(126)
  })

  it('preserves valid passive Canvas when active EXT_CANVAS_V1 returns 404/null', () => {
    const cache = new ExtendedMetadataCache()
    const uri = 'spotify:track:canvas-passive-preserve'
    const passiveCanvas = {
      url: 'https://canvaz.scdn.co/passive.mp4',
      poster: null,
      type: 'video_looping' as const,
      artist: null,
      uploadedBy: null
    }
    const activeCanvas = {
      url: 'https://canvaz.scdn.co/active.mp4',
      poster: 'https://i.scdn.co/image/poster',
      type: 'video_looping' as const,
      artist: null,
      uploadedBy: null
    }

    cache.setPassiveCanvas(uri, passiveCanvas, 1_000)
    cache.setLightKind(uri, EXT_CANVAS_V1, null, { source: 'active', now: 2_000 })
    expect(cache.getTrackCanvas(uri)).toEqual(passiveCanvas)

    // Non-null active Canvas still takes precedence over passive Canvas
    cache.setLightKind(uri, EXT_CANVAS_V1, activeCanvas, { source: 'active', now: 3_000 })
    expect(cache.getTrackCanvas(uri)).toEqual(activeCanvas)

    // Without passive Canvas, active null still reports confirmed null
    const noPassiveUri = 'spotify:track:canvas-only-null'
    cache.setLightKind(noPassiveUri, EXT_CANVAS_V1, null, { source: 'active', now: 3_000 })
    expect(cache.getTrackCanvas(noPassiveUri)).toBeNull()
  })

  it('decodes track originalTitle/versionTitle/isPlayable, album discCount/originalTitle/versionTitle, and unifies fetcher onto SpotifySessionStore', async () => {
    // 1. Track V4: direct files -> isPlayable: true, originalTitle + versionTitle
    const playableTrackBytes = concatBytes(
      pbString(2, 'One More Time - Radio Edit'),
      pbMessage(12, pbBytes(1, new Uint8Array(20))),
      pbString(27, 'One More Time'),
      pbString(28, 'Radio Edit')
    )
    expect(decodeTrackV4(playableTrackBytes)).toMatchObject({
      originalTitle: 'One More Time',
      versionTitle: 'Radio Edit',
      isPlayable: true
    })

    // 2. Track V4: blocked (empty countries_allowed) + playable alternative -> isPlayable: true
    const relinkedTrackBytes = concatBytes(
      pbString(2, 'Speak To Me'),
      pbMessage(11, pbString(2, '')),
      pbMessage(13, pbMessage(12, pbBytes(1, new Uint8Array(20))))
    )
    expect(decodeTrackV4(relinkedTrackBytes)?.isPlayable).toBe(true)

    // 3. Track V4: blocked (empty countries_allowed) with NO alternatives -> isPlayable: false
    const unplayableTrackBytes = concatBytes(pbString(2, 'Japan'), pbMessage(11, pbString(2, '')))
    expect(decodeTrackV4(unplayableTrackBytes)?.isPlayable).toBe(false)

    // 4. Album V4: discCount (count of tag 11), originalTitle (18), versionTitle (19)
    const albumBytes = concatBytes(
      pbString(2, 'Discovery (Deluxe Edition)'),
      pbMessage(11, pbSint32(1, 1)),
      pbMessage(11, pbSint32(1, 2)),
      pbString(18, 'Discovery'),
      pbString(19, 'Deluxe Edition')
    )
    const decodedAlbum = decodeAlbumV4(albumBytes)
    expect(decodedAlbum).toMatchObject({
      name: 'Discovery (Deluxe Edition)',
      discCount: 2,
      originalTitle: 'Discovery',
      versionTitle: 'Deluxe Edition'
    })

    // 5. Cache surfaces all 5 new fields through getTrackCatalog and getAlbumMeta
    const cache = new ExtendedMetadataCache()
    cache.setLightKind('spotify:track:meta5', EXT_TRACK_V4, decodeTrackV4(playableTrackBytes), {
      source: 'active',
      now: 1_000
    })
    expect(cache.getTrackCatalog('spotify:track:meta5')).toMatchObject({
      originalTitle: 'One More Time',
      versionTitle: 'Radio Edit'
    })
    cache.setLightKind('spotify:album:meta5', EXT_ALBUM_V4, decodedAlbum, {
      source: 'active',
      now: 1_000
    })
    expect(cache.getAlbumMeta('spotify:album:meta5')).toMatchObject({
      discCount: 2,
      originalTitle: 'Discovery',
      versionTitle: 'Deluxe Edition'
    })

    // 6. Fetcher unified with SpotifySessionStore uses spclientOrigin + headers and triggers auth recovery on 401
    const { SpotifySessionStore } = await import('../session')
    const session = new SpotifySessionStore()
    session.setSpclientOrigin('https://guc3-spclient.spotify.com')
    session.setAccessToken('unified-token-1234567890', { source: 'api-token' })
    session.setClientToken('unified-ctok-1234567890', { source: 'clienttoken' })
    const onAuthRecover = vi.fn(() => true)
    session.setAuthRecoveryHandler(onAuthRecover)

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    let capturedUrl = ''
    let capturedHeaders: Record<string, string> = {}
    const customFetch = vi.fn(async (url: string, init?: RequestInit) => {
      capturedUrl = url
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>
      return makeBinaryResponse(new Uint8Array(0), { status: 401 })
    })
    const fetcher = new ExtendedMetadataFetcher(cache, customFetch, undefined, session)
    await fetcher.fetchOneShotDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:unified401',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:unified401']
    })

    expect(capturedUrl).toBe(
      'https://guc3-spclient.spotify.com/extended-metadata/v0/extended-metadata'
    )
    expect(capturedHeaders.Authorization).toBe('Bearer unified-token-1234567890')
    expect(capturedHeaders['client-token']).toBe('unified-ctok-1234567890')
    expect(session.isAccessTokenUsable()).toBe(false)
    expect(onAuthRecover).toHaveBeenCalledTimes(1)
  })

  it('handles multi-restriction Track V4 playability, skips doomed expired fetches, and avoids spurious 401 backoff when token already rotated', async () => {
    // 1. Multi-restriction Track V4 (empty countries_allowed for free + non-empty countries_allowed
    //    for subscription + audio file) decodes isPlayable: true, both directly and on relink alt
    const multiRestrictionPlayable = concatBytes(
      pbString(2, 'Premium Only Track'),
      pbMessage(11, pbString(2, '')),
      pbMessage(11, pbString(2, 'USGBCA')),
      pbMessage(12, pbBytes(1, new Uint8Array(20)))
    )
    expect(decodeTrackV4(multiRestrictionPlayable)?.isPlayable).toBe(true)

    const multiRestrictionAlt = concatBytes(
      pbString(2, 'Blocked Primary'),
      pbMessage(11, pbString(2, '')),
      pbMessage(
        13,
        concatBytes(
          pbMessage(11, pbString(2, '')),
          pbMessage(11, pbString(2, 'US')),
          pbMessage(12, pbBytes(1, new Uint8Array(20)))
        )
      )
    )
    expect(decodeTrackV4(multiRestrictionAlt)?.isPlayable).toBe(true)

    // 2. Fetcher: already-expired token triggers auth recovery without firing doomed HTTP request
    const { SpotifySessionStore } = await import('../session')
    const now = Date.now()
    const expiredSession = new SpotifySessionStore()
    expiredSession.setAccessToken('expired-fetcher-token-1234', {
      source: 'api-token',
      expiresAtMs: now - 5_000
    })
    const onRecoverExpired = vi.fn(() => true)
    expiredSession.setAuthRecoveryHandler(onRecoverExpired)

    applicationStore.setState((s) => ({
      isLoggedIn: true,
      userSettings: { ...s.userSettings, enableWebWidget: true, allowExtraMetadata: true }
    }))

    const cache = new ExtendedMetadataCache()
    const expiredFetch = vi.fn()
    const expiredFetcher = new ExtendedMetadataFetcher(
      cache,
      expiredFetch,
      undefined,
      expiredSession
    )
    await expiredFetcher.fetchOneShotDemand({
      tracks: [
        {
          exposedUri: 'spotify:track:doomedExpired',
          itemType: 'track',
          isLocal: false,
          fields: new Set(['audio']),
          priority: 'high'
        }
      ],
      albums: [],
      artists: [],
      context: null,
      pinnedUris: ['spotify:track:doomedExpired']
    })
    expect(expiredFetch).not.toHaveBeenCalled()
    expect(onRecoverExpired).toHaveBeenCalledTimes(1)

    // 3. Fetcher: 401 on an already-rotated token does NOT trigger auth recovery or 30s auth backoff
    vi.useFakeTimers()
    try {
      const rotSession = new SpotifySessionStore()
      rotSession.setAccessToken('old-fetcher-token-1234567890', {
        source: 'api-token',
        expiresAtMs: Date.now() + 3_600_000
      })
      const onRecoverRot = vi.fn(() => true)
      rotSession.setAuthRecoveryHandler(onRecoverRot)

      const rotCache = new ExtendedMetadataCache()
      let fetchCalls = 0
      const rotFetch = vi.fn(async (_url: string, init?: RequestInit) => {
        fetchCalls += 1
        const auth = (init?.headers as Record<string, string>)?.Authorization
        if (auth === 'Bearer old-fetcher-token-1234567890') {
          // Simulate a natural token rotation arriving while the older request was in flight
          rotSession.setAccessToken('fresh-fetcher-token-1234567890', {
            source: 'api-token',
            expiresAtMs: Date.now() + 3_600_000
          })
          return makeBinaryResponse(new Uint8Array(0), { status: 401 })
        }
        return makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:rotated401',
              statusCode: 200,
              value: pbFloat64(1, 128)
            }
          ])
        )
      })
      const rotFetcher = new ExtendedMetadataFetcher(rotCache, rotFetch, undefined, rotSession)
      rotFetcher.setDemand({
        tracks: [
          {
            exposedUri: 'spotify:track:rotated401',
            itemType: 'track',
            isLocal: false,
            fields: new Set(['audio']),
            priority: 'high'
          }
        ],
        albums: [],
        artists: [],
        context: null,
        pinnedUris: ['spotify:track:rotated401']
      })

      await vi.advanceTimersByTimeAsync(200)
      expect(fetchCalls).toBe(2)
      expect(onRecoverRot).not.toHaveBeenCalled()
      expect(rotCache.getTrackAudio('spotify:track:rotated401')?.bpm).toBeCloseTo(128)
      rotFetcher.resetSession({ wipeToken: true })

      // 4. Fetcher: 403 client-token rejection marks clientToken rejected, triggers recovery,
      //    arms backoffTimer, and immediately recovers when a fresh clientToken arrives
      const ct403Session = new SpotifySessionStore()
      ct403Session.setAccessToken('same-access-tok-123456', {
        source: 'api-token',
        expiresAtMs: Date.now() + 3_600_000
      })
      ct403Session.setClientToken('stale-fetcher-ctok-111', { source: 'header' })
      const onCt403Recover = vi.fn(() => true)
      ct403Session.setAuthRecoveryHandler(onCt403Recover)

      const ct403Cache = new ExtendedMetadataCache()
      let ct403Calls = 0
      const ct403Fetch = vi.fn(async (_url: string, init?: RequestInit) => {
        ct403Calls += 1
        const ctok = (init?.headers as Record<string, string>)?.['client-token']
        if (ctok === 'stale-fetcher-ctok-111') {
          return new Response('{"error":"Invalid client-token"}', { status: 403 })
        }
        return makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:ct403Recover',
              statusCode: 200,
              value: pbFloat64(1, 132)
            }
          ])
        )
      })
      const ct403Fetcher = new ExtendedMetadataFetcher(
        ct403Cache,
        ct403Fetch,
        undefined,
        ct403Session
      )
      ct403Fetcher.setDemand({
        tracks: [
          {
            exposedUri: 'spotify:track:ct403Recover',
            itemType: 'track',
            isLocal: false,
            fields: new Set(['audio']),
            priority: 'high'
          }
        ],
        albums: [],
        artists: [],
        context: null,
        pinnedUris: ['spotify:track:ct403Recover']
      })

      await vi.advanceTimersByTimeAsync(50)
      expect(ct403Calls).toBe(1)
      expect(ct403Session.getSnapshot().clientToken).toBeNull()
      expect(onCt403Recover).toHaveBeenCalledTimes(1)

      // Fresh clientToken arrives (same accessToken!) -> clears 30s auth backoff and retries immediately
      ct403Session.setClientToken('fresh-fetcher-ctok-222', {
        source: 'clienttoken',
        expiresAtMs: Date.now() + 3_600_000
      })
      await vi.advanceTimersByTimeAsync(50)
      expect(ct403Calls).toBe(2)
      expect(ct403Cache.getTrackAudio('spotify:track:ct403Recover')?.bpm).toBeCloseTo(132)
      ct403Fetcher.resetSession({ wipeToken: true })

      // 5. Fetcher: generic 403 arms 30s backoffTimer so permanent demand retries instead of dropping forever
      const gen403Session = new SpotifySessionStore()
      gen403Session.setAccessToken('gen403-access-tok-1234', {
        source: 'api-token',
        expiresAtMs: Date.now() + 3_600_000
      })
      const gen403Cache = new ExtendedMetadataCache()
      let gen403Calls = 0
      const gen403Fetch = vi.fn(async () => {
        gen403Calls += 1
        if (gen403Calls === 1) {
          return new Response('forbidden', { status: 403 })
        }
        return makeBinaryResponse(
          buildBatchedResponse([
            {
              kind: EXT_AUDIO_ATTRIBUTES_V2,
              entityUri: 'spotify:track:gen403Retry',
              statusCode: 200,
              value: pbFloat64(1, 118)
            }
          ])
        )
      })
      const gen403Fetcher = new ExtendedMetadataFetcher(
        gen403Cache,
        gen403Fetch,
        undefined,
        gen403Session
      )
      gen403Fetcher.setDemand({
        tracks: [
          {
            exposedUri: 'spotify:track:gen403Retry',
            itemType: 'track',
            isLocal: false,
            fields: new Set(['audio']),
            priority: 'high'
          }
        ],
        albums: [],
        artists: [],
        context: null,
        pinnedUris: ['spotify:track:gen403Retry']
      })

      await vi.advanceTimersByTimeAsync(50)
      expect(gen403Calls).toBe(1)
      await vi.advanceTimersByTimeAsync(30_200)
      expect(gen403Calls).toBe(2)
      expect(gen403Cache.getTrackAudio('spotify:track:gen403Retry')?.bpm).toBeCloseTo(118)
      gen403Fetcher.resetSession({ wipeToken: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
