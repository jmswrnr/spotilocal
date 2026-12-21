import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

import {
  PATHFINDER_QUERY_URL,
  SEARCH_TRACKS_HASH,
  SEARCH_TRACKS_OPERATION,
  SpotifySearchClient,
  validateSearchQueryParams
} from './search'
import { SpotifySessionStore } from './session'

const makePathfinderResponse = (
  overrides: {
    items?: unknown[]
    totalCount?: number
    pagingInfo?: Record<string, unknown>
    errors?: unknown[]
  } = {}
) => ({
  data: {
    searchV2: {
      tracksV2: {
        totalCount: overrides.totalCount ?? 2,
        ...(overrides.pagingInfo !== undefined ? { pagingInfo: overrides.pagingInfo } : {}),
        items: overrides.items ?? [
          {
            item: {
              __typename: 'TrackResponseWrapper',
              data: {
                __typename: 'Track',
                uri: 'spotify:track:4J4KcVmHSypHymgMpAP9cn',
                name: 'Sound of You',
                duration: { totalMilliseconds: 215432 },
                contentRating: { label: 'EXPLICIT' },
                playability: { playable: true },
                albumOfTrack: {
                  uri: 'spotify:album:1234567890abcdef',
                  name: 'Inertia',
                  coverArt: {
                    sources: [
                      { width: 300, url: 'https://i.scdn.co/image/med300' },
                      { width: 64, url: 'https://i.scdn.co/image/sm64' },
                      { width: 640, url: 'https://i.scdn.co/image/lg640' }
                    ]
                  }
                },
                artists: {
                  items: [
                    {
                      uri: 'spotify:artist:7MqnCTCAX6SsIYYdJCQj9B',
                      profile: { name: 'Pendulum' }
                    }
                  ]
                }
              }
            }
          },
          {
            item: {
              data: {
                __typename: 'RestrictedContent',
                uri: 'spotify:track:restricted'
              }
            }
          }
        ]
      }
    }
  },
  ...(overrides.errors ? { errors: overrides.errors } : {})
})

const makeJsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  ({
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
  }) as unknown as Response

describe('validateSearchQueryParams', () => {
  it('validates q, limit, and offset strictly and rejects arrays/non-integers', () => {
    expect(validateSearchQueryParams({ q: '  daft punk  ' })).toEqual({
      query: 'daft punk',
      limit: 10,
      offset: 0
    })
    expect(validateSearchQueryParams({ q: 'a', limit: '25', offset: '50' })).toEqual({
      query: 'a',
      limit: 25,
      offset: 50
    })

    expect(() => validateSearchQueryParams({ q: ['a', 'b'] })).toThrowError(/q/)
    expect(() => validateSearchQueryParams({ q: '   ' })).toThrowError(/empty/)
    expect(() => validateSearchQueryParams({ q: 'x'.repeat(201) })).toThrowError(/200/)
    expect(() => validateSearchQueryParams({ q: 'ok', limit: '10abc' })).toThrowError(/limit/)
    expect(() => validateSearchQueryParams({ q: 'ok', limit: '51' })).toThrowError(/limit/)
    expect(() => validateSearchQueryParams({ q: 'ok', offset: '1001' })).toThrowError(/offset/)
  })
})

