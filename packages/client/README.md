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

For single-card overlays, skip the `frame.transition` branch and render `frame.item` and `frame.progress`. By default `switchAt` is `0` (matches `state.current`). Pass `{ switchAt: 0.5 }` to keep the outgoing track on screen until halfway through a transition.

## Playback control, queue, and search

Playback control requires **Allow playback control** and search requires **Allow catalog search** under Preferences > **Local Server & Widget** > **Advanced**.

Every HTTP method works on `client` even without `client.connect()`, reusing `host`, `port`, `baseUrl`, `url`, and `fetch`. HTTP errors reject only the returned Promise and do not fire `client.onError`.

```ts
import { createSpotilocalClient } from '@spotilocal/client'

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

// Start playback (accepts Spotify URIs or open.spotify.com links)
await client.play('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT')
await client.play('spotify:track:4cOdK2wGLETKBW3PvgPWqT', {
  contextUri: 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
  positionMs: 15_000,
  deviceId: idleSpeaker?.id
})

// Jump directly to an upcoming item in state.queue without replacing context
const nextUid = client.getState()?.queue[2]?.uid
if (nextUid) await client.skipTo(nextUid)

// Search and queue edits
const hits = await client.search('Daft Punk', { limit: 5 })
const first = hits.items[0]
if (first) {
  await client.queue.add(first) // end of user queue
  await client.queue.add(first, { position: 'front' })
  await client.queue.add(first, { afterUid: 'q123' })
}
await client.queue.move('q456', { position: 'front' })
await client.queue.remove('q456')
await client.queue.clear()
```

### Standalone HTTP functions

For one-off scripts without a client instance, import the standalone HTTP helpers. Each accepts `{ baseUrl?, host?, port?, fetch?, signal? }` and throws `SpotilocalClientError` (`err.code`, `err.status`, `err.apiCode`, `err.retryAfterMs`, `err.upstreamStatus`):

```ts
import {
  fetchSpotilocalHealth,
  fetchSpotilocalState,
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
    await sendSpotilocalCommand({ command: 'queue_add', uri: results.items[0].uri })
  }
}

const uri = toSpotifyUri('https://open.spotify.com/intl-en/track/4cOdK2wGLETKBW3PvgPWqT?si=abc')
```

For the underlying HTTP and WebSocket protocol:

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

## The `frame` object

Returned by `client.onFrame`, `client.getFrame()`, and `getPlaybackFrame(state)`:

```ts
type SpotilocalPlaybackFrame = {
  now: number
  isPlaying: boolean
  isTransitionPreview: boolean
  item: SpotilocalCurrent | null // matches state.current when switchAt is 0
  positionMs: number // live ms for item (frozen when paused)
  durationMs: number // total ms for item (0 if unknown)
  playbackSpeed: number // 0 when paused
  progress: number // normalized 0..1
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
| `getPlaybackFrame(state, nowOrOpts?)` | Computes a `SpotilocalPlaybackFrame` (`now` ms or `{ switchAt?: 0..1, now?: number }`). |
| `getPositionMs(state, now?)`          | Extrapolates live playback position in ms (frozen when paused).                         |
| `getProgress(state, now?)`            | Normalized `[0, 1]` playback progress for `state.current`.                              |
| `evaluateCurve(points, progress)`     | Samples a Spotify Mix polyline at `[0, 1]` (`null` if missing).                         |

### Artwork, display, and Spotify links

| Function                          | Description                                                                                              |
| --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `getArtworkUrl(source, size?)`    | Best artwork URL (`'large'`, `'medium'`, `'small'`) for items, containers, visual assets, or image maps. |
| `getDisplaySubtitle(item)`        | Artists for tracks, show/publisher for episodes, audiobook/authors for chapters.                         |
| `parseSpotifyUri(uriOrItem)`      | Parses a Spotify URI into `{ type, id, user?, uri }`.                                                    |
| `toSpotifyUri(input)`             | Normalizes a Spotify URI, `open.spotify.com` link (including `/intl-xx/` and `/embed/`), or `{ uri }`.   |
| `getSpotifyUrl(uriOrItem, opts?)` | Converts a URI or item to an `https://open.spotify.com/...` URL.                                         |
| `getCollectionUrl(item, opts?)`   | Returns the `open.spotify.com` URL for an item's album, show, or audiobook.                              |

### Extended metadata lookups

| Function                                    | Description                                                                                |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `getTrackMeta(state, itemOrUri?)`           | Looks up `state.meta.tracks[uri]` (defaults to `state.current`).                           |
| `getAlbumMeta(state, albumOrTrackOrUri?)`   | Looks up `state.meta.albums[albumUri]` (defaults to `state.current`).                      |
| `getArtistMeta(state, artistOrTrackOrUri?)` | Looks up `state.meta.artists[artistUri]` (accepts track for `artists[0]`, artist, or URI). |
| `getContextMeta(state, contextOrUri?)`      | Looks up `state.meta.contexts[contextUri]` (defaults to `state.context`).                  |
| `getCanvasMeta(state, itemOrUri?)`          | Looks up full `SpotilocalCanvasMeta` (defaults to `state.current`).                        |
| `getCanvasUrl(state, itemOrUri?)`           | Resolves the Canvas `.mp4` URL, falling back to passive `track.canvas`.                    |

### Audio timelines and lyrics

| Function                                          | Description                                                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `sampleWaveformAt(waveform, positionMs)`          | Returns normalized `[0, 1]` `{ peak, low, mid, high, index }` (or `null`).                                                   |
| `getWaveformWindow(waveform, centerMs, windowMs)` | Zero-copy `Uint8Array.subarray` scrolling window in unnormalized `0..255`.                                                   |
| `downsampleWaveform(waveform, bins, mode?)`       | Downsamples client-side with `'max'` (default), `'mean'`, or `'rms'`.                                                        |
| `sampleVocalsAt(vocals, positionMs)`              | Normalized `[0, 1]` vocal activity (or `null`).                                                                              |
| `getBeatStateAt(beats, positionMs)`               | Current beat `{ index, timeMs, nextTimeMs, durationMs, progress, beatInBar, beatsPerBar, barIndex, isDownbeat }`.            |
| `createBeatTracker()`                             | Edge detector (`{ update(beats, positionMs), reset() }`) returning `{ beat, triggered, isDownbeatTriggered, skippedBeats }`. |
| `getLyricLineAt(lyrics, positionMs)`              | Active synced lyric `{ index, line, nextLine, progress }` (`null` for unsynced, capped, empty, or lead-in).                  |

### Wire decoding and patching

| Function                                    | Description                                                                              |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `decodeSpotilocalMeta(raw)`                 | Decodes wire Base64 timelines into TypedArrays without mutating inputs.                  |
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
| Search and HTTP    | `search(query, opts?)`, `sendCommand(cmd, opts?)`, `fetchHealth(opts?)`, `fetchState(opts?)`                                                                   |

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
