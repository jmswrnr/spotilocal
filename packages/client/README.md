# @spotilocal/client

Zero-dependency TypeScript client and playback/metadata helpers for [Spotilocal](https://github.com/jmswrnr/spotilocal) (`schemaVersion: 3`).

## Install

```bash
npm install @spotilocal/client
```

Requires Node.js 18+ or any modern browser.

## Quick start

```ts
import { createSpotilocalClient, getArtworkUrl, getDisplaySubtitle } from '@spotilocal/client'

const client = createSpotilocalClient()

client.onFrame((frame) => {
  if (!frame.isPlaying) return // or render a paused state — emits once on pause with frozen progress

  if (frame.transition) {
    renderTransition(
      frame.transition.from,
      frame.transition.to,
      frame.transition.progress // linear 0..1 — apply your own easing or sample frame.transition.curves
    )
  } else if (frame.item) {
    renderTrack(frame.item, frame.progress)
  }
})

client.onStatusChange((status) => {
  if (status !== 'connected') hideOverlay()
})

client.connect()

function renderTrack(item, progress) {
  console.log(
    item.name,
    getDisplaySubtitle(item),
    getArtworkUrl(item, 'large'),
    `${Math.round(progress * 100)}%`
  )
}

function renderTransition(from, to, progress) {
  console.log(`${from.name} -> ${to.name}`, `${Math.round(progress * 100)}%`)
}
```

- **How it works:** Spotilocal sends `SpotilocalState` snapshots and patches containing `positionMs` and `lastUpdatedAt`. `client.onFrame((frame, state) => ...)` is a thin `requestAnimationFrame` wrapper around `getPlaybackFrame(state)` (pass `{ intervalMs: 250 }` in Node.js) that sleeps at 0% CPU when paused or disconnected.
- **Single-card overlays:** Skip the `if (frame.transition)` branch and render `frame.item` + `frame.progress`. By default `switchAt` is `0` (matches `state.current` 1:1); pass `{ switchAt: 0.5 }` (any value in `0..1`) to hold Track A and its progress bar until halfway through a transition.

## Using Spotify Mix curves & effects

Most overlays only need `frame.transition.progress` (linear `0..1`, with your own easing).

If you want to mirror Spotify Mix's actual DJ automation, opt in with `createSpotilocalClient({ curves: true })` (or `?curves=true` on raw WebSocket / `/api/state`). This populates two fields on `frame.transition`:

- **`curves`** — normalized `[0, 1]` `{ x, y }[]` polylines (`volume`, `eqLow`, `eqMid`, `eqHigh`, `filter`, `filterResonance`, `noise`). Absent channels are omitted.
- **`effects`** — structured DSP effects (`echo`, `delay`, `reverb`, `roll`), combining normalized `[0, 1]` parameters (`dryWet`, `sendLevel`, `feedback`, `roomSize`, `brightness`, `damping`) and millisecond-valued curves (`delayTimeMs`, `decayTimeMs`, `roll.timeMs`). Absent effects are omitted.

Each channel has **independent `from` (outgoing Track A) and `to` (incoming Track B) curves** — like two separate decks on a DJ mixer, they are not inverses of each other (for example, both tracks can sit at volume `1` simultaneously while bass swaps independently).

Pass any curve and any progress `t` in `[0, 1]` (live `transition.progress`, a fixed point like `0.1`, or a loop to sample the whole curve) into `evaluateCurve`, or plot the raw `{ x, y }` points directly:

```ts
import { createSpotilocalClient, evaluateCurve } from '@spotilocal/client'

const client = createSpotilocalClient({ curves: true })

function renderTransition(transition) {
  const { progress, curves, effects } = transition

  // Pick only the channels you want. Returns null on plain crossfades / omitted channels.
  const volFrom = evaluateCurve(curves?.volume?.from, progress) // outgoing deck (Track A)
  const volTo = evaluateCurve(curves?.volume?.to, progress) // incoming deck (Track B)
  const bassFrom = evaluateCurve(curves?.eqLow?.from, progress) // 0..1 (0 = cut, 0.5 = neutral)
  const bassTo = evaluateCurve(curves?.eqLow?.to, progress)
  const reverbMix = evaluateCurve(effects?.reverb?.dryWet?.from, progress)
  const rollMs = evaluateCurve(effects?.roll?.timeMs?.from, progress) // beat-roll loop length in ms
}
```

> **Note:** In some Spotify Mix presets (like Blends), both `volume.from` and `volume.to` stay at `1` across the overlap while `eqLow` and `filter` carry the audible blend (`0` = cut, `0.5` = neutral in observed presets). Use `progress` (with your own easing) for guaranteed `0..1` crossfades, and layer raw curves/effects on top as desired. Spotify's Mix Editor preview mode also emits live Mix transitions with `isTransitionPreview: true` (without recording into listening history, `previous`, or built-in file exports), so you can iterate on overlays directly inside the Mix Editor.

## Extended metadata (`meta`) & audio timelines

Opt in to extended metadata (`state.meta`) via `createSpotilocalClient({ meta: ... })`, `fetchSpotilocalState({ meta: ... })`, or `?meta=...` on raw WebSocket / `/api/state` connections. When omitted, `state.meta` is not sent.

- **Passive by default:** `colors`, `widescreen`, `lyrics`, and basic `canvas` (`url` and `type`) are captured opportunistically from Spotify Web Player during normal playback with zero extra requests, even while **Allow fetching extra metadata** is off (`track.canvas` is also populated passively without `?meta=`). Partial visual fields (`images`, `colors`, `banner`) on `artist` and `context` can occasionally populate passively as well.
- **Active on demand:** Enable **Allow fetching extra metadata** in Spotilocal Preferences → **Local Server & Widget** to fetch `audio`, `stats`, `genres`, `catalog`, `waveform`, `beats`, `vocals`, `album`, full `artist`, and full `context`, enrich `canvas` with `poster` / `artist` / `uploadedBy`, and actively fetch `colors` / `widescreen` across scopes. `lyrics` is always passive-only. Active fetching sends additional on-demand requests through the user's Spotify session, so it stays off by default and is opt-in at the user's own risk; turning the toggle off clears actively fetched entries immediately while keeping passively captured data intact.

Check `health.capabilities` (`{ extraMetadata, passiveLyrics }`) before prompting the user:

```ts
import { fetchSpotilocalHealth } from '@spotilocal/client'

const health = await fetchSpotilocalHealth()
if (!health.capabilities.extraMetadata) {
  console.log('Enable "Allow fetching extra metadata" in Spotilocal Preferences')
}
```

### Metadata fields

Opted-in metadata is stored in four URI-keyed buckets on `state.meta`: `tracks` (11 track-level fields), `albums`, `artists`, and `contexts`. Use the lookup helpers below (all default to `state.current` or `state.context` when the second argument is omitted) so you don't have to index buckets by hand:

| Field        | Mode             | How to access                                                                                                 | What you get                                                                                                                                                                                                                                                                                                            |
| ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `colors`     | Passive + active | `getTrackMeta(state, itemOrUri?)?.colors`                                                                     | `SpotilocalColorSet` (tracks, episodes & chapters): `accent` (`#rrggbb` / `#rrggbbaa`) plus `minContrast`, `highContrast`, and `higherContrast` palettes (`background`, `backgroundTinted`, `text`, `textSubdued`, `textAccent`).                                                                                       |
| `widescreen` | Passive + active | `getTrackMeta(state, itemOrUri?)?.widescreen`                                                                 | `SpotilocalVisualAsset` (tracks, episodes & chapters): 16:9 `images` (`small`, `medium`, `large`) and `colors` (`SpotilocalColorSet` or `null`). Pass directly to `getArtworkUrl(meta?.widescreen)`.                                                                                                                    |
| `canvas`     | Passive + active | `getCanvasMeta(state, itemOrUri?)` / `getCanvasUrl(state, itemOrUri?)`                                        | `SpotilocalCanvasMeta` (tracks): looping `.mp4` `url`, `type` (`'video'`, `'video_looping'`, or `'video_looping_random'`), plus active-only `poster`, `artist` (`{ uri, name, avatar }`), and `uploadedBy`. `getCanvasUrl` falls back to `track.canvas`.                                                                |
| `audio`      | Active           | `getTrackMeta(state, itemOrUri?)?.audio`                                                                      | `SpotilocalTrackAudioMeta` (tracks): `bpm` (float), `key` (e.g. `'F#'`), `mode` (`'major'` / `'minor'`), `keyLabel` (e.g. `'F# Minor'`), `camelot` (e.g. `'11A'`), and `camelotColor` (hex).                                                                                                                            |
| `stats`      | Active           | `getTrackMeta(state, itemOrUri?)?.stats`                                                                      | `SpotilocalTrackStatsMeta` (tracks): `playCount` (total stream count).                                                                                                                                                                                                                                                  |
| `genres`     | Active           | `getTrackMeta(state, itemOrUri?)?.genres`                                                                     | `SpotilocalTrackGenre[]` (tracks, sorted by `weight` desc): `{ id, name, weight, uri }` (`uri` is an optional `spotify:concept:...` URI, or `null`).                                                                                                                                                                    |
| `catalog`    | Active           | `getTrackMeta(state, itemOrUri?)?.catalog`                                                                    | `SpotilocalTrackCatalogMeta` (tracks): `isrc`, `label`, `releaseDate`, `releaseDatePrecision` (`'year'` / `'month'` / `'day'`), `popularity` (`0..100`), `discNumber`, `trackNumber`, `durationMs`, `languages` (`string[]`), and `canonicalUri`.                                                                       |
| `waveform`   | Active           | `getTrackMeta(state, itemOrUri?)?.waveform` + `sampleWaveformAt` / `getWaveformWindow` / `downsampleWaveform` | `SpotilocalWaveform` (tracks): 3-band energy timeline with `peaks`, `lows`, `mids`, `highs` (`Uint8Array`, raw `0..255`), `sampleRate`, `sampleWindowSizeMs` (ms per sample), `sampleCount`, and `durationMs`. Downsampled by `waveformBins`.                                                                           |
| `beats`      | Active           | `getTrackMeta(state, itemOrUri?)?.beats` + `getBeatStateAt` / `createBeatTracker`                             | `SpotilocalBeats` (tracks): beat grid with `beatsPerBar`, `count`, `timesMs` (`Float32Array`), `beatInBar` (`Uint8Array`, 1-based; `1` = downbeat), and `barIndices` (`Uint16Array`, 0-based).                                                                                                                          |
| `vocals`     | Active           | `getTrackMeta(state, itemOrUri?)?.vocals` + `sampleVocalsAt`                                                  | `SpotilocalVocals` (tracks): vocal activity timeline with `activity` (`Uint8Array`, raw `0..100`), `peak` (`0..100`), `sampleRate`, `sampleWindowSizeMs` (ms per sample), `sampleCount`, and `durationMs`. Also downsampled by `waveformBins`.                                                                          |
| `lyrics`     | Passive only     | `getTrackMeta(state, itemOrUri?)?.lyrics` + `getLyricLineAt`                                                  | `SpotilocalLyrics` (tracks): `syncType` (`'line'` / `'unsynced'`), `language`, `isRtl`, `provider`, `isCapped` (`lines` is `[]` when capped), and `lines` (`{ startTimeMs, words }[]`). Never actively fetched.                                                                                                         |
| `album`      | Active           | `getAlbumMeta(state, albumOrTrackOrUri?)` (`state.meta.albums[albumUri]`)                                     | `SpotilocalAlbumMeta` (tracks): `releaseType`, `releaseDate`, `releaseDatePrecision` (`'year'` / `'month'` / `'day'`), `label`, `upc`, `copyrights` (`string[]`), `trackCount`, and `totalDurationMs`.                                                                                                                  |
| `artist`     | Active           | `getArtistMeta(state, artistOrTrackOrUri?)` (`state.meta.artists[artistUri]`)                                 | `SpotilocalArtistMeta` (all track artists): `name`, `description`, `images`, `banner` (`SpotilocalVisualAsset`), `colors`, `followers`, `monthlyListeners`, `isVerified`, and `aiPersona` (`'confirmed'` / `'likely'` / `null`).                                                                                        |
| `context`    | Active           | `getContextMeta(state, contextOrUri?)` (`state.meta.contexts[contextUri]`)                                    | `SpotilocalContextMeta` (active `state.context`): `type`, `name`, `description`, `owner` (`{ name, uri }`), `contributors` (`{ name, uri }[]`), `images`, `banner` (`SpotilocalVisualAsset`), `colors`, `followers`, `trackCount`, `format`, and `isMixed` (`boolean` or `null` on playlists, always `null` otherwise). |

> **Tip:** `getArtistMeta(state, track)` returns the primary artist (`track.artists[0]`). All artists on scoped tracks are fetched in `state.meta.artists` — pass `track.artists[i]` or an artist URI to look up featured artists. `getArtworkUrl(...)` also works directly on `widescreen`, `artistMeta`, `artistMeta?.banner`, `contextMeta`, and `contextMeta?.banner`.

### Opt-in syntax & scopes

Pass `meta` as a boolean, an array of `'field'` / `'field:scope'` specs, or a field-to-scope object map:

```ts
// All 14 fields for the current item (equivalent to raw `?meta=all`)
createSpotilocalClient({ meta: true })

// Array of field specs (default scope is `'current'`; full-res timelines for live sampling)
createSpotilocalClient({
  meta: ['colors', 'audio', 'waveform:next', 'beats:next', 'lyrics', 'artist']
})

// Object map (`true` = `'current'`, `false` = omit) with server-binned waveforms for a queue/scrubber UI
createSpotilocalClient({
  queue: 5,
  meta: { colors: 'queue', album: 'queue', waveform: 'queue', lyrics: true },
  waveformBins: 240
})
```

Raw WebSocket / `/api/state` URLs use the same comma-separated syntax (e.g. `?queue=5&meta=colors:queue,waveform:next,lyrics&waveformBins=240`, or `?meta=all:next` for all fields at `'next'` scope).

| Scope       | Items included                                                                                 | Notes                                                                                    |
| ----------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `'current'` | `state.current` + both decks (`transition.from` and `transition.to`) during active transitions | Default when no scope is specified (and used by `meta: true`).                           |
| `'next'`    | `'current'` + the next upcoming item (`queue[0]` or upcoming `transition.to`)                  | Pre-warms the next track even when `queue` is `0`, so metadata is ready on track change. |
| `'queue'`   | `'next'` + visible items in `state.queue`                                                      | Pair with `queue: N` (`1..20`) to include queued items beyond `queue[0]`.                |
| `'all'`     | `'queue'` + visible items in `state.previous`                                                  | Pair with `previous: N` (`1..20`) to include session recents.                            |

- **`context` & item support:** `context` always targets the active `state.context` regardless of scope suffix, supporting playlists (including legacy `spotify:user:...:playlist:...` URIs), albums, artists, shows, audiobooks, stations, genres (`spotify:genre:...`), and playlist-backed DJ. Personal/virtual contexts (`liked_songs`, `your_episodes`, `local_files`, `search`, `collection`), single-item contexts (`track`, `episode`), `unknown`, and non-standard `spotify:section:...` / `spotify:dj:...` URIs resolve to `null` when active fetching is on (or are omitted when off). `colors` and `widescreen` also work on podcast episodes and audiobook chapters; all other track fields, `album`, and `artist` are track-only. Local files (`isLocal: true`) and ads are always skipped.
- **Timeline sizing (`waveformBins`) & caps:** Pass `waveformBins` (`1..4096`) to max-pool both `waveform` and `vocals` on the server — ideal for compact full-track scrubber bars (e.g. `120`–`400` bins) or multi-track queues. Omit `waveformBins` if you want high-resolution real-time sampling (`sampleWaveformAt`, `sampleVocalsAt`) or scrolling waveforms (`getWaveformWindow`) — you can still derive an overview bar client-side with `downsampleWaveform(waveform, 240)`. Without `waveformBins`, full-resolution `waveform` and `vocals` are capped to the top 5 prioritized tracks (`current`, active transition decks, `next`, then `queue` / `previous`). On `/api/state` and `?patches=false` WebSockets, timeline scopes (`waveform`, `beats`, `vocals`) `'queue'` and `'all'` are capped to `'next'`.
- **Async arrival (`undefined` vs `null`) & reference stability:** Playback state emits immediately; newly fetched metadata streams in over WebSocket via lossless `metaPatch` updates while preserving `===` references for untouched buckets and fields (keeping memoized views and `createBeatTracker()` stable across playback patches). Inside `state.meta`, an omitted (`undefined`) field means not yet cached (or active fetching is off), while `null` means confirmed unavailable. `getTrackMeta(state)?.audio` preserves `undefined` vs `null` directly (even before any field on that track arrives, since `null?.audio` is `undefined`); `getCanvasMeta`, `getAlbumMeta`, `getArtistMeta`, and `getContextMeta` return `null` in both cases (check `state.meta?.albums[uri]`, etc. directly if you need to distinguish pending vs unavailable). Cold `fetchSpotilocalState({ meta: ... })` calls wait briefly (up to `1.5s`) when active fetching is enabled so one-shot callers receive fresh data.
- **Auto-decoded TypedArrays:** Over raw JSON, `waveform`, `beats`, and `vocals` arrays are Base64-encoded (little-endian for `Float32Array` / `Uint16Array`). `createSpotilocalClient`, `parseSpotilocalMessage`, and `fetchSpotilocalState` decode them automatically into native TypedArray views; call `parseSpotilocalMessage` for custom WebSockets or `decodeSpotilocalMeta` if you parse `/api/state` manually.

### Example: timelines, beats, lyrics & rich metadata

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

// Omit `waveformBins` for full-resolution live sampling (~50–70 Hz);
// call `downsampleWaveform(meta.waveform, 120)` client-side if you also want a scrubber bar.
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

  const sample = sampleWaveformAt(meta?.waveform, frame.positionMs) // { peak, low, mid, high, index } in 0..1
  const vocal = sampleVocalsAt(meta?.vocals, frame.positionMs) // 0..1 or null
  const beatTick = beatTracker.update(meta?.beats, frame.positionMs) // { beat, triggered, isDownbeatTriggered, skippedBeats }
  const lyric = getLyricLineAt(meta?.lyrics, frame.positionMs) // { index, line, nextLine, progress } or null

  renderOverlay({
    accent: meta?.colors?.accent ?? '#1ed760',
    bpm: meta?.audio?.bpm ?? null,
    camelot: meta?.audio?.camelot ?? null,
    bannerUrl: getArtworkUrl(artist?.banner),
    isMixedPlaylist: context?.isMixed ?? false,
    sample,
    vocal,
    lyric: lyric?.line.words ?? null
  })

  if (beatTick.isDownbeatTriggered) {
    pulseDownbeat()
  }
})

