import { EventEmitter } from 'node:events'
import type http from 'node:http'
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

vi.mock('../disk-storage', () => ({
  settingsDiskStore: { store: {} }
}))

vi.mock('../logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('node:fs', () => ({
  default: {
    readFileSync: vi.fn(() => {
      throw new Error('ENOENT')
    }),
    existsSync: vi.fn().mockReturnValue(false),
    promises: {
      mkdir: vi.fn().mockResolvedValue(undefined),
      writeFile: vi.fn().mockResolvedValue(undefined),
      rename: vi.fn().mockResolvedValue(undefined),
      unlink: vi.fn().mockResolvedValue(undefined)
    }
  }
}))

vi.mock('@electron-toolkit/utils', () => ({
  is: { dev: false }
}))

// Deterministic Mulberry32 PRNG so any failure is 100% reproducible by seed.
const createRng = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const invokeExpress = (
  app: ReturnType<typeof import('../web-widget').getWebWidgetApp>,
  reqPath: string
): Promise<{ status: number; body: string }> =>
  new Promise((resolve) => {
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: reqPath,
      headers: { host: '127.0.0.1:24872' },
      connection: {},
      socket: { remoteAddress: '127.0.0.1' }
    }) as unknown as http.IncomingMessage

    let statusCode = 200
    let body = ''
    let headersSent = false
    const resHeaders: Record<string, string | string[] | undefined> = {}
    const res = Object.assign(new EventEmitter(), {
      statusCode: 200,
      get headersSent() {
        return headersSent
      },
      setHeader(name: string, value: string | string[]) {
        resHeaders[name.toLowerCase()] = value
      },
      getHeader(name: string) {
        return resHeaders[name.toLowerCase()]
      },
      removeHeader(name: string) {
        delete resHeaders[name.toLowerCase()]
      },
      writeHead(code: number) {
        statusCode = code
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += chunk.toString()
        headersSent = true
        res.emit('finish')
        resolve({ status: res.statusCode || statusCode, body })
        return res
      }
    }) as unknown as http.ServerResponse

    ;(app as unknown as (r: http.IncomingMessage, s: http.ServerResponse) => void)(req, res)
  })

type ReleaseSpec = {
  songId: number
  uri: string
  albumUri: string
  albumName: string
  coverUrl: string
  accent: string
  bpm: number
}

const buildTrackUniverse = () => {
  const releasesByUri = new Map<string, ReleaseSpec>()
  const relinkPairs: Array<{ songId: number; reqUri: string; playUri: string }> = []
  const directUris: string[] = []

  // 4 relinked songs (Release A requested_uri -> Release B playingUri)
  for (let i = 0; i < 4; i++) {
    const reqUri = `spotify:track:00000000000000000000a${i}`
    const playUri = `spotify:track:00000000000000000000b${i}`
    const bpm = 100 + i * 10
    releasesByUri.set(reqUri, {
      songId: i,
      uri: reqUri,
      albumUri: `spotify:album:inv-alb-a${i}`,
      albumName: `Song ${i} Release A`,
      coverUrl: `https://i.scdn.co/image/inv-cover-a${i}`,
      accent: `#aa000${i}`,
      bpm
    })
    releasesByUri.set(playUri, {
      songId: i,
      uri: playUri,
      albumUri: `spotify:album:inv-alb-b${i}`,
      albumName: `Song ${i} Release B`,
      coverUrl: `https://i.scdn.co/image/inv-cover-b${i}`,
      accent: `#bb000${i}`,
      bpm
    })
    relinkPairs.push({ songId: i, reqUri, playUri })
  }

  // Multi-hop Release C for song 0 (`play0 -> playC`) with distinct canary BPM/tag so any
  // stale multi-hop bleed onto active `play0` (e.g. during bare pause) is immediately caught!
  const multiHopUri = 'spotify:track:00000000000000000000c0'
  releasesByUri.set(multiHopUri, {
    songId: 0,
    uri: multiHopUri,
    albumUri: 'spotify:album:inv-alb-c0',
    albumName: 'Song 0 Release C',
    coverUrl: 'https://i.scdn.co/image/inv-cover-c0',
    accent: '#cc0000',
    bpm: 199
  })

  // 2 direct non-relinked songs
  for (let i = 4; i < 6; i++) {
    const uri = `spotify:track:00000000000000000000d${i}`
    releasesByUri.set(uri, {
      songId: i,
      uri,
      albumUri: `spotify:album:inv-alb-d${i}`,
      albumName: `Direct Song ${i}`,
      coverUrl: `https://i.scdn.co/image/inv-cover-d${i}`,
      accent: `#dd000${i}`,
      bpm: 100 + i * 10
    })
    directUris.push(uri)
  }

  return {
    releasesByUri,
    allUris: Array.from(releasesByUri.keys()),
    relinkPairs,
    multiHopUri,
    directUris
  }
}

