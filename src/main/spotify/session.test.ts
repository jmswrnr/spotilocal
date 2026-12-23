import { describe, expect, it, vi } from 'vitest'
import { sanitizeAuthErrorBodySnippet } from './api-error'
import { decodeClientTokenResponse, SpotifySessionStore } from './session'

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

const fieldVarint = (fieldNumber: number, val: number): Uint8Array =>
  new Uint8Array([...encodeVarint((fieldNumber << 3) | 0), ...encodeVarint(val)])

const fieldBytes = (fieldNumber: number, data: Uint8Array): Uint8Array =>
  new Uint8Array([...encodeVarint((fieldNumber << 3) | 2), ...encodeVarint(data.length), ...data])

const fieldString = (fieldNumber: number, value: string): Uint8Array =>
  fieldBytes(fieldNumber, new TextEncoder().encode(value))

const concatBytes = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

describe('decodeClientTokenResponse', () => {
  it('decodes JSON and protobuf /v1/clienttoken responses and rejects malformed/oversized inputs', () => {
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({
        response_type: 'RESPONSE_GRANTED_TOKEN',
        granted_token: {
          token: 'client-token-json-1234567890',
          expires_after_seconds: 1209600
        }
      })
    )
    expect(decodeClientTokenResponse('application/json', jsonBytes)).toEqual({
      token: 'client-token-json-1234567890',
      expiresAfterSeconds: 1209600
    })

    const protoBytes = concatBytes(
      fieldVarint(1, 1),
      fieldBytes(
        2,
        concatBytes(fieldString(1, 'client-token-proto-1234567890'), fieldVarint(2, 86400))
      )
    )
    expect(decodeClientTokenResponse('application/x-protobuf', protoBytes)).toEqual({
      token: 'client-token-proto-1234567890',
      expiresAfterSeconds: 86400
    })

    expect(decodeClientTokenResponse('application/json', new Uint8Array(0))).toBeNull()
    expect(decodeClientTokenResponse('application/json', new Uint8Array(70 * 1024))).toBeNull()
    expect(
      decodeClientTokenResponse(
        'application/json',
        new TextEncoder().encode('{"granted_token":{}}')
      )
    ).toBeNull()
  })
})