client.connect()
```

## The `frame` object

Returned by `client.onFrame`, `client.getFrame()`, and `getPlaybackFrame(state)`:

```ts
type SpotilocalPlaybackFrame = {
  now: number
  isPlaying: boolean
  isTransitionPreview: boolean
  item: SpotilocalCurrent | null // matches state.current by default (switchAt: 0)
  positionMs: number // live ms for `item` (frozen when paused)
  durationMs: number // total ms for `item` (0 if unknown)
  playbackSpeed: number // active deck speed (0 when paused)
  progress: number // normalized 0..1 for `item`
  transition: {
    // non-null only while a transition is active
    kind: 'mix' | 'crossfade'
    from: SpotilocalCurrentPlayable
    to: SpotilocalCurrentPlayable
    progress: number // linear 0..1 (`elapsedMs / durationMs`)
    elapsedMs: number
    durationMs: number
    handoffMs: number // estimated musical handoff point in ms
    handoffProgress: number // estimated handoff point in 0..1
    fromPositionMs: number
    fromDurationMs: number
    fromPlaybackSpeed: number
    fromProgress: number
    toPositionMs: number
    toDurationMs: number
    toPlaybackSpeed: number
    toProgress: number
    curves: SpotilocalTransitionCurves | null // populated when `{ curves: true }`
    effects: SpotilocalTransitionEffects | null // populated when `{ curves: true }`
  } | null
}
```

## Helpers

Exported from both `@spotilocal/client` and `@spotilocal/client/helpers`:

### Playback & transitions

| Function                              | Description                                                                                                        |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `getPlaybackFrame(state, nowOrOpts?)` | Computes a `SpotilocalPlaybackFrame` from any `SpotilocalState` (`now` ms or `{ switchAt?: 0..1, now?: number }`). |
| `getPositionMs(state, now?)`          | Extrapolates live playback position in ms for `state.current` (frozen when paused).                                |
| `getProgress(state, now?)`            | Normalized `[0, 1]` playback progress for `state.current`.                                                         |
| `evaluateCurve(points, progress)`     | Samples any Spotify Mix polyline (`curves` or `effects`) at `[0, 1]` progress (`null` if missing).                 |

### Artwork, display & Spotify links

| Function                          | Description                                                                                                                                                                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getArtworkUrl(source, size?)`    | Best cover art URL (`'large'` default, `'medium'`, `'small'`) for items, containers, `SpotilocalVisualAsset`, `SpotilocalArtistMeta`, `SpotilocalContextMeta`, or `SpotilocalImages`.                                                                           |
| `getDisplaySubtitle(item)`        | Artists for tracks, show name/publisher for episodes, audiobook/authors for chapters.                                                                                                                                                                           |
| `parseSpotifyUri(uriOrItem)`      | Parses a Spotify URI (including legacy user playlists & personal collections) into `{ type, id, user?, uri }`.                                                                                                                                                  |
| `getSpotifyUrl(uriOrItem, opts?)` | Converts a Spotify URI/item to an `https://open.spotify.com/...` URL (maps `chapter` → `/episode/`, `audiobook` → `/show/`, supports `spotify:genre:...`, and when `!opts.shareableOnly` supports `liked_songs`, `your_episodes`, `local_files`, and `search`). |
| `getCollectionUrl(item, opts?)`   | Returns the `open.spotify.com` URL for an item's parent album, show, or audiobook.                                                                                                                                                                              |

