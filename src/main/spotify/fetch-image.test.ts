import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockSessionFetch = vi.fn()

vi.mock('electron', () => ({
  session: {
    fromPartition: vi.fn(() => ({
      fetch: mockSessionFetch
    }))
  }
}))

import { fetchImage } from './fetch-image'
import { isAllowedSpotifyImageUrl, spotifyImageToUrl } from './image-url'

const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
])
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01
])
const VALID_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00
])
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
])

const makeStreamResponse = (
  chunks: Uint8Array[],
  options: { status?: number; contentType?: string; contentLength?: string; location?: string } = {}
) => {
  const status = options.status ?? 200
  const headers = new Headers()
  if (options.contentType !== undefined) {
    headers.set('content-type', options.contentType)
  } else {
    headers.set('content-type', 'image/png')
  }
  if (options.contentLength) {
    headers.set('content-length', options.contentLength)
  }
  if (options.location) {
    headers.set('location', options.location)
  }
  let idx = 0
  const body = {
    getReader: () => ({
      read: async () => {
        if (idx >= chunks.length) {
          return { done: true, value: undefined }
        }
        return { done: false, value: chunks[idx++] }
      },
      cancel: vi.fn(async () => {}),
      releaseLock: vi.fn()
    })
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    body,
    arrayBuffer: async () => VALID_PNG.buffer
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('fetchImage security & bounds', () => {
  it('fetches valid Spotify CDN PNG with credentials: omit and redirect: manual', async () => {
    mockSessionFetch.mockResolvedValueOnce(makeStreamResponse([VALID_PNG]))
    const result = await fetchImage('https://i.scdn.co/image/valid123')
    expect(result).toEqual(VALID_PNG)
    expect(mockSessionFetch).toHaveBeenCalledWith(
      'https://i.scdn.co/image/valid123',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'manual'
      })
    )
  })

  it('rejects non-Spotify hosts, plaintext HTTP, and redirects to disallowed hosts', async () => {
    await expect(fetchImage('http://i.scdn.co/image/abc')).rejects.toThrow(/disallowed URL/i)
    await expect(fetchImage('https://127.0.0.1/internal')).rejects.toThrow(/disallowed URL/i)
    await expect(fetchImage('https://169.254.169.254/latest')).rejects.toThrow(/disallowed URL/i)
    expect(mockSessionFetch).not.toHaveBeenCalled()

    // Disallowed redirect target is rejected before following
    mockSessionFetch.mockResolvedValueOnce(
      makeStreamResponse([], { status: 302, location: 'http://127.0.0.1:24872/api/state' })
    )
    await expect(fetchImage('https://i.scdn.co/image/redirect')).rejects.toThrow(/disallowed URL/i)
    expect(mockSessionFetch).toHaveBeenCalledTimes(1)
  })

  it('follows redirect when target is still an allowed Spotify CDN host', async () => {
    mockSessionFetch
      .mockResolvedValueOnce(
        makeStreamResponse([], {
          status: 302,
          location: 'https://image-cdn-ak.spotifycdn.com/image/final'
        })
      )
      .mockResolvedValueOnce(makeStreamResponse([VALID_PNG]))

    const bytes = await fetchImage('https://i.scdn.co/image/hop')
    expect(bytes).toEqual(VALID_PNG)
    expect(mockSessionFetch).toHaveBeenCalledTimes(2)
  })

  it('rejects non-image content-type, invalid magic bytes, and chunked responses over 10 MB', async () => {
    mockSessionFetch.mockResolvedValueOnce(
      makeStreamResponse([VALID_PNG], { contentType: 'text/html' })
    )
    await expect(fetchImage('https://i.scdn.co/image/html')).rejects.toThrow(/non-image/i)

    mockSessionFetch.mockResolvedValueOnce(
      makeStreamResponse([new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0x3e, 0, 0, 0, 0, 0, 0])])
    )
    await expect(fetchImage('https://i.scdn.co/image/notpng')).rejects.toThrow(/magic bytes/i)

    // Chunked streaming response (no Content-Length) exceeding 10 MB aborts mid-stream
    const bigChunk = new Uint8Array(4 * 1024 * 1024)
    mockSessionFetch.mockResolvedValueOnce(makeStreamResponse([bigChunk, bigChunk, bigChunk]))
    await expect(fetchImage('https://i.scdn.co/image/huge')).rejects.toThrow(/byte limit/i)
  })

  it('allows all real Spotify album, podcast, audiobook, and playlist CDN hostnames and image formats', async () => {
    const cdnHosts = [
      'i.scdn.co',
      'mosaic.scdn.co',
      'image-cdn-ak.spotifycdn.com',
      'image-cdn-fa.spotifycdn.com',
      'lineup-images.scdn.co',
      'wrapped-images.spotifycdn.com',
      'seeded-session-images.scdn.co',
      'seed-mix-image.spotifycdn.com',
      't.scdn.co',
      'misc.scdn.co',
      'charts-images.scdn.co',
      'newjams-images.scdn.co',
      'daily-mix.scdn.co',
      'pickasso.spotifycdn.com',
      'thisis-images.spotifycdn.com',
      'blend-playlist-covers.spotifycdn.com'
    ]
    for (const host of cdnHosts) {
      expect(isAllowedSpotifyImageUrl(`https://${host}/image/ab67616d0000b2731234`)).toBe(true)
    }

    // Disallowed lookalikes & credentials/ports
    expect(isAllowedSpotifyImageUrl('https://i.scdn.co.evil.com/image/1')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://spotifycdn.com.evil.com/image/1')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://i.scdn.co:8443/image/1')).toBe(false)
    expect(isAllowedSpotifyImageUrl('https://user@i.scdn.co/image/1')).toBe(false)

    // spotify:image: URI conversion
    expect(spotifyImageToUrl('spotify:image:ab67616d0000b273_abc-123')).toBe(
      'https://i.scdn.co/image/ab67616d0000b273_abc-123'
    )
    expect(spotifyImageToUrl('spotify:image:../secret')).toBeNull()
    expect(spotifyImageToUrl('http://i.scdn.co/image/abc')).toBeNull()

    // JPEG, GIF, and WebP payloads are accepted
    mockSessionFetch
      .mockResolvedValueOnce(makeStreamResponse([VALID_JPEG], { contentType: 'image/jpeg' }))
      .mockResolvedValueOnce(makeStreamResponse([VALID_GIF], { contentType: 'image/gif' }))
      .mockResolvedValueOnce(makeStreamResponse([VALID_WEBP], { contentType: 'image/webp' }))

    expect(await fetchImage('https://image-cdn-ak.spotifycdn.com/image/cover.jpg')).toEqual(
      VALID_JPEG
    )
    expect(await fetchImage('https://mosaic.scdn.co/640/cover.gif')).toEqual(VALID_GIF)
    expect(await fetchImage('https://lineup-images.scdn.co/cover.webp')).toEqual(VALID_WEBP)
  })

  it('enforces redirect hop limit (max 2) and rejects redirects missing Location', async () => {
    mockSessionFetch
      .mockResolvedValueOnce(
        makeStreamResponse([], {
          status: 302,
          location: 'https://image-cdn-ak.spotifycdn.com/hop1'
        })
      )
      .mockResolvedValueOnce(
        makeStreamResponse([], {
          status: 302,
          location: 'https://image-cdn-fa.spotifycdn.com/hop2'
        })
      )
      .mockResolvedValueOnce(
        makeStreamResponse([], { status: 302, location: 'https://i.scdn.co/hop3-too-many' })
      )

    await expect(fetchImage('https://i.scdn.co/image/loop')).rejects.toThrow(/rejected redirect/i)
    expect(mockSessionFetch).toHaveBeenCalledTimes(3)

    mockSessionFetch.mockReset()
    mockSessionFetch.mockResolvedValueOnce(makeStreamResponse([], { status: 302 }))
    await expect(fetchImage('https://i.scdn.co/image/no-loc')).rejects.toThrow(/rejected redirect/i)
  })

  it('[S3-H2] aborts in-flight fetch and cancels stream reader when external AbortSignal aborts', async () => {
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(fetchImage('https://i.scdn.co/image/pre', preAborted.signal)).rejects.toThrow()
    expect(mockSessionFetch).not.toHaveBeenCalled()

    // Abort mid-stream while reader.read() is pending
    const cancelSpy = vi.fn(async () => {})
    const releaseLockSpy = vi.fn()
    let readCount = 0
    mockSessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: {
        getReader: () => ({
          read: () => {
            readCount += 1
            if (readCount === 1) {
              return Promise.resolve({ done: false, value: VALID_PNG })
            }
            return new Promise(() => {})
          },
          cancel: cancelSpy,
          releaseLock: releaseLockSpy
        })
      },
      arrayBuffer: async () => VALID_PNG.buffer
    })

    const ac = new AbortController()
    const promise = fetchImage('https://i.scdn.co/image/slow-stream', ac.signal)
    await vi.waitFor(() => {
      expect(readCount).toBe(2)
    })
    ac.abort()
    await expect(promise).rejects.toThrow()
    expect(cancelSpy).toHaveBeenCalled()
    expect(releaseLockSpy).toHaveBeenCalled()
  })

  it('[S3-M6] enforces MAX_IMAGE_BYTES via Symbol.asyncIterator before falling back to arrayBuffer()', async () => {
    const arrayBufferSpy = vi.fn(async () => {
      throw new Error('arrayBuffer() should not be called when body is AsyncIterable')
    })
    const returnSpy = vi.fn(async () => ({ done: true as const, value: undefined }))

    // Valid PNG delivered via AsyncIterable body without getReader
    mockSessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: {
        [Symbol.asyncIterator]: () => {
          let sent = false
          return {
            next: async () => {
              if (!sent) {
                sent = true
                return { done: false, value: VALID_PNG }
              }
              return { done: true, value: undefined }
            },
            return: returnSpy
          }
        }
      },
      arrayBuffer: arrayBufferSpy
    })

    const bytes = await fetchImage('https://i.scdn.co/image/async-iter-ok')
    expect(bytes).toEqual(VALID_PNG)
    expect(arrayBufferSpy).not.toHaveBeenCalled()

    // Oversized AsyncIterable body stops mid-stream and calls iterator.return()
    const bigChunk = new Uint8Array(4 * 1024 * 1024)
    mockSessionFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'image/png' }),
      body: {
        [Symbol.asyncIterator]: () => {
          let count = 0
          return {
            next: async () => {
              count += 1
              if (count <= 3) {
                return { done: false, value: bigChunk }
              }
              return { done: true, value: undefined }
            },
            return: returnSpy
          }
        }
      },
      arrayBuffer: arrayBufferSpy
    })

    await expect(fetchImage('https://i.scdn.co/image/async-iter-huge')).rejects.toThrow(
      /byte limit/i
    )
    expect(arrayBufferSpy).not.toHaveBeenCalled()
    expect(returnSpy).toHaveBeenCalled()
  })

  it('[S3-L2] rejects Spotify image URLs exceeding 2048 characters', async () => {
    const prefix = 'https://i.scdn.co/image/'
    const exactLimitUrl = prefix + 'a'.repeat(2048 - prefix.length)
    const overLimitUrl = prefix + 'a'.repeat(2049 - prefix.length)

    expect(exactLimitUrl.length).toBe(2048)
    expect(overLimitUrl.length).toBe(2049)
    expect(isAllowedSpotifyImageUrl(exactLimitUrl)).toBe(true)
    expect(isAllowedSpotifyImageUrl(overLimitUrl)).toBe(false)
    await expect(fetchImage(overLimitUrl)).rejects.toThrow(/disallowed URL/i)
    expect(mockSessionFetch).not.toHaveBeenCalled()
  })
})
