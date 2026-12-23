import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getPath: vi.fn().mockReturnValue('/mocked-output/dir/')
  },
  net: {
    fetch: vi.fn()
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

vi.mock('../disk-storage', () => ({
  settingsDiskStore: { store: {} }
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

import { SpotifyApiError } from './api-error'
import { ExtendedMetadataCache } from './extended-metadata/cache'
import {
  EXT_ALBUM_V4,
  EXT_IDENTITY_TRAIT,
  EXT_ON_PLATFORM_REPUTATION_TRAIT,
  EXT_TRACK_V4,
  EXT_VISUAL_IDENTITY_TRAIT
} from './extended-metadata/decoders'
import { SpotifyLookupService, validateLookupQueryParams } from './lookup'
import { SpotifySessionStore } from './session'

// Minimal protobuf encoding helpers for deterministic unit tests
const encodeVarint = (val: number): number[] => {
  const out: number[] = []
  let n = val >>> 0
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  out.push(n)
  return out
}

const encodeZigZag = (val: number): number => ((val << 1) ^ (val >> 31)) >>> 0

const fieldVarint = (fieldNumber: number, val: number): Uint8Array =>
  new Uint8Array([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(val)])

const fieldBytes = (fieldNumber: number, data: Uint8Array): Uint8Array =>
  new Uint8Array([...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(data.length), ...data])

const fieldString = (fieldNumber: number, value: string): Uint8Array =>
  fieldBytes(fieldNumber, new TextEncoder().encode(value))

const concatBytes = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

const base62ToGid = (id: string): Uint8Array => {
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  let value = 0n
  for (const ch of id) {
    value = value * 62n + BigInt(alphabet.indexOf(ch))
  }
  const bytes = new Uint8Array(16)
  for (let i = 15; i >= 0; i--) {
    bytes[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return bytes
}

const wrapBatchedResponse = (
  entries: Array<{
    extensionKind: number
    entityUri: string
    statusCode: number
    payload?: Uint8Array
  }>
): Uint8Array<ArrayBuffer> => {
  const byKind = new Map<number, typeof entries>()
  for (const entry of entries) {
    const arr = byKind.get(entry.extensionKind) ?? []
    arr.push(entry)
    byKind.set(entry.extensionKind, arr)
  }
  const arrayMsgs: Uint8Array[] = []
  for (const [kind, list] of byKind) {
    const entityMsgs = list.map((it) => {
      const header = fieldVarint(1, it.statusCode)
      const parts = [fieldBytes(1, header), fieldString(2, it.entityUri)]
      if (it.payload) {
        const anyMsg = concatBytes(
          fieldString(1, 'type.googleapis.com/test'),
          fieldBytes(2, it.payload)
        )
        parts.push(fieldBytes(3, anyMsg))
      }
      return fieldBytes(3, concatBytes(...parts))
    })
    arrayMsgs.push(fieldBytes(2, concatBytes(fieldVarint(2, kind), ...entityMsgs)))
  }
  return concatBytes(...arrayMsgs)
}

const buildTrackV4Proto = (opts: {
  id: string
  name: string
  explicit?: boolean
  durationMs?: number
  albumId?: string
  albumName?: string
  artistId?: string
  artistName?: string
  hasFile?: boolean
  blocked?: boolean
  hasPlayableAlt?: boolean
  originalTitle?: string
  versionTitle?: string
  canonicalUri?: string
}): Uint8Array => {
  const parts: Uint8Array[] = [fieldBytes(1, base62ToGid(opts.id)), fieldString(2, opts.name)]
  if (opts.albumId || opts.albumName) {
    const albumParts: Uint8Array[] = []
    if (opts.albumId) albumParts.push(fieldBytes(1, base62ToGid(opts.albumId)))
    if (opts.albumName) albumParts.push(fieldString(2, opts.albumName))
    parts.push(fieldBytes(3, concatBytes(...albumParts)))
  }
  if (opts.artistId && opts.artistName) {
    parts.push(
      fieldBytes(
        4,
        concatBytes(fieldBytes(1, base62ToGid(opts.artistId)), fieldString(2, opts.artistName))
      )
    )
  }
  if (opts.durationMs !== undefined) {
    parts.push(fieldVarint(7, encodeZigZag(opts.durationMs)))
  }
  if (opts.explicit !== undefined) {
    parts.push(fieldVarint(9, opts.explicit ? 1 : 0))
  }
  if (opts.blocked) {
    parts.push(fieldBytes(11, fieldBytes(2, new Uint8Array(0))))
  }
  if (opts.hasFile) {
    parts.push(fieldBytes(12, fieldVarint(2, 1)))
  }
  if (opts.hasPlayableAlt) {
    parts.push(fieldBytes(13, fieldBytes(12, fieldVarint(2, 1))))
  }
  if (opts.originalTitle) {
    parts.push(fieldString(27, opts.originalTitle))
  }
  if (opts.versionTitle) {
    parts.push(fieldString(28, opts.versionTitle))
  }
  if (opts.canonicalUri) {
    parts.push(fieldString(36, opts.canonicalUri))
  }
  return concatBytes(...parts)
}

const buildAlbumV4Proto = (opts: {
  name?: string
  label?: string
  discCount?: number
  originalTitle?: string
  versionTitle?: string
}): Uint8Array => {
  const parts: Uint8Array[] = []
  if (opts.name) parts.push(fieldString(2, opts.name))
  if (opts.label) parts.push(fieldString(5, opts.label))
  for (let i = 0; i < (opts.discCount ?? 0); i++) {
    parts.push(fieldBytes(11, fieldVarint(1, encodeZigZag(i + 1))))
  }
  if (opts.originalTitle) parts.push(fieldString(18, opts.originalTitle))
  if (opts.versionTitle) parts.push(fieldString(19, opts.versionTitle))
  return concatBytes(...parts)
}

const buildReputationProto = (aiPersona: 'confirmed' | 'likely'): Uint8Array =>
  fieldBytes(9, fieldBytes(3, fieldBytes(aiPersona === 'confirmed' ? 1 : 2, new Uint8Array(0))))

describe('validateLookupQueryParams', () => {
  it('accepts valid track URIs and optional meta/waveformBins', () => {
    const res = validateLookupQueryParams({
      uri: 'spotify:track:0DiWol3AO6WpXZgp0goxAV',
      meta: 'artist,catalog,album',
      waveformBins: '128'
    })
    expect(res.uri).toBe('spotify:track:0DiWol3AO6WpXZgp0goxAV')
    expect(Array.from(res.metaFields ?? []).sort()).toEqual(['album', 'artist', 'catalog'])
    expect(res.waveformBins).toBe(128)
  })

  it('rejects non-track URIs, URLs, context meta, and scoped meta fields', () => {
    expect(() =>
      validateLookupQueryParams({ uri: 'spotify:album:2noRn2Aes5aoNVsU6iWThc' })
    ).toThrow(SpotifyApiError)
    expect(() =>
      validateLookupQueryParams({ uri: 'https://open.spotify.com/track/0DiWol3AO6WpXZgp0goxAV' })
    ).toThrow(SpotifyApiError)
    expect(() =>
      validateLookupQueryParams({ uri: 'spotify:track:0DiWol3AO6WpXZgp0goxAV', meta: 'context' })
    ).toThrow(SpotifyApiError)
    expect(() =>
      validateLookupQueryParams({
        uri: 'spotify:track:0DiWol3AO6WpXZgp0goxAV',
        meta: 'colors:current'
      })
    ).toThrow(SpotifyApiError)
  })
})

describe('SpotifyLookupService', () => {
  const TRACK_ID = '0DiWol3AO6WpXZgp0goxAV'
  const TRACK_URI = `spotify:track:${TRACK_ID}`
  const ALBUM_ID = '2noRn2Aes5aoNVsU6iWThc'
  const ALBUM_URI = `spotify:album:${ALBUM_ID}`
  const ARTIST_ID = '4tZwfgrHOc3mvqYlEYSvVi'
  const ARTIST_URI = `spotify:artist:${ARTIST_ID}`

  it('enforces Option B feature gating (base allowed with search only; ?meta= requires allowExtraMetadata)', async () => {
    const session = new SpotifySessionStore()
    session.setAccessToken('valid-token-1234567890', { source: 'api-token' })
    const cache = new ExtendedMetadataCache()
    const fetchMock = vi.fn(async () => {
      const payload = buildTrackV4Proto({
        id: TRACK_ID,
        name: 'One More Time',
        durationMs: 320357,
        albumId: ALBUM_ID,
        albumName: 'Discovery',
        artistId: ARTIST_ID,
        artistName: 'Daft Punk',
        hasFile: true
      })
      return new Response(
        wrapBatchedResponse([
          { extensionKind: EXT_TRACK_V4, entityUri: TRACK_URI, statusCode: 200, payload }
        ]),
        { status: 200 }
      )
    })

    const service = new SpotifyLookupService(session, cache, fetchMock, () => ({
      isLoggedIn: true,
      trackMap: {},
      userSettings: { allowSearch: true, allowExtraMetadata: false }
    }))

    // Base lookup works with allowSearch only and does not write into extendedMetadataCache.
    const base = await service.lookup({ uri: TRACK_URI })
    expect(base.item.uri).toBe(TRACK_URI)
    expect(base.item.name).toBe('One More Time')
    expect(base.item.isExplicit).toBe(false)
    expect(base.item.isPlayable).toBe(true)
    expect(base.item.album.images).toBeNull()
    expect(base.meta).toBeUndefined()
    expect(cache.getTrackV4(TRACK_URI)).toBeUndefined()

    // ?meta= fails loud with 403 feature_disabled when allowExtraMetadata is off.
    await expect(service.lookup({ uri: TRACK_URI, meta: 'artist' })).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled'
    })
  })

  it('resolves playability accurately for directly playable, relinked, unplayable, and 404 tracks', async () => {
    const session = new SpotifySessionStore()
    session.setAccessToken('valid-token-1234567890', { source: 'api-token' })
    const cache = new ExtendedMetadataCache()

    const RELINK_ID = '6rqhFgbbKwnb9MLmUQDhG6'
    const RELINK_URI = `spotify:track:${RELINK_ID}`
    const UNPLAYABLE_ID = '30bpN8MVoB63JgqAgIl4BY'
    const UNPLAYABLE_URI = `spotify:track:${UNPLAYABLE_ID}`
    const MISSING_URI = 'spotify:track:0000000000000000000000'

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const parsed = JSON.parse(String(init?.body)) as {
        entityRequest: Array<{ entityUri: string }>
      }
      const reqUri = parsed.entityRequest[0].entityUri
      if (reqUri === RELINK_URI) {
        const payload = buildTrackV4Proto({
          id: RELINK_ID,
          name: 'Speak To Me',
          blocked: true,
          hasFile: false,
          hasPlayableAlt: true,
          originalTitle: 'Speak To Me',
          versionTitle: '2011 Remastered Version'
        })
        return new Response(
          wrapBatchedResponse([
            { extensionKind: EXT_TRACK_V4, entityUri: RELINK_URI, statusCode: 200, payload }
          ]),
          { status: 200 }
        )
      }
      if (reqUri === UNPLAYABLE_URI) {
        const payload = buildTrackV4Proto({
          id: UNPLAYABLE_ID,
          name: 'Japan',
          blocked: true,
          hasFile: false,
          hasPlayableAlt: false
        })
        return new Response(
          wrapBatchedResponse([
            { extensionKind: EXT_TRACK_V4, entityUri: UNPLAYABLE_URI, statusCode: 200, payload }
          ]),
          { status: 200 }
        )
      }
      return new Response(
        wrapBatchedResponse([
          { extensionKind: EXT_TRACK_V4, entityUri: MISSING_URI, statusCode: 404 }
        ]),
        { status: 200 }
      )
    })

    const service = new SpotifyLookupService(session, cache, fetchMock, () => ({
      isLoggedIn: true,
      trackMap: {},
      userSettings: { allowSearch: true, allowExtraMetadata: true }
    }))

    const relinked = await service.lookup({ uri: RELINK_URI, meta: 'catalog' })
    expect(relinked.item.isPlayable).toBe(true)
    expect(relinked.meta?.tracks[RELINK_URI]?.catalog?.originalTitle).toBe('Speak To Me')
    expect(relinked.meta?.tracks[RELINK_URI]?.catalog?.versionTitle).toBe('2011 Remastered Version')

    const unplayable = await service.lookup({ uri: UNPLAYABLE_URI })
    expect(unplayable.item.isPlayable).toBe(false)

    await expect(service.lookup({ uri: MISSING_URI })).rejects.toMatchObject({
      status: 404,
      code: 'not_found'
    })
  })

  it('fetches album & artist meta (including discCount, originalTitle, versionTitle, aiPersona) and retries once on 401', async () => {
    const session = new SpotifySessionStore()
    session.setAccessToken('stale-token-0000000001', { source: 'api-token' })
    session.setAuthRecoveryHandler(() => {
      session.beginCredentialRefresh()
      queueMicrotask(() => {
        session.setAccessToken('fresh-token-0000000002', { source: 'api-token' })
      })
      return true
    })

    const cache = new ExtendedMetadataCache()
    let callCount = 0
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      callCount += 1
      const auth = (init?.headers as Record<string, string>)?.Authorization
      if (auth === 'Bearer stale-token-0000000001') {
        return new Response('{"error":"token expired"}', { status: 401 })
      }
      const parsed = JSON.parse(String(init?.body)) as {
        entityRequest: Array<{ entityUri: string; query: Array<{ extensionKind: number }> }>
      }
      const respItems: Array<{
        extensionKind: number
        entityUri: string
        statusCode: number
        payload?: Uint8Array
      }> = []
      for (const req of parsed.entityRequest) {
        for (const q of req.query) {
          if (req.entityUri === TRACK_URI && q.extensionKind === EXT_TRACK_V4) {
            respItems.push({
              extensionKind: EXT_TRACK_V4,
              entityUri: TRACK_URI,
              statusCode: 200,
              payload: buildTrackV4Proto({
                id: TRACK_ID,
                name: 'One More Time',
                explicit: true,
                durationMs: 320357,
                albumId: ALBUM_ID,
                albumName: 'Discovery',
                artistId: ARTIST_ID,
                artistName: 'Daft Punk',
                hasFile: true
              })
            })
          } else if (req.entityUri === ALBUM_URI && q.extensionKind === EXT_ALBUM_V4) {
            respItems.push({
              extensionKind: EXT_ALBUM_V4,
              entityUri: ALBUM_URI,
              statusCode: 200,
              payload: buildAlbumV4Proto({
                name: 'Discovery (Deluxe)',
                label: 'Daft Life',
                discCount: 2,
                originalTitle: 'Discovery',
                versionTitle: 'Deluxe'
              })
            })
          } else if (
            req.entityUri === ARTIST_URI &&
            q.extensionKind === EXT_ON_PLATFORM_REPUTATION_TRAIT
          ) {
            respItems.push({
              extensionKind: EXT_ON_PLATFORM_REPUTATION_TRAIT,
              entityUri: ARTIST_URI,
              statusCode: 200,
              payload: buildReputationProto('likely')
            })
          } else if (
            q.extensionKind === EXT_IDENTITY_TRAIT ||
            q.extensionKind === EXT_VISUAL_IDENTITY_TRAIT
          ) {
            respItems.push({
              extensionKind: q.extensionKind,
              entityUri: req.entityUri,
              statusCode: 404
            })
          }
        }
      }
      return new Response(wrapBatchedResponse(respItems), { status: 200 })
    })

    const service = new SpotifyLookupService(session, cache, fetchMock, () => ({
      isLoggedIn: true,
      trackMap: {},
      userSettings: { allowSearch: true, allowExtraMetadata: true }
    }))

    const res = await service.lookup({ uri: TRACK_URI, meta: 'album,artist' })
    expect(callCount).toBe(3) // 1x 401 -> retry Round 1 -> Round 2 (album+artist)
    expect(res.item.isExplicit).toBe(true)
    expect(res.meta?.albums[ALBUM_URI]).toMatchObject({
      label: 'Daft Life',
      discCount: 2,
      originalTitle: 'Discovery',
      versionTitle: 'Deluxe'
    })
    expect(res.meta?.artists[ARTIST_URI]?.aiPersona).toBe('likely')
  })

  it('serves warm extendedMetadataCache during 429 cooldown, aborts mid-flight allowExtraMetadata toggle OFF without cache writes, proceeds inside 30s skew, and marks second 401 rejected', async () => {
    // 1. Warm extendedMetadataCache lookup succeeds during active 429 cooldown while cold lookup gets 429
    let monoNow = 100_000
    const wallNow = 1_766_304_000_000
    const session = new SpotifySessionStore(
      () => 0,
      () => wallNow
    )
    session.setAccessToken('lookup-tok-1111111111', {
      source: 'api-token',
      expiresAtMs: wallNow + 3_600_000,
      serverDateMs: wallNow
    })
    const cache = new ExtendedMetadataCache()
    const coldUri = 'spotify:track:4444444444444444444444'
    let fetchCalls = 0
    const fetch429 = vi.fn(async () => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        return new Response(
          wrapBatchedResponse([
            {
              extensionKind: EXT_TRACK_V4,
              entityUri: TRACK_URI,
              statusCode: 200,
              payload: buildTrackV4Proto({
                id: TRACK_ID,
                name: 'Warm Cached Track',
                durationMs: 200_000,
                albumId: ALBUM_ID,
                albumName: 'Discovery',
                artistId: ARTIST_ID,
                artistName: 'Daft Punk',
                hasFile: true
              })
            }
          ]),
          { status: 200 }
        )
      }
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '15' } })
    })

    const svc429 = new SpotifyLookupService(
      session,
      cache,
      fetch429,
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: true, allowExtraMetadata: true }
      }),
      () => monoNow,
      () => wallNow
    )

    // Populate warm cache for TRACK_URI, then trigger 429 cooldown via coldUri
    const warm1 = await svc429.lookup({ uri: TRACK_URI })
    expect(warm1.item.name).toBe('Warm Cached Track')
    await expect(svc429.lookup({ uri: coldUri })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited'
    })
    // Warm cache lookup for TRACK_URI STILL succeeds during 429 cooldown with zero new fetches!
    const warmDuring429 = await svc429.lookup({ uri: TRACK_URI })
    expect(warmDuring429.item.name).toBe('Warm Cached Track')
    expect(fetchCalls).toBe(2)

    // 2. Mid-flight allowExtraMetadata toggle OFF aborts and never writes to extendedMetadataCache
    let allowExtra = true
    const toggleCache = new ExtendedMetadataCache()
    let resolveToggleFetch!: (res: Response) => void
    const toggleFetch = vi.fn(
      () =>
        new Promise<Response>((r) => {
          resolveToggleFetch = r
        })
    )
    const toggleSvc = new SpotifyLookupService(
      session,
      toggleCache,
      toggleFetch,
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: true, allowExtraMetadata: allowExtra }
      }),
      () => monoNow,
      () => wallNow
    )
    const pendingToggle = toggleSvc.lookup({ uri: TRACK_URI, meta: 'catalog' })
    await vi.waitFor(() => expect(toggleFetch).toHaveBeenCalledTimes(1))
    allowExtra = false
    resolveToggleFetch(
      new Response(
        wrapBatchedResponse([
          {
            extensionKind: EXT_TRACK_V4,
            entityUri: TRACK_URI,
            statusCode: 200,
            payload: buildTrackV4Proto({
              id: TRACK_ID,
              name: 'Must Not Cache',
              durationMs: 200_000,
              albumId: ALBUM_ID,
              albumName: 'Discovery',
              artistId: ARTIST_ID,
              artistName: 'Daft Punk',
              hasFile: true
            })
          }
        ]),
        { status: 200 }
      )
    )
    await expect(pendingToggle).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled'
    })
    expect(toggleCache.getTrackV4(TRACK_URI)).toBeUndefined()

    // 3. Token within 30s skew (isAccessTokenUsable(0) === true) proceeds when recovery is unavailable
    const skewSession = new SpotifySessionStore(
      () => 0,
      () => wallNow
    )
    skewSession.setAccessToken('skew-lookup-tok-123456', {
      source: 'api-token',
      expiresAtMs: wallNow + 10_000,
      serverDateMs: wallNow
    })
    skewSession.setAuthRecoveryHandler(() => false)
    const skewSvc = new SpotifyLookupService(
      skewSession,
      new ExtendedMetadataCache(),
      vi.fn(
        async () =>
          new Response(
            wrapBatchedResponse([
              {
                extensionKind: EXT_TRACK_V4,
                entityUri: TRACK_URI,
                statusCode: 200,
                payload: buildTrackV4Proto({
                  id: TRACK_ID,
                  name: 'Skew Valid Track',
                  durationMs: 200_000,
                  albumId: ALBUM_ID,
                  albumName: 'Discovery',
                  artistId: ARTIST_ID,
                  artistName: 'Daft Punk',
                  hasFile: true
                })
              }
            ]),
            { status: 200 }
          )
      ),
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: true, allowExtraMetadata: false }
      }),
      () => monoNow,
      () => wallNow
    )
    const skewRes = await skewSvc.lookup({ uri: TRACK_URI })
    expect(skewRes.item.name).toBe('Skew Valid Track')

    // 4. Second consecutive 401 (attempt === 1) still marks the second access token rejected
    const dbl401Session = new SpotifySessionStore()
    dbl401Session.setAccessToken('lookup-401-tok-111111', { source: 'api-token' })
    dbl401Session.setAuthRecoveryHandler(() => {
      dbl401Session.beginCredentialRefresh()
      queueMicrotask(() => {
        dbl401Session.setAccessToken('lookup-401-tok-222222', { source: 'api-token' })
        dbl401Session.endCredentialRefresh()
      })
      return true
    })
    const dbl401Svc = new SpotifyLookupService(
      dbl401Session,
      new ExtendedMetadataCache(),
      vi.fn(async () => new Response('unauthorized', { status: 401 })),
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: true, allowExtraMetadata: false }
      }),
      () => {
        monoNow += 1
        return monoNow
      },
      () => wallNow
    )
    await expect(dbl401Svc.lookup({ uri: TRACK_URI })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_auth_error'
    })
    expect(dbl401Session.getSnapshot().accessToken).toBeNull()

    // 5. 403 client-token rejection marks clientToken rejected and retries once cleanly
    const ct403Session = new SpotifySessionStore()
    ct403Session.setAccessToken('lookup-ct403-tok-111111', { source: 'api-token' })
    ct403Session.setClientToken('stale-lookup-ctok-1111', { source: 'header' })
    const ct403Headers: Array<string | undefined> = []
    let ct403Attempt = 0
    const ct403Fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      ct403Attempt += 1
      ct403Headers.push((init?.headers as Record<string, string>)['client-token'])
      if (ct403Attempt === 1) {
        return new Response('{"error":"Invalid client-token"}', { status: 403 })
      }
      return new Response(
        wrapBatchedResponse([
          {
            extensionKind: EXT_TRACK_V4,
            entityUri: TRACK_URI,
            statusCode: 200,
            payload: buildTrackV4Proto({
              id: TRACK_ID,
              name: 'Recovered Lookup',
              durationMs: 200_000,
              albumId: ALBUM_ID,
              albumName: 'Discovery',
              artistId: ARTIST_ID,
              artistName: 'Daft Punk',
              hasFile: true
            })
          }
        ]),
        { status: 200 }
      )
    })
    const ct403Svc = new SpotifyLookupService(
      ct403Session,
      new ExtendedMetadataCache(),
      ct403Fetch,
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: true, allowExtraMetadata: false }
      }),
      () => monoNow,
      () => wallNow
    )
    const ct403Res = await ct403Svc.lookup({ uri: TRACK_URI })
    expect(ct403Res.item.name).toBe('Recovered Lookup')
    expect(ct403Attempt).toBe(2)
    expect(ct403Headers).toEqual(['stale-lookup-ctok-1111', undefined])
    expect(ct403Session.getSnapshot().clientToken).toBeNull()

    // 6. Mid-flight allowSearch toggle OFF (base lookup with allowExtraMetadata=false) rejects
    //    with 403 feature_disabled and does not cache baseLookupCache
    let allowSearchBase = true
    let resolveBaseToggle!: (res: Response) => void
    const baseToggleFetch = vi.fn(
      () =>
        new Promise<Response>((r) => {
          resolveBaseToggle = r
        })
    )
    const baseToggleSvc = new SpotifyLookupService(
      session,
      new ExtendedMetadataCache(),
      baseToggleFetch,
      () => ({
        isLoggedIn: true,
        trackMap: {},
        userSettings: { allowSearch: allowSearchBase, allowExtraMetadata: false }
      }),
      () => monoNow,
      () => wallNow
    )
    const pendingBaseToggle = baseToggleSvc.lookup({ uri: TRACK_URI })
    await vi.waitFor(() => expect(baseToggleFetch).toHaveBeenCalledTimes(1))
    allowSearchBase = false
    resolveBaseToggle(
      new Response(
        wrapBatchedResponse([
          {
            extensionKind: EXT_TRACK_V4,
            entityUri: TRACK_URI,
            statusCode: 200,
            payload: buildTrackV4Proto({
              id: TRACK_ID,
              name: 'Must Not Base Cache',
              durationMs: 200_000,
              albumId: ALBUM_ID,
              albumName: 'Discovery',
              artistId: ARTIST_ID,
              artistName: 'Daft Punk',
              hasFile: true
            })
          }
        ]),
        { status: 200 }
      )
    )
    await expect(pendingBaseToggle).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled'
    })
  })
})