### Extended metadata lookups

| Function                                    | Description                                                                                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `getTrackMeta(state, itemOrUri?)`           | Looks up `SpotilocalTrackMeta` in `state.meta.tracks` (defaults to `state.current`).                                                                          |
| `getAlbumMeta(state, albumOrTrackOrUri?)`   | Looks up `SpotilocalAlbumMeta` in `state.meta.albums` (accepts track, album, or album URI; defaults to `state.current`).                                      |
| `getArtistMeta(state, artistOrTrackOrUri?)` | Looks up `SpotilocalArtistMeta` in `state.meta.artists` (accepts track → primary artist `artists[0]`, artist, or URI; defaults to `state.current`).           |
| `getContextMeta(state, contextOrUri?)`      | Looks up `SpotilocalContextMeta` in `state.meta.contexts` (defaults to `state.context`; normalizes legacy user playlist URIs).                                |
| `getCanvasMeta(state, itemOrUri?)`          | Looks up full `SpotilocalCanvasMeta` (`url`, `poster`, `type`, `artist`, `uploadedBy`; defaults to `state.current`).                                          |
| `getCanvasUrl(state, itemOrUri?)`           | Resolves the Canvas `.mp4` URL (defaults to `state.current`), preferring `state.meta` and falling back to passive `track.canvas` even without `?meta=canvas`. |