describe('SpotifySessionStore auth resilience', () => {
  it('tracks access token expiry with HTTP Date fallback, blocks rejected/superseded rollback, and omits expired/rejected client tokens in headers', () => {
    // Local clock is 5 minutes ahead of server clock; systemClockOffsetProvider is 0 (boot)
    let fakeNow = 1_766_304_300_000
    const serverNow = 1_766_304_000_000
    let systemOffset = 0
    const store = new SpotifySessionStore(
      () => systemOffset,
      () => fakeNow
    )

    // Capture /api/token with server expiry 120s from serverNow and HTTP Date = serverNow
    expect(
      store.setAccessToken('tok-api-1111111111', {
        source: 'api-token',
        expiresAtMs: serverNow + 120_000,
        serverDateMs: serverNow
      })
    ).toBe(true)

    // Without HTTP Date fallback, fakeNow (+5 min) would have looked expired!
    // With HTTP Date fallback, effective server time is serverNow -> usable!
    expect(store.isAccessTokenUsable()).toBe(true)

    // Advancing 95s puts remaining lifetime at 25s (< default 30s skew) -> not usable by default skew,
    // still usable with skewMs=0
    fakeNow += 95_000
    expect(store.isAccessTokenUsable()).toBe(false)
    expect(store.isAccessTokenUsable(0)).toBe(true)

    // Rotate to newer token tok-api-2; late webRequest header carrying superseded tok-api-1 is rejected
    expect(
      store.setAccessToken('tok-api-2222222222', {
        source: 'api-token',
        expiresAtMs: serverNow + 3_600_000,
        serverDateMs: serverNow + 95_000
      })
    ).toBe(true)
    expect(store.setAccessToken('tok-api-1111111111', { source: 'header' })).toBe(false)
    expect(store.getSnapshot().accessToken).toBe('tok-api-2222222222')

    // Marking tok-api-2 rejected clears it and blocks re-ingestion from stale headers
    expect(store.markAccessTokenRejected('tok-api-2222222222')).toBe(true)
    expect(store.getSnapshot().accessToken).toBeNull()
    expect(store.isAccessTokenUsable(0)).toBe(false)
    expect(store.setAccessToken('tok-api-2222222222', { source: 'header' })).toBe(false)

    // Client token expiry & rejection omit client-token from buildSpotifyHeaders
    store.setAccessToken('tok-api-3333333333', { source: 'api-token' })
    store.setClientToken('ctok-1111111111', {
      source: 'clienttoken',
      expiresAtMs: fakeNow + 120_000
    })
    expect(store.isClientTokenUsable()).toBe(true)
    expect(store.buildSpotifyHeaders()['client-token']).toBe('ctok-1111111111')

    // Advance within 60s skew -> isClientTokenUsable() false, still sent until actual expiry;
    // advance past 120s TTL -> omitted from headers
    fakeNow += 70_000
    expect(store.isClientTokenUsable()).toBe(false)
    expect(store.buildSpotifyHeaders()['client-token']).toBe('ctok-1111111111')
    fakeNow += 60_000
    expect(store.buildSpotifyHeaders()['client-token']).toBeUndefined()

    // Rejected client token is cleared and cannot be resurrected by stale headers
    store.setClientToken('ctok-2222222222', {
      source: 'clienttoken',
      expiresAtMs: fakeNow + 600_000
    })
    expect(store.markClientTokenRejected('ctok-2222222222')).toBe(true)
    expect(store.setClientToken('ctok-2222222222', { source: 'header' })).toBe(false)
    expect(store.buildSpotifyHeaders()['client-token']).toBeUndefined()

    // Explicit systemClockOffset takes precedence over HTTP Date fallback
    systemOffset = 300_000
    expect(store.isAccessTokenUsable()).toBe(true)
  })

  it('auto-expires refreshInFlight after 15s and coordinates waitForFreshCredentials across rotation, cold client-token grace, abort, and reset', async () => {
    vi.useFakeTimers()
    try {
      let fakeNow = 1_766_304_000_000
      const store = new SpotifySessionStore(
        () => 0,
        () => fakeNow
      )

      store.beginCredentialRefresh()
      expect(store.isRefreshingCredentials()).toBe(true)
      fakeNow += 15_001
      expect(store.isRefreshingCredentials()).toBe(false)

      // Backward clock jump > 15s also expires refreshInFlight instead of sticking past TTL
      store.beginCredentialRefresh()
      expect(store.isRefreshingCredentials()).toBe(true)
      fakeNow -= 15_001
      expect(store.isRefreshingCredentials()).toBe(false)
      fakeNow += 15_001

      // 1. waitForFreshCredentials resolves true as soon as fresh non-stale token arrives
      store.setAccessToken('tok-stale-0000000000', { source: 'api-token' })
      const waitRotate = store.waitForFreshCredentials({
        staleAccessToken: 'tok-stale-0000000000',
        timeoutMs: 4_000
      })
      setTimeout(() => {
        store.setAccessToken('tok-fresh-1111111111', { source: 'api-token' })
      }, 25)
      await vi.advanceTimersByTimeAsync(30)
      await expect(waitRotate).resolves.toBe(true)

      // 2. Cold-boot client-token grace wait resolves immediately when client-token lands
      const waitClientArrive = store.waitForFreshCredentials({
        waitForClientTokenMs: 2_500
      })
      setTimeout(() => {
        store.setClientToken('ctok-fresh-1111111111', { source: 'clienttoken' })
      }, 20)
      await vi.advanceTimersByTimeAsync(25)
      await expect(waitClientArrive).resolves.toBe(true)

      // 3. Cold-boot client-token grace wait resolves true when timer expires without client-token
      store.clearClientToken()
      const waitClientExpire = store.waitForFreshCredentials({
        waitForClientTokenMs: 100
      })
      await vi.advanceTimersByTimeAsync(110)
      await expect(waitClientExpire).resolves.toBe(true)

      // 4. AbortSignal rejects waitForFreshCredentials with AbortError
      const ac = new AbortController()
      const waitAborted = store.waitForFreshCredentials({
        staleAccessToken: 'tok-fresh-1111111111',
        timeoutMs: 4_000,
        signal: ac.signal
      })
      ac.abort()
      await expect(waitAborted).rejects.toMatchObject({ name: 'AbortError' })

      // 5. reset() resolves waiting callers with false immediately
      const waitReset = store.waitForFreshCredentials({
        staleAccessToken: 'tok-fresh-1111111111',
        timeoutMs: 4_000
      })
      store.reset()
      await expect(waitReset).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('wakes waitForFreshCredentials on endCredentialRefresh, guards clientOnlyGraceWait against access rejection, protects clock offset on expiry downgrade, and keeps refreshInFlight for expired new tokens', async () => {
    vi.useFakeTimers()
    try {
      const fakeNow = 1_766_304_300_000
      const serverNow = 1_766_304_000_000
      const store = new SpotifySessionStore(
        () => 0,
        () => fakeNow
      )

      // 1. Out-of-order older /api/token rejected by expiry-downgrade guard must NOT overwrite clock offset
      expect(
        store.setAccessToken('tok-newer-1111111111', {
          source: 'api-token',
          expiresAtMs: serverNow + 120_000,
          serverDateMs: serverNow
        })
      ).toBe(true)
      expect(store.isAccessTokenUsable()).toBe(true)
      // Stale response with earlier expiry and bogus Date header (+10 min) must be rejected without corrupting offset
      expect(
        store.setAccessToken('tok-older-2222222222', {
          source: 'api-token',
          expiresAtMs: serverNow + 60_000,
          serverDateMs: serverNow + 600_000
        })
      ).toBe(false)
      expect(store.isAccessTokenUsable()).toBe(true)

      // 2. Setting an already-expired new token must NOT clear refreshInFlight
      store.beginCredentialRefresh()
      expect(store.isRefreshingCredentials()).toBe(true)
      expect(
        store.setAccessToken('tok-expired-3333333333', {
          source: 'api-token',
          expiresAtMs: serverNow - 1_000,
          serverDateMs: serverNow
        })
      ).toBe(false)
      // Even a fresh-expiry-greater-than-null already-expired token must not clear refreshInFlight
      store.reset()
      store.beginCredentialRefresh()
      expect(
        store.setAccessToken('tok-expired-4444444444', {
          source: 'api-token',
          expiresAtMs: fakeNow - 5_000,
          serverDateMs: fakeNow
        })
      ).toBe(true)
      expect(store.isRefreshingCredentials()).toBe(true)

      // 3. endCredentialRefresh() wakes waitForFreshCredentials immediately with false (no 8s hang)
      const waitFailedRefresh = store.waitForFreshCredentials({
        timeoutMs: 8_000
      })
      store.endCredentialRefresh()
      await expect(waitFailedRefresh).resolves.toBe(false)

      // 4. Setting a valid access token alone clears refreshInFlight WITHOUT prematurely aborting requireClientToken waiters
      store.reset()
      store.beginCredentialRefresh()
      const waitBoth = store.waitForFreshCredentials({
        requireClientToken: true,
        timeoutMs: 4_000
      })
      store.setAccessToken('tok-valid-5555555555', {
        source: 'api-token',
        expiresAtMs: fakeNow + 3_600_000,
        serverDateMs: fakeNow
      })
      expect(store.isRefreshingCredentials()).toBe(false)
      // Client token arrives 25ms later -> waiter resolves true!
      setTimeout(() => {
        store.setClientToken('ctok-valid-5555555555', {
          source: 'clienttoken',
          expiresAtMs: fakeNow + 3_600_000
        })
      }, 25)
      await vi.advanceTimersByTimeAsync(30)
      await expect(waitBoth).resolves.toBe(true)

      // 5. clientOnlyGraceWait resolves false immediately if access token is rejected mid-grace-wait
      store.clearClientToken()
      const waitGraceRejected = store.waitForFreshCredentials({
        waitForClientTokenMs: 2_500
      })
      store.markAccessTokenRejected('tok-valid-5555555555')
      await expect(waitGraceRejected).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('redacts Bearer, JWT, and access_token/client_token/refresh_token query/form params in auth error snippets', () => {
    const raw =
      'Unauthorized: Bearer secret-bearer-val url=wss://dealer/?access_token=abc123XYZ&client_token=ctok_987&refresh_token=rtok.456 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureVal'
    const snippet = sanitizeAuthErrorBodySnippet(raw)
    expect(snippet).not.toContain('secret-bearer-val')
    expect(snippet).not.toContain('abc123XYZ')
    expect(snippet).not.toContain('ctok_987')
    expect(snippet).not.toContain('rtok.456')
    expect(snippet).not.toContain('signatureVal')
    expect(snippet).toContain('<redacted>')
  })
})
