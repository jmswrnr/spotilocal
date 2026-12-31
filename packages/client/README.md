# @spotilocal/client

Zero-dependency TypeScript client and playback/metadata helpers for [Spotilocal](https://github.com/jmswrnr/spotilocal) (`schemaVersion: 3`).

## Install

```bash
npm install @spotilocal/client
```

Requires Node.js 18+ or any modern browser. On Node.js 18 or 20 without a global `WebSocket`, install `ws` and pass `createSpotilocalClient({ WebSocket })`.

## Quick start

```ts
import { createSpotilocalClient, getArtworkUrl, getDisplaySubtitle } from '@spotilocal/client'

const client = createSpotilocalClient()

client.onFrame((frame) => {
  if (!frame.isPlaying) return // emits once on pause with frozen progress

  if (frame.transition) {
    console.log(
      `${frame.transition.from.name} -> ${frame.transition.to.name}`,
      `${Math.round(frame.transition.progress * 100)}%`
    )
  } else if (frame.item) {
    console.log(
      frame.item.name,
      getDisplaySubtitle(frame.item),
      getArtworkUrl(frame.item, 'large'),
      `${Math.round(frame.progress * 100)}%`
    )
  }
})

client.onStatusChange((status) => {
  if (status !== 'connected') console.log('disconnected')
})

client.connect()
```

`client.onFrame((frame, state) => ...)` runs on `requestAnimationFrame` in browsers (pass `{ intervalMs: 250 }` in Node.js) and sleeps at 0% CPU when paused or disconnected.

For single-card overlays, skip the `frame.transition` branch and render `frame.item` and `frame.progress`. By default `switchAt` is `0` (matches `state.current`). Pass `{ switchAt: 'handoff' }` to switch at the computed musical handoff (`transition.handoffProgress`), or `{ switchAt: 0.5 }` for a fixed midpoint.

## Playback control, queue, search, and lookup

Playback control requires **Allow playback control**, catalog search requires **Allow catalog search**, and track lookup requires either **Allow catalog search** or **Allow fetching extra metadata** (with `meta` on lookup requiring **Allow fetching extra metadata**) under Preferences > **Local Server & Widget** > **Advanced**.

Every HTTP method works on `client` even without `client.connect()`, reusing `host`, `port`, `baseUrl`, `url`, and `fetch`. HTTP errors reject only the returned Promise and do not fire `client.onError`.

`client.play()`, `client.queue.add()`, and `client.lookup()` require canonical `spotify:...` URIs (or objects with a `.uri` field). Normalize `open.spotify.com` links explicitly with `toSpotifyUri()` first.

```ts
import {
  createSpotilocalClient,
  getArtistsMeta,
  getPlaybackCapabilities,
  parseSpotifyUri,
  toSpotifyUri
} from '@spotilocal/client'

const client = createSpotilocalClient({ port: 24872, queue: 20, devices: true })

// Transport controls
await client.togglePlay()
await client.pause()
await client.resume()
await client.skipNext()
await client.skipPrevious() // allowSeeking defaults to true (restarts if past ~3s)
await client.skipPrevious({ allowSeeking: false })
await client.seek(45_000)
await client.setVolume(0.65) // normalized 0..1
await client.setShuffle('smart') // boolean or 'off' | 'on' | 'smart'
await client.setRepeat('context') // 'off' | 'context' | 'track'

// Spotify Connect devices (requires { devices: true } and Allow playback control)
const idleSpeaker = client.getState()?.devices?.find((d) => !d.isActive && !d.isRestricted)
if (idleSpeaker) {
  await client.transfer(idleSpeaker.id) // keeps current play/pause state
  await client.transfer(idleSpeaker.id, { play: true }) // transfer and resume
  await client.setVolume(0.5, { deviceId: idleSpeaker.id }) // adjust without transferring
  await client.resume({ deviceId: idleSpeaker.id })
  await client.togglePlay({ deviceId: idleSpeaker.id })
}

// Start playback (convert open.spotify.com URLs explicitly with toSpotifyUri first)
const trackUri = toSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
if (trackUri) await client.play(trackUri)
await client.play('spotify:track:4cOdK2wGLETKBW3PvgPWqT', {
  contextUri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
  positionMs: 15_000,
  deviceId: idleSpeaker?.id
})

// Jump directly to an upcoming item in state.queue without replacing context
const nextUid = client.getState()?.queue[2]?.uid
if (nextUid) await client.skipTo(nextUid)

// Search, track lookup, and queue edits
const hits = await client.search('Daft Punk', { limit: 5 })
const first = hits.items[0]
if (first) {
  const { uid } = await client.queue.add(first) // waits up to 10s for Spotify's queue uid
  await client.queue.add(first, { position: 'front' })
  await client.queue.add(first, { afterUid: 'q123' })
  await client.queue.add(first, { waitForUid: false }) // fire-and-forget (returns void)
  if (uid) await client.queue.move(uid, { position: 'front' })
}
await client.queue.remove('q456')
await client.queue.clear()

// Song request check: normalize link -> require track URI -> inspect track/artists -> queue
const requestedUri = toSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
if (requestedUri && parseSpotifyUri(requestedUri)?.type === 'track') {
  const result = await client.lookup(requestedUri, { meta: ['catalog', 'artist'] })
  const caps = getPlaybackCapabilities(client.getState())
  const hasAiArtist = getArtistsMeta(result).some((a) => a.aiPersona != null)

  if (caps.queue.append && result.item.isPlayable && !result.item.isExplicit && !hasAiArtist) {
    const { uid } = await client.queue.add(result.item)
    console.log('Queued with uid:', uid)
  }
}
```

By default, `client.queue.add()` waits up to 10 seconds for Spotify Connect to publish the new item's queue `uid` and resolves to `{ uid: string | null }`. Pass `{ waitForUid: false }` to skip waiting and return `void` as soon as Spotify accepts the request. `uid` can be `null` if Spotify's rolling visible queue window is full (Spotify Desktop caps visible `next_tracks` at ~80 items, though items appended past that are still queued by Spotify) or if live state sync is temporarily interrupted.

Use `getPlaybackCapabilities(state)` to know in real time which commands are allowed on the active device (`control`, `seek`, `volume`, `shuffle.{toggle,smart}`, `repeat.{off,context,track}`, `queue.{append,insert,move,remove,clear}`). `queue.append` reflects default / `position: 'end'` `queue.add()` (`!disallowAddToQueue`), while `queue.insert`, `queue.move`, `queue.remove`, and `queue.clear` reflect positioned inserts and queue edits (`!disallowSetQueue`). Returns a frozen all-`false` constant when `state` is `null` or `state.device` is missing/restricted, and caches active combinations by bitmask for zero-allocation, reference-stable (`===`) reads inside `onFrame` or UI render loops.

### Standalone HTTP functions

For one-off scripts without a client instance, import the standalone HTTP helpers. Each accepts `{ baseUrl?, host?, port?, fetch?, signal? }` and throws `SpotilocalClientError` (`err.code`, `err.status`, `err.apiCode`, `err.retryAfterMs`, `err.upstreamStatus`):

```ts
import {
  canLookupSpotifyUri,
  fetchSpotilocalHealth,
  fetchSpotilocalState,
  lookupSpotilocal,
  searchSpotilocal,
  sendSpotilocalCommand,
  toSpotifyUri
} from '@spotilocal/client'

const health = await fetchSpotilocalHealth()
const state = await fetchSpotilocalState({
  curves: true,
  queue: 5,
  previous: 5,
  meta: ['colors', 'audio', 'album']
})

if (health.capabilities.search && health.capabilities.playbackControl) {
  const results = await searchSpotilocal('Daft Punk', { limit: 5 })
  if (results.items[0]) {
    const { uid } = await sendSpotilocalCommand({
      command: 'queue_add',
      uri: results.items[0].uri
    })
    console.log('Queued uid:', uid)
  }
}

const uri = toSpotifyUri('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
if (uri && canLookupSpotifyUri(uri) && health.capabilities.lookup) {
  const lookedUp = await lookupSpotilocal(uri, { meta: ['catalog', 'artist'] })
  console.log(lookedUp.item.name, lookedUp.item.isPlayable)
}
```

For the underlying HTTP and WebSocket protocol (including `health.serverTime` for measuring host clock skew from remote relays/devices and passing the host-aligned timestamp to `getPositionMs(state, now)` / `getPlaybackFrame(state, now)`):

- [Origins and rate limits](https://github.com/jmswrnr/spotilocal/blob/main/docs/api.md#security-origins-and-rate-limits): allowed local origins (`file://` pages are read-only) and debouncing continuous volume or seek drags.
- [Error responses](https://github.com/jmswrnr/spotilocal/blob/main/docs/api.md#error-responses): HTTP status codes and `SpotilocalApiErrorCode` values.

## Extended metadata (`meta`)

Pass `meta` to `createSpotilocalClient` or `fetchSpotilocalState` (`true`, an array of `'field'` / `'field:scope'` specs, or a field-to-scope map) to opt into `state.meta`. Active fields require **Allow fetching extra metadata** in Preferences.

```ts
import {
  createBeatTracker,
  createSpotilocalClient,
  getArtworkUrl,
  getArtistMeta,
  getContextMeta,
  getLyricLineAt,
  getTrackMeta,
  sampleVocalsAt,
  sampleWaveformAt
} from '@spotilocal/client'

const client = createSpotilocalClient({
  meta: [
    'colors',
    'audio',
    'waveform:next',
    'beats:next',
    'vocals:next',
    'lyrics',
    'artist',
    'context'
  ]
})
const beatTracker = createBeatTracker()

client.onFrame((frame, state) => {
  if (!frame.isPlaying || !frame.item) return

  const meta = getTrackMeta(state, frame.item)
  const artist = getArtistMeta(state, frame.item)
  const context = getContextMeta(state)

  console.log({
    accent: meta?.colors?.accent ?? '#1ed760',
    bpm: meta?.audio?.bpm ?? null,
    camelot: meta?.audio?.camelot ?? null,
    bannerUrl: getArtworkUrl(artist?.banner),
    isMixedPlaylist: context?.isMixed ?? false,
    sample: sampleWaveformAt(meta?.waveform, frame.positionMs), // { peak, low, mid, high, index } in 0..1
    vocal: sampleVocalsAt(meta?.vocals, frame.positionMs), // 0..1 or null
    lyric: getLyricLineAt(meta?.lyrics, frame.positionMs)?.line.words ?? null,
    downbeat: beatTracker.update(meta?.beats, frame.positionMs).isDownbeatTriggered
  })
})

client.connect()
```

Color fields inside `meta.tracks[uri].colors` (and artist/context/widescreen palettes) may be either 6-digit `#rrggbb` or 8-digit `#rrggbbaa` when Spotify supplies alpha `< 255`. Each `SpotilocalContrastSet` is layered: `background` is the base surface, while `backgroundTinted`, `text`, `textSubdued`, and `textAccent` are designed to composite over `background` (CSS and Canvas 2D handle `#rrggbbaa` natively; opaque-only targets like `THREE.Color` or LEDs should alpha-composite translucent tokens over `background` rather than stripping alpha). Prefer `colors.accent` for the vibrant album hue — `colors.highContrast.textAccent` and `colors.higherContrast.textAccent` frequently resolve to `#ffffff` on live tracks.

For the full field reference and waveform recipes:

- [Extended Metadata Reference](https://github.com/jmswrnr/spotilocal/blob/main/docs/metadata.md): all 14 fields, scopes, passive vs active behavior, sample payloads, and field descriptions.
- [Waveforms Guide](https://github.com/jmswrnr/spotilocal/blob/main/docs/waveforms.md): SVG scrubbers, 60fps Canvas scrolling waveforms, `waveformBins`, and `waveform.durationMs` during Mix transitions.

## Spotify Mix curves and effects

Most overlays only need `frame.transition.progress` (`0..1`). To read Spotify Mix DJ automation, pass `{ curves: true }` to `createSpotilocalClient` (or `?curves=true` on HTTP/WebSocket URLs). That populates two fields on `frame.transition`:

- `curves`: normalized `[0, 1]` `{ x, y }[]` polylines for `volume`, `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, and `noise`.
- `effects`: DSP automation for `echo`, `delay`, `reverb`, and `roll` (normalized parameters plus millisecond curves like `delayTimeMs`, `decayTimeMs`, and `roll.timeMs`).

Each channel carries independent `from` (outgoing) and `to` (incoming) polylines. Sample any polyline at progress `t` in `[0, 1]` with `evaluateCurve`:

```ts
import {
  createSpotilocalClient,
  evaluateCurve,
  type SpotilocalActiveTransitionFrame
} from '@spotilocal/client'

const client = createSpotilocalClient({ curves: true })

function readTransition(transition: SpotilocalActiveTransitionFrame) {
  const { progress, curves, effects } = transition

  const volFrom = evaluateCurve(curves?.volume?.from, progress) // null on plain crossfades
  const volTo = evaluateCurve(curves?.volume?.to, progress)
  const bassFrom = evaluateCurve(curves?.eqLow?.from, progress) // 0 = cut, 0.5 = neutral
  const reverbMix = evaluateCurve(effects?.reverb?.dryWet?.from, progress)
  const rollMs = evaluateCurve(effects?.roll?.timeMs?.from, progress)

  return { volFrom, volTo, bassFrom, reverbMix, rollMs }
}
```

In some Spotify Mix presets (like Blends), both `volume.from` and `volume.to` stay at `1` while `eqLow` and `filter` carry the audible blend. Mix Editor previews also emit live transitions with `isTransitionPreview: true`.

**Unity scales & step jumps:**

- `volume`: **`1.0`** is unity (full volume), `0` is silent.
- `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, and `noise`: **`0.5`** is flat 0 dB / neutral unity (`0` = full cut / low-pass sweep, `1` = boost / high-pass sweep).
- Real Spotify Mix curves often contain exact or near-vertical step jumps (for example `0 -> 1` at `x = 0.0001` or an abrupt DJ bass-swap near `x ≈ 0.498`). `evaluateCurve()` evaluates exact step discontinuities right-to-left; smooth output visually if driving continuous animations.

## The `frame` object

Returned by `client.onFrame`, `client.getFrame()`, and `getPlaybackFrame(state)`:

```ts
type SpotilocalPlaybackFrame = {
  now: number
  isPlaying: boolean
  isTransitionPreview: boolean
  item: SpotilocalCurrent | null // matches state.current when switchAt is 0
  positionMs: number // live ms for item (frozen when paused; may briefly exceed durationMs during upcoming -> active gaps)
  durationMs: number // total ms for item (0 if unknown)
  playbackSpeed: number // 0 when paused
  progress: number // normalized 0..1 (clamps to 1 if positionMs > durationMs)
  transition: {
    kind: 'mix' | 'crossfade'
    from: SpotilocalCurrentPlayable
    to: SpotilocalCurrentPlayable
    progress: number // linear 0..1 (elapsedMs / durationMs)
    elapsedMs: number
    durationMs: number
    handoffMs: number
    handoffProgress: number
    fromPositionMs: number
    fromDurationMs: number
    fromPlaybackSpeed: number
    fromProgress: number
    toPositionMs: number
    toDurationMs: number
    toPlaybackSpeed: number
    toProgress: number
    curves: SpotilocalTransitionCurves | null // populated with { curves: true }
    effects: SpotilocalTransitionEffects | null // populated with { curves: true }
  } | null
}
```

## Helpers

Exported from both `@spotilocal/client` and `@spotilocal/client/helpers`:

### Playback and transitions

| Function                              | Description                                                                             |
| ------------------------------------- | --------------------------------------------------------------------------------------- |
| `getPlaybackFrame(state, nowOrOpts?)` | Computes a `SpotilocalPlaybackFrame` (`now` ms or `{ switchAt?: number \| 'handoff', now?: number }`; `now` clamps to `>= state.lastUpdatedAt`). |
| `getPlaybackCapabilities(state)`      | Active-device command capabilities (`control`, `seek`, `volume`, `shuffle`, `repeat`, `queue`), cached for 60fps render loops. |
| `getPositionMs(state, now?)`          | Extrapolates live playback position in ms (frozen when paused; extrapolates past `startsAtMs` during `upcoming` gaps; `now` clamps to `>= state.lastUpdatedAt`). |
| `getProgress(state, now?)`            | Normalized `[0, 1]` playback progress for `state.current`.                              |
| `evaluateCurve(points, progress)`     | Samples a Spotify Mix polyline at `[0, 1]` (`null` if missing; step jumps evaluated right-to-left). |

### Artwork, display, and Spotify links

| Function                          | Description                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `getArtworkUrl(source, size?)`    | Best artwork URL (`'large'`, `'medium'`, `'small'`) for items, containers, visual assets, or image maps. |
| `getDisplaySubtitle(item)`        | Artists for tracks, show/publisher for episodes, audiobook/authors for chapters.                         |
| `toSpotifyUri(input)`             | Converts a Spotify URI, `open.spotify.com` link (including `/intl-xx/` and `/embed/`), or `{ uri }` into a canonical URI. |
| `parseSpotifyUri(uriOrItem)`      | Parses a canonical Spotify URI or `{ uri }` into `{ type, id, user?, uri }`.                                               |
| `canPlaySpotifyUri(uriOrItem)`    | Returns `true` if a canonical Spotify URI (or `{ uri }`) is supported by `client.play()`.                                  |
| `canQueueSpotifyUri(uriOrItem)`   | Returns `true` if a canonical Spotify URI (or `{ uri }`) is supported by `client.queue.add()` (track, episode, chapter).   |
| `canLookupSpotifyUri(uriOrItem)`  | Returns `true` if a canonical Spotify URI (or `{ uri }`) is supported by `client.lookup()` (`spotify:track:<id>`).         |
| `getSpotifyUrl(uriOrItem, opts?)` | Converts a canonical URI or item to an `https://open.spotify.com/...` URL.                                                 |
| `getCollectionUrl(item, opts?)`   | Returns the `open.spotify.com` URL for an item's album, show, or audiobook.                                                |

### Extended metadata lookups

All metadata lookup helpers also accept a lightweight `{ meta }` container whenever an explicit item or URI target is passed.

| Function                                           | Description                                                                                                          |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `getTrackMeta(stateOrLookup, itemOrUri?)`          | Looks up `meta.tracks[uri]` on `SpotilocalState` or `SpotilocalLookupResponse` (defaults to `current` / `item`).     |
| `getAlbumMeta(stateOrLookup, albumOrTrackOrUri?)`  | Looks up `meta.albums[albumUri]` on `SpotilocalState` or `SpotilocalLookupResponse` (defaults to `current` / `item`).|
| `getArtistMeta(stateOrLookup, artistOrTrackOrUri?)`| Looks up `meta.artists[artistUri]` on `SpotilocalState` or `SpotilocalLookupResponse` (defaults to primary artist).  |
| `getArtistsMeta(stateOrLookup, item?)`             | Returns all resolved non-null `SpotilocalArtistMeta` entries for a track/queue item (defaults to `current` / `item`).|
| `getContextMeta(state, contextOrUri?)`             | Looks up `state.meta.contexts[contextUri]` (defaults to `state.context`).                                            |
| `getCanvasMeta(stateOrLookup, itemOrUri?)`         | Looks up full `SpotilocalCanvasMeta` on `SpotilocalState` or `SpotilocalLookupResponse`.                             |
| `getCanvasUrl(stateOrLookup, itemOrUri?)`          | Resolves the Canvas `.mp4` URL, falling back to passive `track.canvas`.                                              |

### Audio timelines and lyrics

| Function                                          | Description                                                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `sampleWaveformAt(waveform, positionMs)`          | Returns normalized `[0, 1]` `{ peak, low, mid, high, index }` (or `null`).                                                   |
| `getWaveformWindow(waveform, centerMs, windowMs)` | Zero-copy `Uint8Array.subarray` scrolling window in unnormalized `0..255`.                                                   |
| `downsampleWaveform(waveform, bins, mode?)`       | Downsamples client-side with `'max'` (default), `'mean'`, or `'rms'`.                                                        |
| `sampleVocalsAt(vocals, positionMs)`              | Normalized `[0, 1]` vocal activity (or `null`).                                                                              |
| `getBeatStateAt(beats, positionMs)`               | Current beat `{ index, timeMs, nextTimeMs, durationMs, progress, beatInBar, beatsPerBar, barIndex, isDownbeat }` (`durationMs` is track-time; returns `null` before `timesMs[0]`). |
| `createBeatTracker()`                             | Edge detector (`{ update(beats, positionMs), reset() }`) returning `{ beat, triggered, isDownbeatTriggered, skippedBeats }`. |
| `getLyricLineAt(lyrics, positionMs)`              | Active synced lyric `{ index, line, nextLine, progress }` (`null` for unsynced, capped, empty, or lead-in).                  |

### Wire decoding and patching

| Function                                    | Description                                                                                                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `decodeSpotilocalMeta(raw)`                 | Decodes wire Base64 timelines into TypedArrays without mutating inputs (WeakMap-cached for untouched references). |
| `parseSpotilocalMessage(raw)`               | Validates a WebSocket payload and decodes any `meta` / `metaPatch` timelines.            |
| `applySpotilocalMessage(state, message)`    | Applies a parsed `'state'` or `'patch'` message onto `SpotilocalState` or `null`.        |
| `applySpotilocalPatch(state, patch)`        | Applies a `SpotilocalStatePatch` (including `metaPatch`) and keeps unchanged references. |
| `applySpotilocalMetaPatch(prevMeta, patch)` | Applies a `SpotilocalMetaPatch` (including `remove` deletions).                          |

## Other ways to read state

Subscribe to discrete state snapshots (replays immediately when connected; pass `{ replayStale: true }` to replay cached state while disconnected):

```ts
client.subscribe((state) => {
  console.log(state.isPlaying, state.current?.name, state.queue.length)
})
```

Read synchronously inside your own render loop (Canvas, Three.js, LED drivers):

```ts
function draw() {
  const frame = client.getFrame() // null before first snapshot or while disconnected
  if (frame) console.log(frame.item?.name, frame.progress)
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)
```

Or connect with `WebSocket` directly using `@spotilocal/client/helpers`:

```ts
import {
  applySpotilocalMessage,
  getArtworkUrl,
  getPlaybackFrame,
  parseSpotilocalMessage
} from '@spotilocal/client/helpers'
import type { SpotilocalState } from '@spotilocal/client/types'

let state: SpotilocalState | null = null
const ws = new WebSocket('ws://127.0.0.1:24872')

ws.addEventListener('message', (event) => {
  const parsed = parseSpotilocalMessage(event.data)
  if (parsed.ok) state = applySpotilocalMessage(state, parsed.message)
})

function draw() {
  const frame = getPlaybackFrame(state)
  if (frame?.item) {
    console.log(frame.item.name, getArtworkUrl(frame.item), frame.progress, frame.transition)
  }
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)
```

## Client options and methods

`createSpotilocalClient(options?)` connects to `ws://127.0.0.1:24872`, merges `patch` diffs, validates `schemaVersion`, and reconnects with jittered exponential backoff.

| Option                                 | Default                | Description                                                                  |
| -------------------------------------- | ---------------------- | ---------------------------------------------------------------------------- |
| `port`                                 | `24872`                | Spotilocal server port (`SPOTILOCAL_DEFAULT_PORT`).                          |
| `host`                                 | `'127.0.0.1'`          | Server hostname.                                                             |
| `url`                                  | `ws://<host>:<port>`   | Full WebSocket URL (overrides `host`/`port` and derives `baseUrl`).          |
| `baseUrl`                              | `http://<host>:<port>` | Base HTTP URL (overrides `host`/`port` and derives `url`).                   |
| `fetch`                                | `globalThis.fetch`     | Custom `fetch` for HTTP methods.                                             |
| `transitions`                          | `true`                 | Include Mix/Crossfade `transition` and `transitionIn` data.                  |
| `curves`                               | `false`                | Opt into Spotify Mix `curves` and `effects` polylines.                       |
| `queue`                                | `0`                    | Upcoming queue items: `false`/`0`, `true` (`5`), or `1..20`.                 |
| `previous`                             | `0`                    | Session-recent items: `false`/`0`, `true` (`5`), or `1..20`.                 |
| `devices`                              | `false`                | Opt into `state.devices` (requires **Allow playback control**).              |
| `meta`                                 | Omitted                | Opt into `state.meta` (`true`, array of field specs, or field-to-scope map). |
| `waveformBins`                         | Unbinned               | Server-side max-pooling bin count (`1..4096`) for `waveform` and `vocals`.   |
| `WebSocket`                            | `globalThis.WebSocket` | Custom WebSocket constructor (such as `ws` on Node 18/20).                   |
| `reconnect`                            | `true`                 | Reconnect automatically on close.                                            |
| `reconnectMinDelayMs`                  | `1000`                 | Initial reconnect delay in ms (jittered 50% to 100%).                        |
| `reconnectMaxDelayMs`                  | `15000`                | Maximum reconnect delay in ms.                                               |
| `connectTimeoutMs`                     | `10000`                | Handshake timeout in ms (`0` disables).                                      |
| `onState`, `onStatusChange`, `onError` | -                      | Initial event listeners.                                                     |

| Method group       | Methods                                                                                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lifecycle          | `connect()`, `disconnect()`, `getStatus()`, `onStatusChange(fn)`, `onError(fn)`                                                                                |
| State and frames   | `getState()`, `getFrame(nowOrOpts?)`, `subscribe(fn, opts?)`, `onFrame(fn, opts?)`                                                                             |
| Playback transport | `play(target, opts?)`, `resume(opts?)`, `pause(opts?)`, `togglePlay(opts?)`, `skipNext(opts?)`, `skipPrevious(opts?)`, `skipTo(uid, opts?)`, `seek(ms, opts?)` |
| Mixing and devices | `setVolume(0..1, opts?)`, `setShuffle(mode, opts?)`, `setRepeat(mode, opts?)`, `transfer(deviceId, opts?)`                                                     |
| Queue              | `queue.add(target, opts?)`, `queue.move(uid, opts)`, `queue.remove(uid, opts?)`, `queue.clear(opts?)`                                                          |
| Search, lookup, HTTP | `search(query, opts?)`, `lookup(target, opts?)`, `sendCommand(cmd, opts?)`, `fetchHealth(opts?)`, `fetchState(opts?)` |

### Subpath exports

| Import                       | Contents                                                                                  |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| `@spotilocal/client`         | WebSocket client, HTTP fetchers, helpers, types, and constants.                           |
| `@spotilocal/client/helpers` | Pure playback, metadata, URI, timeline, lyrics, and patch helpers (`sideEffects: false`). |
| `@spotilocal/client/types`   | TypeScript types and constants (`SPOTILOCAL_SCHEMA_VERSION`, `SPOTILOCAL_DEFAULT_PORT`).  |

## Examples

Runnable OBS overlays, React component, Node.js daemon, and Mix dual-deck script live in [`examples/`](https://github.com/jmswrnr/spotilocal/tree/main/examples).

> Spotilocal is an independent open-source project not affiliated with Spotify. It relies on Spotify Web Player internals that can change without notice, so optional data, playback control, and search are best-effort.

## License

MIT