### Audio timelines & lyrics

| Function                                          | Description                                                                                                                                                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sampleWaveformAt(waveform, positionMs)`          | Samples normalized `[0, 1]` `{ peak, low, mid, high, index }` from a `SpotilocalWaveform` (or `null` if missing).                                                                                                                         |
| `getWaveformWindow(waveform, centerMs, windowMs)` | Extracts a zero-copy scrolling window centered on `centerMs` spanning `windowMs`: `{ windowStartMs, windowEndMs, startIndex, endIndex, sampleCount, startTimeMs, sampleWindowSizeMs, peaks, lows, mids, highs }` (`Uint8Array.subarray`). |
| `downsampleWaveform(waveform, bins)`              | Max-pools a `SpotilocalWaveform` client-side down to `bins` bins (`sampleWindowSizeMs = durationMs / bins`; returns `waveform` unchanged when `bins >= sampleCount`).                                                                     |
| `sampleVocalsAt(vocals, positionMs)`              | Samples normalized `[0, 1]` vocal activity from a `SpotilocalVocals` timeline (or `null` if missing).                                                                                                                                     |
| `getBeatStateAt(beats, positionMs)`               | Returns current beat `{ index, timeMs, nextTimeMs, durationMs, progress, beatInBar, beatsPerBar, barIndex, isDownbeat }` (`null` during lead-in).                                                                                         |
| `createBeatTracker()`                             | Stateful edge detector (`{ update(beats, positionMs), reset() }`) returning `{ beat, triggered, isDownbeatTriggered, skippedBeats }` (catches downbeats across dropped frames and auto-resets on track change via `beats` identity).      |
| `getLyricLineAt(lyrics, positionMs)`              | Looks up active synced lyric `{ index, line, nextLine, progress }` (`null` for unsynced, capped, empty, or lead-in).                                                                                                                      |

### Wire decoding & patching

| Function                                    | Description                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `decodeSpotilocalMeta(raw)`                 | Decodes wire `meta` Base64 timelines into TypedArrays without mutating input objects.                                                |
| `parseSpotilocalMessage(raw)`               | Validates a raw WebSocket payload and auto-decodes any `meta` / `metaPatch` timelines.                                               |
| `applySpotilocalMessage(state, message)`    | Applies a parsed `'state'` or `'patch'` `SpotilocalServerMessage` onto `SpotilocalState` or `null`.                                  |
| `applySpotilocalPatch(state, patch)`        | Applies a top-level `SpotilocalStatePatch` (including lossless `metaPatch`) onto `SpotilocalState`, preserving unchanged references. |
| `applySpotilocalMetaPatch(prevMeta, patch)` | Applies a `SpotilocalMetaPatch` (including `remove` deletions) onto `SpotilocalMeta`.                                                |

## Other ways to read state

### Discrete state updates

```ts
client.subscribe((state) => {
  console.log(state.isPlaying, state.current?.name, state.queue.length)
})
```

Replays immediately when connected with a live snapshot (pass `{ replayStale: true }` to also replay cached state while disconnected).

### Bring your own render loop (Canvas, Three.js, React, LEDs)

```ts
function draw() {
  const frame = client.getFrame() // null while disconnected or before first snapshot
  if (frame) render(frame)
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)
```

### One-off HTTP reads

```ts
import { fetchSpotilocalHealth, fetchSpotilocalState } from '@spotilocal/client'