describe('Relinked track & metadata state-machine invariants (seeded randomized fuzz)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    mockNetFetch.mockReset()
    mockNetFetch.mockImplementation(async () => new Response(new Uint8Array(0), { status: 200 }))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  for (const seed of [101, 2026, 424242, 99991]) {
    it(`preserves all playback, relink, metadata isolation, timeout, and logout invariants under seed ${seed}`, async () => {
      const rng = createRng(seed)
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]

      await import('./index')
      const { applicationStore } = await import('../state')
      const {
        getLinkedTrackUris,
        handleSpotifyPlayerState,
        handleSpotifyTrackDataV1,
        handleSpotifyTrackDataV2,
        handleSpotifyCanvasData
      } = await import('./api-handlers')
      const { isSyntheticTrack } = await import('./image-url')
      const { resetPlaybackState } = await import('./resolver')
      const { getWebWidgetApp } = await import('../web-widget')
      const {
        extendedMetadataCache,
        extendedMetadataFetcher,
        EXT_AUDIO_ATTRIBUTES_V2,
        EXT_TRACK_V4,
        EXT_VISUAL_IDENTITY_TRAIT
      } = await import('./extended-metadata')

      const app = getWebWidgetApp()
      const universe = buildTrackUniverse()

      applicationStore.setState((s) => ({
        isLoggedIn: true,
        userSettings: {
          ...s.userSettings,
          enableWebWidget: true,
          enableHistory: true,
          allowExtraMetadata: false
        }
      }))
      extendedMetadataFetcher.setAccessToken('inv-test-token')

      let clockMs = 100_000
      let playSeq = 0
      let activePlay: {
        playbackId: string
        uri: string
        requestedUri?: string
        positionMs: number
        isPaused: boolean
        isBuffering: boolean
        withMetaTitle: boolean
      } | null = null

      // Track playbackIds that have already survived a 2s unhealthy timeout so we verify
      // no infinite 2s freeze loop ever recurs on subsequent seeks/updates.
      const timedOutPlaybackIds = new Set<string>()

      const buildRandomQueue = () => {
        const len = Math.floor(rng() * 4)
        const items: Array<{ uri: string }> = []
        for (let k = 0; k < len; k++) {
          items.push({ uri: pick(universe.allUris) })
        }
        return items
      }

      const emitActivePlayerState = (override?: Partial<NonNullable<typeof activePlay>>) => {
        if (!activePlay) return
        activePlay = { ...activePlay, ...override }
        clockMs += 50
        const spec = universe.releasesByUri.get(activePlay.uri)!
        const metadata: Record<string, string> = {}
        if (activePlay.requestedUri) {
          metadata.requested_uri = activePlay.requestedUri
        }
        if (activePlay.withMetaTitle) {
          metadata.title = `Song ${spec.songId}`
          metadata.artist_name = `Artist ${spec.songId}`
        }
        handleSpotifyPlayerState({
          timestamp: String(clockMs),
          is_playing: true,
          is_paused: activePlay.isPaused,
          is_buffering: activePlay.isBuffering,
          position_as_of_timestamp: String(activePlay.positionMs),
          duration: '200000',
          playback_id: activePlay.playbackId,
          track: {
            uri: activePlay.uri,
            metadata
          },
          next_tracks: buildRandomQueue()
        })
      }

      const STEPS = 140
      for (let step = 0; step < STEPS; step++) {
        const prevAppState = applicationStore.getState()
        const roll = rng()
        let action = ''

        if (!activePlay || roll < 0.24) {
          // 1. Start a new track (relinked, direct, direct-play-of-reqA, or multi-hop C)
          playSeq += 1
          const mode = rng()
          let uri: string
          let requestedUri: string | undefined
          if (mode < 0.5) {
            const pair = pick(universe.relinkPairs)
            uri = pair.playUri
            requestedUri = pair.reqUri
          } else if (mode < 0.72) {
            // Direct play of a release that may also have been a requested_uri earlier!
            const pair = pick(universe.relinkPairs)
            uri = pair.reqUri
          } else if (mode < 0.84) {
            // Multi-hop play0 -> playC
            uri = universe.multiHopUri
            requestedUri = universe.relinkPairs[0].playUri
          } else {
            uri = pick(universe.directUris)
          }
          const startRoll = rng()
          const isPaused = startRoll < 0.25
          const isBuffering = !isPaused && startRoll < 0.55
          action = `start(${uri}, req=${requestedUri ?? 'none'}, paused=${isPaused}, buf=${isBuffering})`
          activePlay = {
            playbackId: `pb-${seed}-${playSeq}`,
            uri,
            requestedUri,
            positionMs: 0,
            isPaused,
            isBuffering,
            withMetaTitle: rng() < 0.35
          }
          emitActivePlayerState()
        } else if (roll < 0.4) {
          // 2. Seek / heartbeat on current track
          action = 'seek'
          emitActivePlayerState({ positionMs: activePlay.positionMs + 1500 })
        } else if (roll < 0.52) {
          // 3. Toggle pause / play / buffering (checking Medium #9 unpause invariant directly!)
          const wasHealthyPausedSamePlay =
            prevAppState.isStateHealthy &&
            !prevAppState.isPlaying &&
            prevAppState.currentTrackUri === activePlay.uri &&
            prevAppState.current?.playbackId === activePlay.playbackId &&
            prevAppState.resolvedForTrackUri === activePlay.uri
          const nextRoll = rng()
          if (nextRoll < 0.45) {
            action = 'unpause'
            emitActivePlayerState({ isPaused: false, isBuffering: false })
            if (wasHealthyPausedSamePlay) {
              const afterUnpause = applicationStore.getState()
              expect(
                afterUnpause.isStateHealthy,
                `seed=${seed} step=${step} unpause must not freeze isStateHealthy`
              ).toBe(true)
              expect(
                afterUnpause.isPlaying,
                `seed=${seed} step=${step} unpause must flip isPlaying=true`
              ).toBe(true)
            }
          } else if (nextRoll < 0.8) {
            action = 'pause'
            emitActivePlayerState({ isPaused: true, isBuffering: false })
          } else {
            action = 'bare-pause'
            clockMs += 50
            handleSpotifyPlayerState({ timestamp: String(clockMs), is_paused: true })
          }
        } else if (roll < 0.68) {
          // 4. Deliver Pathfinder V2 or legacy V1 (sometimes with linked_from) metadata
          const targetUri = rng() < 0.65 && activePlay ? activePlay.uri : pick(universe.allUris)
          const spec = universe.releasesByUri.get(targetUri)!
          if (rng() < 0.25 && activePlay?.requestedUri && activePlay.uri === targetUri) {
            action = `v1-linked(${targetUri} <- ${activePlay.requestedUri})`
            handleSpotifyTrackDataV1([
              {
                uri: spec.uri,
                name: `Song ${spec.songId}`,
                linked_from: { uri: activePlay.requestedUri },
                album: {
                  uri: spec.albumUri,
                  name: spec.albumName,
                  images: [{ width: 640, height: 640, url: spec.coverUrl }]
                },
                artists: [
                  { uri: `spotify:artist:inv-ar-${spec.songId}`, name: `Artist ${spec.songId}` }
                ]
              }
            ])
          } else {
            action = `v2(${targetUri})`
            handleSpotifyTrackDataV2([
              {
                uri: spec.uri,
                name: `Song ${spec.songId}`,
                albumOfTrack: {
                  uri: spec.albumUri,
                  name: spec.albumName,
                  coverArt: {
                    sources: [{ width: 640, height: 640, url: spec.coverUrl }]
                  }
                },
                artists: {
                  items: [
                    {
                      uri: `spotify:artist:inv-ar-${spec.songId}`,
                      profile: { name: `Artist ${spec.songId}` }
                    }
                  ]
                }
              }
            ])
          }
        } else if (roll < 0.8) {
          // 5. Deliver passive 179 colors, passive Canvas (200 or 404), passive Lyrics (200 or 404), or active audio
          const targetUri = pick(universe.allUris)
          const spec = universe.releasesByUri.get(targetUri)!
          const isMultiHop = targetUri === universe.multiHopUri
          const canaryTag = isMultiHop ? 'multihop-c0' : `song-${spec.songId}`
          const kindRoll = rng()
          if (kindRoll < 0.25) {
            action = `passive179(${targetUri})`
            const colors = {
              accent: spec.accent,
              minContrast: null,
              highContrast: null,
              higherContrast: null
            }
            extendedMetadataCache.setLightKind(
              targetUri,
              EXT_VISUAL_IDENTITY_TRAIT,
              {
                square: null,
                widescreen: null,
                wideBanner: null,
                curatedColors: colors,
                colors,
                images: null
              },
              { etag: `c-${step}`, cacheTtlInSeconds: 600, source: 'passive' }
            )
          } else if (kindRoll < 0.5) {
            const is404 = rng() < 0.4
            action = `passiveCanvas(${targetUri}, 404=${is404})`
            if (is404) {
              handleSpotifyCanvasData({ uri: targetUri, canvas: null })
            } else {
              const url = `https://canvaz.scdn.co/upload/${canaryTag}/${targetUri.slice(-2)}.mp4`
              handleSpotifyCanvasData({
                uri: targetUri,
                canvas: {
                  fileId: `file-${canaryTag}-${targetUri.slice(-2)}`,
                  type: 'VIDEO_LOOPING',
                  uri: `spotify:canvas:${targetUri.slice(-4)}`,
                  url
                }
              })
            }
          } else if (kindRoll < 0.72) {
            const is404 = rng() < 0.4
            action = `passiveLyrics(${targetUri}, 404=${is404})`
            extendedMetadataCache.setPassiveLyrics(
              targetUri,
              is404
                ? null
                : {
                    syncType: 'line',
                    language: 'en',
                    isRtl: false,
                    provider: 'Musixmatch',
                    isCapped: false,
                    lines: [{ startTimeMs: 1000, words: `${canaryTag}-lyric` }]
                  }
            )
          } else if (kindRoll < 0.88) {
            action = `activeAudio(${targetUri})`
            extendedMetadataCache.setLightKind(
              targetUri,
              EXT_AUDIO_ATTRIBUTES_V2,
              {
                bpm: spec.bpm,
                key: 'C',
                mode: 'major',
                keyLabel: 'C Major',
                camelot: '8B',
                camelotColor: null
              },
              { etag: `a-${step}`, cacheTtlInSeconds: 600, source: 'active' }
            )
          } else {
            const is404 = rng() < 0.35
            action = `activeTrackV4(${targetUri}, 404=${is404})`
            extendedMetadataCache.setLightKind(
              targetUri,
              EXT_TRACK_V4,
              is404
                ? null
                : {
                    label: `Label ${canaryTag}`,
                    releaseDate: null,
                    discNumber: 1,
                    trackNumber: 1,
                    durationMs: 200_000,
                    popularity: 50,
                    isrc: `ISRC-${canaryTag}`,
                    languages: ['en'],
                    canonicalUri: targetUri
                  },
              { etag: `v4-${step}`, cacheTtlInSeconds: 600, source: 'active' }
            )
          }
        } else if (roll < 0.89) {
          // 6. Advance fake clock (testing 2s unhealthy fallback recovery & post-timeout stability)
          const wasUnhealthy = !prevAppState.isStateHealthy && Boolean(prevAppState.currentTrackUri)
          const advanceMs = rng() < 0.5 ? 2_100 : 250
          action = `tick(${advanceMs}ms)`
          await vi.advanceTimersByTimeAsync(advanceMs)
          if (wasUnhealthy && advanceMs >= 2_100) {
            const afterTick = applicationStore.getState()
            expect(
              afterTick.isStateHealthy,
              `seed=${seed} step=${step} unhealthy state must recover within 2.1s`
            ).toBe(true)
            if (activePlay) {
              timedOutPlaybackIds.add(activePlay.playbackId)
            }
          }
        } else if (roll < 0.94) {
          // 7. Toggle allowExtraMetadata
          const nextFlag = !prevAppState.userSettings.allowExtraMetadata
          action = `toggleExtraMeta(${nextFlag})`
          applicationStore.setState((s) => ({
            userSettings: { ...s.userSettings, allowExtraMetadata: nextFlag }
          }))
        } else if (roll < 0.97) {
          // 8. Simulate FIFO eviction of a random track from trackMap / imageUriUrlMap
          const evictUri = pick(universe.allUris)
          action = `evict(${evictUri})`
          applicationStore.setState((s) => {
            const nextTrackMap = { ...s.trackMap }
            delete nextTrackMap[evictUri]
            return { trackMap: nextTrackMap }
          })
        } else {
          // 9. Logout & re-login: verify EVERY history entry with direct OR linked real metadata in
          //    trackMapBefore is still retained (with its album/artist deps) after logout!
          action = 'logout-relogin'
          const historyBefore = applicationStore.getState().playbackHistory
          const trackMapBefore = applicationStore.getState().trackMap
          const resolvableBefore = historyBefore.filter((entry) => {
            const direct = trackMapBefore[entry.trackUri]
            if (direct) return true
            return getLinkedTrackUris(entry.trackUri).some((linkedUri) => {
              const candidate = trackMapBefore[linkedUri]
              return Boolean(candidate && !isSyntheticTrack(candidate))
            })
          })
          resetPlaybackState()
          const loggedOutState = applicationStore.getState()
          expect(loggedOutState.isLoggedIn).toBe(false)
          expect(loggedOutState.isStateHealthy).toBe(false)
          expect(loggedOutState.current).toBeNull()
          expect(loggedOutState.previous).toEqual([])
          for (const entry of resolvableBefore) {
            const retained = loggedOutState.trackMap[entry.trackUri]
            expect(
              retained,
              `seed=${seed} step=${step} logout orphaned ${entry.trackUri}`
            ).toBeDefined()
            expect(
              loggedOutState.albumMap[retained!.albumUri],
              `seed=${seed} step=${step} logout dropped albumMap for ${entry.trackUri}`
            ).toBeDefined()
          }
          applicationStore.setState({ isLoggedIn: true })
          extendedMetadataFetcher.setAccessToken('inv-test-token')
          activePlay = null
          timedOutPlaybackIds.clear()
        }

        // --- CHECK ALL INVARIANTS AFTER EVERY SINGLE STEP ---
        const state = applicationStore.getState()
        const ctx = `seed=${seed} step=${step} action=${action}`

        // Invariant 3: Once a playback_id timed out and recovered, seeks/heartbeats for the SAME
        // playback_id MUST NOT trigger another 2s unhealthy freeze loop!
        if (
          activePlay &&
          timedOutPlaybackIds.has(activePlay.playbackId) &&
          state.currentTrackUri === activePlay.uri &&
          state.currentPlaybackId === activePlay.playbackId &&
          (action === 'seek' || action === 'unpause' || action === 'pause')
        ) {
          expect(state.isStateHealthy, `${ctx} infinite post-timeout freeze loop!`).toBe(true)
        }

        // Invariant 5: No adjacent ghost duplicates in previous[] and bounded length
        expect(state.previous.length, `${ctx} previous[] length`).toBeLessThanOrEqual(20)
        for (let idx = 0; idx + 1 < state.previous.length; idx++) {
          const a = state.previous[idx]
          const b = state.previous[idx + 1]
          if (a.playbackId && b.playbackId) {
            expect(a.playbackId, `${ctx} ghost duplicate previous[${idx}]`).not.toBe(b.playbackId)
          }
        }

        // Invariant 6: Never flash `current = null` WHILE held (`!isStateHealthy`) if a track was displayed right before!
        if (
          prevAppState.current !== null &&
          state.isLoggedIn &&
          state.currentTrackUri &&
          !state.isStateHealthy
        ) {
          expect(state.current, `${ctx} current flashed null while held`).not.toBeNull()
        }

        // Query live HTTP /api/state with full meta to verify wire projection & isolation invariants!
        const res = await invokeExpress(
          app,
          '/api/state?queue=5&previous=5&meta=colors:all,audio:all,canvas:all,lyrics:all,catalog:all'
        )
        const wire = JSON.parse(res.body)

        // Invariant 6b: Exposed current.uri and current.album.uri belong to the SAME release when live artwork is present
        if (wire.current?.type === 'track' && wire.current.album?.images !== null) {
          const curSpec = universe.releasesByUri.get(wire.current.uri)
          if (curSpec) {
            expect(wire.current.album.uri, `${ctx} album/uri release mismatch`).toBe(
              curSpec.albumUri
            )
            expect(wire.current.album.images.large, `${ctx} cover/uri release mismatch`).toBe(
              curSpec.coverUrl
            )
          }
        }

        // Invariants 1 & 2: Zero cross-release 179 color mismatch, zero cross-song audio/canvas/lyrics/catalog
        // contamination, and zero stale multi-hop `c0` bleed onto active `b0` (including on bare pause)!
        const metaTracks: Record<
          string,
          {
            colors?: { accent?: string } | null
            audio?: { bpm?: number } | null
            canvas?: { url?: string } | null
            lyrics?: { lines?: Array<{ words?: string }> } | null
            catalog?: { isrc?: string | null; label?: string | null } | null
          }
        > = wire.meta?.tracks ?? {}

        for (const [metaUri, entry] of Object.entries(metaTracks)) {
          const spec = universe.releasesByUri.get(metaUri)
          if (!spec) continue
          const isActiveDirectPlay0 =
            metaUri === universe.relinkPairs[0].playUri &&
            wire.current?.uri === metaUri &&
            state.resolvedForTrackUri === metaUri
          const allowedTags =
            spec.songId === 0 && !isActiveDirectPlay0
              ? [`song-0`, 'multihop-c0']
              : [`song-${spec.songId}`]
          const allowedBpms =
            spec.songId === 0 && !isActiveDirectPlay0 ? [spec.bpm, 199] : [spec.bpm]

          if (entry.colors?.accent) {
            expect(entry.colors.accent, `${ctx} cross-release 179 color bleed on ${metaUri}`).toBe(
              spec.accent
            )
          }
          if (entry.audio?.bpm !== undefined) {
            expect(
              allowedBpms,
              `${ctx} cross-song or multi-hop audio contamination on ${metaUri} (got ${entry.audio.bpm})`
            ).toContain(entry.audio.bpm)
          }
          if (entry.canvas?.url) {
            expect(
              allowedTags.some((tag) => entry.canvas!.url!.includes(`/${tag}/`)),
              `${ctx} cross-song or multi-hop canvas contamination on ${metaUri} (got ${entry.canvas.url})`
            ).toBe(true)
          }
          if (entry.lyrics?.lines?.[0]?.words) {
            expect(
              allowedTags.map((tag) => `${tag}-lyric`),
              `${ctx} cross-song or multi-hop lyrics contamination on ${metaUri}`
            ).toContain(entry.lyrics.lines[0].words)
          }
          if (entry.catalog !== undefined && entry.catalog !== null) {
            expect(
              allowedTags.map((tag) => `ISRC-${tag}`),
              `${ctx} cross-song or multi-hop catalog contamination on ${metaUri}`
            ).toContain(entry.catalog.isrc)
          }
        }
      }

      extendedMetadataFetcher.resetSession({ wipeToken: true })
    })
  }

  it('[S2-M4][S2-H1] preserves transition non-bridging across timed-out unresolvable tracks and prototype/type safety under fuzzed payloads', async () => {
    const rng = createRng(77731)
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]

    await import('./index')
    const { applicationStore } = await import('../state')
    const { handleSpotifyPlayerState, handleSpotifyTrackDataV2 } = await import('./api-handlers')

    const trackUris = ['spotify:track:inv-t0', 'spotify:track:inv-t1', 'spotify:track:inv-t2']
    handleSpotifyTrackDataV2(
      trackUris.map((uri, idx) => ({
        uri,
        name: `Track ${idx}`,
        albumOfTrack: {
          uri: `spotify:album:inv-${idx}`,
          name: `Album ${idx}`,
          coverArt: {
            sources: [{ width: 300, height: 300, url: `https://i.scdn.co/image/t${idx}` }]
          }
        },
        artists: {
          items: [{ uri: `spotify:artist:inv-${idx}`, profile: { name: `Artist ${idx}` } }]
        }
      }))
    )

    const badMetaValues: unknown[] = [123, null, {}, ['x'], true, 'valid-string']
    let ts = 50_000
    let seq = 0

    for (let step = 0; step < 60; step++) {
      ts += 100
      seq += 1
      const roll = rng()
      if (roll < 0.35) {
        // Play a warm track near its Mix fade-out window
        const uri = pick(trackUris)
        handleSpotifyPlayerState({
          timestamp: String(ts),
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '172000',
          duration: '180000',
          playback_speed: 1,
          playback_id: `pb-warm-${seq}`,
          context_uri: rng() < 0.3 ? '__proto__' : 'spotify:playlist:inv-pl',
          track: {
            uri,
            metadata: {
              'audio.fade_out_start_time': '170000',
              'audio.fade_out_duration': '8000'
            }
          }
        })
      } else if (roll < 0.65) {
        // Switch to an unresolvable cold track and let the 2s unhealthy fallback expire
        const coldUri = `spotify:track:inv-cold-${seq}`
        handleSpotifyPlayerState({
          timestamp: String(ts),
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '0',
          duration: '180000',
          playback_speed: 1,
          playback_id: `pb-cold-${seq}`,
          track: { uri: coldUri }
        })
        await vi.advanceTimersByTimeAsync(2_100)
        ts += 2_100
        expect(applicationStore.getState().isStateHealthy).toBe(true)
        expect(applicationStore.getState().current).toBeNull()

        // Immediately follow with a warm track carrying Mix fade-in metadata:
        // must NEVER bridge a pre-gap track directly into this post-gap track!
        const nextUri = pick(trackUris)
        ts += 50
        handleSpotifyPlayerState({
          timestamp: String(ts),
          is_playing: true,
          is_paused: false,
          position_as_of_timestamp: '0',
          duration: '180000',
          playback_speed: 1,
          playback_id: `pb-post-cold-${seq}`,
          track: {
            uri: nextUri,
            metadata: {
              'audio.fade_overlap': '8000',
              'audio.fade_in_start_time': '0',
              'audio.fade_in_duration': '8000'
            }
          }
        })
        const afterPostCold = applicationStore.getState()
        expect(afterPostCold.current?.uri).toBe(nextUri)
        expect(afterPostCold.transition?.status).not.toBe('active')
      } else {
        // Fuzz unsanitized metadata / next_tracks / context_uri payloads
        const fuzzMeta = Object.assign(
          Object.create(null),
          JSON.parse('{"__proto__":{"fuzzPolluted":true},"constructor":"x","prototype":"y"}'),
          {
            title: pick(badMetaValues),
            artist_names: pick(badMetaValues),
            media_type: pick(badMetaValues),
            content_type: pick(badMetaValues)
          }
        )
        expect(() =>
          handleSpotifyPlayerState({
            timestamp: String(ts),
            is_playing: true,
            is_paused: false,
            position_as_of_timestamp: '0',
            duration: '180000',
            playback_id: `pb-fuzz-${seq}`,
            context_uri: pick(['__proto__', 'constructor', 'prototype', 'spotify:playlist:ok']),
            track: {
              uri: pick([...trackUris, 'spotify:episode:fuzz-ep', 'spotify:chapter:fuzz-ch']),
              metadata: fuzzMeta
            },
            next_tracks: [
              null,
              { uri: '__proto__' },
              { uri: 'spotify:track:fuzz-q', metadata: fuzzMeta }
            ]
          })
        ).not.toThrow()
        expect(({} as Record<string, unknown>).fuzzPolluted).toBeUndefined()
      }
    }
  })
})