describe('SpotifySearchClient', () => {
  let session: SpotifySessionStore
  let isLoggedIn: boolean | null
  let fakeNow: number

  beforeEach(() => {
    session = new SpotifySessionStore()
    session.setAccessToken('bearer-token-1234567890')
    session.setUserAgent('Mozilla/5.0 Test')
    isLoggedIn = true
    fakeNow = 10_000
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('normalizes Pathfinder tracksV2 into SpotilocalSearchTrack, caches with caller casing, and honors explicit pagingInfo.nextOffset: null', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(PATHFINDER_QUERY_URL)
      expect(init?.method).toBe('POST')
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({
        operationName: SEARCH_TRACKS_OPERATION,
        variables: { searchTerm: 'Pendulum', offset: 0, limit: 5 },
        extensions: { persistedQuery: { version: 1, sha256Hash: SEARCH_TRACKS_HASH } }
      })
      return makeJsonResponse(
        makePathfinderResponse({ totalCount: 5000, pagingInfo: { nextOffset: null } })
      )
    })

    const client = new SpotifySearchClient(
      session,
      fetchMock,
      () => ({ isLoggedIn }),
      () => fakeNow
    )

    const res1 = await client.search({ q: 'Pendulum', limit: '5' })
    expect(res1.query).toBe('Pendulum')
    expect(res1.total).toBe(5000)
    // Explicit pagingInfo.nextOffset: null MUST produce hasMore: false even when totalCount > items
    expect(res1.hasMore).toBe(false)
    expect(res1.items).toHaveLength(1)
    expect(res1.items[0]).toEqual({
      type: 'track',
      uri: 'spotify:track:4J4KcVmHSypHymgMpAP9cn',
      name: 'Sound of You',
      durationMs: 215432,
      isLocal: false,
      isExplicit: true,
      canvas: null,
      images: null,
      album: {
        uri: 'spotify:album:1234567890abcdef',
        name: 'Inertia',
        images: {
          small: 'https://i.scdn.co/image/sm64',
          medium: 'https://i.scdn.co/image/med300',
          large: 'https://i.scdn.co/image/lg640'
        }
      },
      artists: [{ name: 'Pendulum', uri: 'spotify:artist:7MqnCTCAX6SsIYYdJCQj9B' }],
      isPlayable: true
    })

    // Cache hit with different casing echoes caller's exact query casing without re-fetching
    const res2 = await client.search({ q: 'pendulum', limit: '5' })
    expect(res2.query).toBe('pendulum')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Already-aborted AbortSignal rejects with AbortError even on a warm cache hit
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      client.search({ q: 'pendulum', limit: '5' }, { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // After reset(), cache is wiped
    client.reset()
    await client.search({ q: 'Pendulum', limit: '5' })
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('maps PERSISTED_QUERY_NOT_FOUND to 502 search_unavailable, enforces readiness, and deduplicates in-flight aborts', async () => {
    isLoggedIn = null
    const fetchMock = vi.fn<(_url: string, _init?: RequestInit) => Promise<Response>>(async () =>
      makeJsonResponse(makePathfinderResponse())
    )
    const client = new SpotifySearchClient(
      session,
      fetchMock,
      () => ({ isLoggedIn }),
      () => fakeNow
    )

    await expect(client.search({ q: 'test' })).rejects.toMatchObject({
      status: 503,
      code: 'session_not_ready'
    })
    isLoggedIn = false
    await expect(client.search({ q: 'test' })).rejects.toMatchObject({
      status: 503,
      code: 'not_logged_in'
    })
    isLoggedIn = true

    // PERSISTED_QUERY_NOT_FOUND -> 502 search_unavailable (not cached!)
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse({
        errors: [
          {
            message: 'PersistedQueryNotFound',
            extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' }
          }
        ]
      })
    )
    await expect(client.search({ q: 'rotated' })).rejects.toMatchObject({
      status: 502,
      code: 'search_unavailable',
      message: 'Spotify catalog search query hash is no longer accepted by Spotify'
    })

    // Ref-counted deduplication: aborting caller #1 does NOT abort caller #2's shared fetch
    let capturedSignal: AbortSignal | undefined
    let resolveUpstream!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((resolve) => {
          capturedSignal = init?.signal ?? undefined
          resolveUpstream = resolve
        })
    )
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const p1 = client.search({ q: 'dedup' }, { signal: ac1.signal })
    const p2 = client.search({ q: 'dedup' }, { signal: ac2.signal })
    ac1.abort()
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(capturedSignal?.aborted).toBe(false)
    resolveUpstream(makeJsonResponse(makePathfinderResponse({ pagingInfo: { nextOffset: 10 } })))
    const res2 = await p2
    expect(res2.hasMore).toBe(true)
  })

  it('rejects with SpotifyApiError (never AbortError) on reset() mid-fetch or mid-body, and avoids sole-waiter abort inFlight race', async () => {
    let allowSearch = true
    let resolveFetch!: (res: Response) => void
    let fetchSignals: Array<AbortSignal | undefined> = []
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          const sig = init?.signal ?? undefined
          fetchSignals.push(sig)
          if (sig) {
            sig.addEventListener(
              'abort',
              () => {
                const err = new Error('aborted')
                err.name = 'AbortError'
                reject(err)
              },
              { once: true }
            )
          }
          resolveFetch = resolve
        })
    )
    const client = new SpotifySearchClient(
      session,
      fetchMock,
      () => ({ isLoggedIn, userSettings: { allowSearch } }),
      () => fakeNow
    )

    // 0. allowSearch === false rejects immediately before issuing a fetch
    allowSearch = false
    await expect(client.search({ q: 'disabled-preflight' })).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled',
      message: 'Catalog search is disabled in Spotilocal Preferences'
    })
    allowSearch = true

    // 1. reset() after disabling allowSearch rejects connected caller with 403 feature_disabled (NOT AbortError)
    const pDisabled = client.search({ q: 'in-flight-disable' })
    allowSearch = false
    client.reset()
    await expect(pDisabled).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled',
      message: 'Catalog search is disabled in Spotilocal Preferences'
    })
    allowSearch = true

    // 1b. reset() racing right as fetchFn resolves with HTTP 500 still maps to 403 feature_disabled (not 502)
    let resolveLate500!: (res: Response) => void
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveLate500 = resolve
        })
    )
    const pLate500 = client.search({ q: 'late-500-after-disable' })
    allowSearch = false
    client.reset()
    resolveLate500(makeJsonResponse('err', 500))
    await expect(pLate500).rejects.toMatchObject({
      status: 403,
      code: 'feature_disabled',
      message: 'Catalog search is disabled in Spotilocal Preferences'
    })
    allowSearch = true

    // 2. reset() on logout during mid-body stream read rejects with 503 not_logged_in (NOT AbortError)
    fetchMock.mockImplementationOnce(async (_url, init) => {
      const sig = init?.signal
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          sig?.addEventListener(
            'abort',
            () => {
              const err = new Error('body aborted')
              err.name = 'AbortError'
              controller.error(err)
            },
            { once: true }
          )
        }
      })
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        body: stream
      } as unknown as Response
    })
    const pLogoutBody = client.search({ q: 'mid-body-logout' })
    await Promise.resolve()
    await Promise.resolve()
    isLoggedIn = false
    client.reset()
    await expect(pLogoutBody).rejects.toMatchObject({
      status: 503,
      code: 'not_logged_in'
    })
    isLoggedIn = true

    // 3. Sole-waiter abort synchronously removes cacheKey from inFlight so an immediate second caller starts a fresh fetch
    fetchSignals = []
    const ac1 = new AbortController()
    const p1 = client.search({ q: 'race-key' }, { signal: ac1.signal })
    ac1.abort()
    // Immediately invoke caller #2 before any microtask flush!
    const p2 = client.search({ q: 'race-key' })
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchSignals).toHaveLength(2)
    expect(fetchSignals[0]?.aborted).toBe(true)
    expect(fetchSignals[1]?.aborted).toBe(false)
    resolveFetch(makeJsonResponse(makePathfinderResponse()))
    const res2 = await p2
    expect(res2.items).toHaveLength(1)
  })

  it('handles 429 cooldown, 401/403/3xx/5xx, >2 MB body limit, body timeout, and max concurrent in-flight cap', async () => {
    const fetchMock = vi.fn<(_url: string, _init?: RequestInit) => Promise<Response>>()
    const client = new SpotifySearchClient(
      session,
      fetchMock,
      () => ({ isLoggedIn }),
      () => fakeNow
    )

    // 3xx redirect -> 502 upstream_error
    fetchMock.mockResolvedValueOnce(makeJsonResponse('', 302))
    await expect(client.search({ q: 'redir' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search returned unexpected redirect (302)',
      upstreamStatus: 302
    })

    // 401/403 -> 502 upstream_auth_error
    fetchMock.mockResolvedValueOnce(makeJsonResponse('', 401))
    await expect(client.search({ q: 'auth' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_auth_error',
      message: 'Spotify rejected catalog search authorization (HTTP 401)',
      upstreamStatus: 401
    })

    // 500 -> 502 upstream_error
    fetchMock.mockResolvedValueOnce(makeJsonResponse('', 500))
    await expect(client.search({ q: 'err500' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search returned HTTP 500',
      upstreamStatus: 500
    })

    // Network error, invalid JSON, non-object JSON, and missing tracksV2 -> 502 upstream_error
    fetchMock.mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(client.search({ q: 'net-err' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Failed to reach Spotify catalog search'
    })

    fetchMock.mockResolvedValueOnce(makeJsonResponse('{not-json', 200))
    await expect(client.search({ q: 'bad-json' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search returned invalid JSON'
    })

    fetchMock.mockResolvedValueOnce(makeJsonResponse([], 200))
    await expect(client.search({ q: 'bad-shape' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search returned unexpected response shape'
    })

    fetchMock.mockResolvedValueOnce(makeJsonResponse({ data: {} }, 200))
    await expect(client.search({ q: 'no-tracks' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search response did not include tracksV2'
    })

    // >2 MB response -> 502 upstream_error
    fetchMock.mockResolvedValueOnce(
      makeJsonResponse('ok', 200, { 'content-length': String(3 * 1024 * 1024) })
    )
    await expect(client.search({ q: 'huge' })).rejects.toMatchObject({
      status: 502,
      code: 'upstream_error',
      message: 'Spotify catalog search response exceeded size limit'
    })

    // 429 cooldown blocks subsequent requests until retryAfterUntil expires
    fetchMock.mockResolvedValueOnce(makeJsonResponse('', 429, { 'retry-after': '15' }))
    await expect(client.search({ q: 'rl-1' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Spotify rate limited catalog search',
      retryAfterMs: 15_000,
      upstreamStatus: 429
    })
    const callsAfter429 = fetchMock.mock.calls.length
    await expect(client.search({ q: 'rl-2' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited'
    })
    expect(fetchMock).toHaveBeenCalledTimes(callsAfter429)
    fakeNow += 16_000

    // Slow body read times out under the shared 10s SEARCH_TIMEOUT_MS timer -> 504 upstream_timeout
    vi.useFakeTimers()
    try {
      fetchMock.mockImplementationOnce(async (_url, init) => {
        const sig = init?.signal
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            sig?.addEventListener(
              'abort',
              () => {
                const err = new Error('timed out')
                err.name = 'AbortError'
                controller.error(err)
              },
              { once: true }
            )
          }
        })
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          body: stream
        } as unknown as Response
      })
      const slowPromise = client.search({ q: 'slow-body' })
      const slowAssertion = expect(slowPromise).rejects.toMatchObject({
        status: 504,
        code: 'upstream_timeout',
        message: 'Spotify catalog search timed out'
      })
      await vi.advanceTimersByTimeAsync(10_500)
      await slowAssertion
    } finally {
      vi.useRealTimers()
    }

    // Max concurrent distinct in-flight search cap (16) rejects 17th with 429 rate_limited
    const resolvers: Array<(res: Response) => void> = []
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve)
        })
    )
    const pending: Array<Promise<unknown>> = []
    for (let i = 0; i < 16; i++) {
      pending.push(client.search({ q: `fanout-${i}` }))
    }
    await expect(client.search({ q: 'fanout-overflow' })).rejects.toMatchObject({
      status: 429,
      code: 'rate_limited',
      message: 'Too many concurrent catalog searches'
    })
    for (const resolve of resolvers) {
      resolve(makeJsonResponse(makePathfinderResponse()))
    }
    await Promise.all(pending)
  })
})