const health = await fetchSpotilocalHealth()
const state = await fetchSpotilocalState({
  curves: true,
  queue: 5,
  previous: 5,
  meta: ['colors', 'audio', 'album']
})
```

Both accept `{ baseUrl?, host?, port?, fetch?, signal? }` and throw `SpotilocalClientError` on HTTP errors. `fetchSpotilocalState` also validates `schemaVersion`, auto-decodes `meta` timelines, accepts `{ transitions?, curves?, queue?, previous?, meta?, waveformBins? }`, and waits up to `1.5s` on a cold cache when active metadata fetching is enabled.

### Bring your own WebSocket

Every export in `@spotilocal/client/helpers` works directly on raw `SpotilocalState` — no `createSpotilocalClient` required. Spotilocal sends `{ command: 'state', value: SpotilocalState }` on connect followed by `{ command: 'patch', value: SpotilocalStatePatch }` diffs (including lossless `metaPatch` updates when `?meta=` is enabled; pass `?patches=false` for full snapshots). `parseSpotilocalMessage` and `applySpotilocalMessage` automatically decode Base64 timelines and merge `metaPatch` updates:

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
  if (!parsed.ok) return

  state = applySpotilocalMessage(state, parsed.message)
})

function draw() {
  const frame = getPlaybackFrame(state)
  if (frame?.item) {
    render(frame.item.name, getArtworkUrl(frame.item), frame.progress, frame.transition)
  }
  requestAnimationFrame(draw)
}
requestAnimationFrame(draw)
```

## Client options & lifecycle

`createSpotilocalClient(options?)` connects to `ws://127.0.0.1:24872`, merges `patch` updates, validates `schemaVersion`, and reconnects with exponential backoff.

| Option                | Default                | Description                                                                                                                                                                      |
| --------------------- | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port`                | `24872`                | Spotilocal local server port (`SPOTILOCAL_DEFAULT_PORT`).                                                                                                                        |
| `host`                | `'127.0.0.1'`          | Hostname to connect to.                                                                                                                                                          |
| `url`                 | `ws://<host>:<port>`   | Full WebSocket URL (overrides `host` and `port`).                                                                                                                                |
| `transitions`         | `true`                 | Include Mix/Crossfade `transition` data (`false` strips `transition` and `transitionIn`).                                                                                        |
| `curves`              | `false`                | Opt in to Spotify Mix `curves` and `effects` polylines on `transition`.                                                                                                          |
| `queue`               | `0`                    | Opt in to upcoming `queue` items: `false`/`0` (off), `true` (`5` items), or `1..20`.                                                                                             |
| `previous`            | `0`                    | Opt in to recently played `previous` items: `false`/`0` (off), `true` (`5` items), or `1..20`.                                                                                   |
| `meta`                | -                      | Opt in to `state.meta`: `true` (all 14 fields at `'current'` scope), array of `'field'` / `'field:scope'` specs, or field-to-scope map. See [Metadata fields](#metadata-fields). |
| `waveformBins`        | -                      | Downsample `waveform` and `vocals` to `1..4096` max-pooled bins on the server.                                                                                                   |
| `WebSocket`           | `globalThis.WebSocket` | Custom WebSocket constructor (pass `ws` on Node.js 18 / 20).                                                                                                                     |
| `reconnect`           | `true`                 | Reconnect automatically when the socket closes.                                                                                                                                  |
| `reconnectMinDelayMs` | `1000`                 | Initial reconnect delay in ms.                                                                                                                                                   |
| `reconnectMaxDelayMs` | `15000`                | Maximum reconnect delay in ms.                                                                                                                                                   |
| `onState`             | -                      | Initial state listener.                                                                                                                                                          |
| `onStatusChange`      | -                      | Initial connection status listener.                                                                                                                                              |
| `onError`             | -                      | Initial `SpotilocalClientError` listener.                                                                                                                                        |

**Methods:** `connect()`, `disconnect()`, `getState()`, `getFrame(nowOrOptions?)`, `getStatus()`, `subscribe(fn, options?)`, `onFrame(fn, options?)`, `onStatusChange(fn)`, `onError(fn)`.

On **Node.js 18 / 20** without a global `WebSocket`, install `ws` and pass `createSpotilocalClient({ WebSocket })`.

### Subpath exports

- `@spotilocal/client` — WebSocket client, HTTP fetchers, helpers, types, and constants.
- `@spotilocal/client/helpers` — All playback, metadata, URI, timeline, lyrics, and patch helpers (`"sideEffects": false`).
- `@spotilocal/client/types` — TypeScript types and constants (`SPOTILOCAL_SCHEMA_VERSION`, `SPOTILOCAL_DEFAULT_PORT`).

## Examples

Runnable recipes live in [`examples/`](https://github.com/jmswrnr/spotilocal/tree/main/examples):

- **OBS Browser Source (`obs-overlay.html`)** — Single-file overlay rendering tracks, a 60fps progress bar, and eased transitions.
- **React (`react-overlay.tsx`)** — Ref-driven 60fps progress and transition crossfades with zero 60fps React re-renders.
- **Node.js CLI / daemon (`node-daemon.mjs`)** — Terminal now-playing and live transition display with `intervalMs` polling.
- **DJ / Mix dual-deck (`mix-dual-deck.ts`)** — Dual-deck controller sampling Spotify's raw Mix volume/EQ/filter curves (`evaluateCurve`) and upcoming queue transitions.

> **Best-effort fields:** Spotilocal is an independent open-source project not affiliated with Spotify. `current.canvas`, `context.name`, `device`, `transition` (including `curves` and `effects`), `queue[i].transitionIn`, and `state.meta` rely on Spotify Web Player internals that may change at any time and may be `null` or omitted.

## License

MIT
